//! Read-only search state for one native messaging connection.

use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use brauser_protocol::{
    DocumentWorkspaceBatch, DocumentWorkspaceHit, DocumentWorkspaceKind as Kind, ErrorCode,
    PROTOCOL_VERSION, ReadWorkspaceDocumentRequest, Response, SearchDocumentWorkspaceRequest,
    WorkspaceDocument,
};
use cap_std::fs::{Dir, ReadDir};
use icu_casemap::CaseMapper;
use sha2::{Digest, Sha256};

use super::error;
use crate::config::ConfigStore;
use crate::layout::{ARTIFACTS_DIR, LATER_DIR, LOGS_DIR, SUMMARIES_DIR};
use crate::presentation::plain_line;
use crate::summary::{owned_summary, reader_content, summary_filename, summary_identity};
use crate::vault::stash_search::{Inspection, Occupant};
use crate::vault::{open_plain_child, open_selected_root};

const BATCH_RESULTS: usize = 16;
const BATCH_STEPS: usize = 192;
const BATCH_BYTES: u64 = 8 * FILE_BYTES;
const BATCH_TIME: Duration = Duration::from_millis(180);
const RESULT_LIMIT: usize = 1000;
const FILE_BYTES: u64 = 1024 * 1024;
const PREVIEW_BYTES: usize = 128 * 1024;
const MAX_DEPTH: usize = 32;
const TITLE_LIMIT: usize = 240;

#[derive(Default)]
pub(super) struct Workspace(Option<Scan>);

impl Workspace {
    pub(super) fn search(
        &mut self,
        config: &mut ConfigStore,
        request: SearchDocumentWorkspaceRequest,
    ) -> Response {
        let id = &request.request_id;
        let query = request.query.trim();
        if query.is_empty()
            || query.chars().count() > 256
            || query
                .chars()
                .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
        {
            return error(
                id,
                ErrorCode::InvalidRequest,
                "Enter 1–256 characters to search.",
            );
        }
        let query = CaseMapper::new().fold_string(query).into_owned();
        if !refresh_config(config) {
            return unavailable(id);
        }
        let summaries_only = request.summaries_only.unwrap_or(false);
        let roots = Roots::open(config, summaries_only);
        if let Some(cursor) = request.scan_id {
            if !self.0.as_ref().is_some_and(|scan| {
                scan.id == cursor
                    && scan.resumable
                    && scan.query == query
                    && scan.summaries_only == summaries_only
                    && scan.current(config, &roots)
            }) {
                return stale(id);
            }
        } else {
            self.0 = Some(Scan::new(config, &roots, query, summaries_only));
        }
        let Some(scan) = &mut self.0 else {
            return stale(id);
        };

        // Files on slow or synchronized volumes must not hold up capture or
        // settings changes. Check the authority again before disclosing bytes.
        let accepted = scan.locations.len();
        let batch = scan.page(id, &roots);
        if !refresh_config(config)
            || !scan.current(config, &Roots::open(config, summaries_only))
            || !revision_matches(config, &scan.revision)
        {
            scan.locations.truncate(accepted);
            scan.resumable = false;
            return stale(id);
        }
        Response::DocumentWorkspaceBatch(batch)
    }

    pub(super) fn read(
        &self,
        config: &mut ConfigStore,
        request: ReadWorkspaceDocumentRequest,
    ) -> Response {
        let id = &request.request_id;
        let Some(scan) = self.0.as_ref().filter(|scan| scan.id == request.scan_id) else {
            return stale(id);
        };
        let Some(found) = scan.locations.get(request.id as usize) else {
            return error(
                id,
                ErrorCode::InvalidRequest,
                "This document belongs to a different search.",
            );
        };
        if !refresh_config(config) {
            return unavailable(id);
        }
        if config.revision() != scan.revision {
            return stale(id);
        }
        let Some((root, root_id)) = Roots::open_source(config, found.kind) else {
            return stale(id);
        };
        if scan.source_identity(found.kind) != Some(&root_id) {
            return stale(id);
        }
        let Ok((bytes, _)) = read_checked(&root, &found.path) else {
            return stale(id);
        };
        if found.digest != digest(&bytes) {
            return stale(id);
        }
        let Some(document) = document(found.kind, &found.path, &bytes) else {
            return stale(id);
        };
        if !refresh_config(config)
            || config.revision() != scan.revision
            || !Roots::open_source(config, found.kind)
                .is_some_and(|(_, identity)| identity == root_id)
            || !revision_matches(config, &scan.revision)
        {
            return stale(id);
        }
        let truncated = document.body.len() > PREVIEW_BYTES;
        let end = document.body.floor_char_boundary(PREVIEW_BYTES);
        Response::WorkspaceDocument(WorkspaceDocument {
            protocol_version: PROTOCOL_VERSION,
            request_id: request.request_id,
            body: document.body[..end].into(),
            source_url: document.source_url,
            truncated,
        })
    }
}

fn refresh_config(config: &mut ConfigStore) -> bool {
    // Settings are published atomically. Refresh can touch the configured
    // home, so it must also stay outside the shared configuration lock.
    // Valid selections survive a folder problem, whereas malformed config
    // discards the selections. Each source still opens its own verified root.
    config.refresh().is_ok()
        && (config.config_issue().is_none() || config.snapshot().storage.is_some())
}

fn revision_matches(config: &ConfigStore, expected: &str) -> bool {
    config.disk_revision_matches(expected).unwrap_or(false)
}

fn unavailable(id: &str) -> Response {
    error(
        id,
        ErrorCode::InvalidConfig,
        "Brauser settings are unavailable. Check Settings and refresh.",
    )
}

fn stale(id: &str) -> Response {
    error(
        id,
        ErrorCode::Conflict,
        "The search or document changed. Refresh this View.",
    )
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

struct Roots {
    knowledge: Option<(Dir, String)>,
    summaries: Option<(Dir, String)>,
    summaries_unavailable: bool,
    excluded: Vec<PathBuf>,
    knowledge_is_managed: bool,
}

impl Roots {
    fn open(config: &ConfigStore, summaries_only: bool) -> Self {
        let knowledge = if summaries_only {
            None
        } else {
            Self::open_knowledge(config)
        };
        let summaries = Self::open_summaries(config);
        let summaries_unavailable = summaries.is_err();

        // Reserve Brauser's managed paths even if its selected home was
        // replaced or is temporarily unavailable. The independent KB grant
        // never authorizes those paths as ordinary knowledge-base files.
        let mut knowledge_is_managed = false;
        let mut excluded = Vec::new();
        if !summaries_only
            && let (Some(kb), Some(storage)) = (
                config.knowledge_base_dir(),
                config.snapshot().storage.as_ref(),
            )
        {
            let home = Path::new(&storage.root);
            for name in [
                SUMMARIES_DIR,
                ARTIFACTS_DIR,
                LOGS_DIR,
                LATER_DIR,
                &storage.artifacts_dir,
                &storage.log_dir,
                &storage.later_dir,
                storage.summaries_dir.as_deref().unwrap_or(SUMMARIES_DIR),
            ] {
                let managed = home.join(name);
                knowledge_is_managed |= relative_to(&managed, &kb).is_some();
                if let Some(path) = relative_to(&kb, &managed) {
                    excluded.push(path);
                }
            }
        }
        Self {
            knowledge,
            summaries: summaries.ok().flatten(),
            summaries_unavailable,
            excluded,
            knowledge_is_managed,
        }
    }

    fn configured_home(config: &ConfigStore) -> Option<&Path> {
        Some(Path::new(&config.snapshot().storage.as_ref()?.root))
    }

    fn open_knowledge(config: &ConfigStore) -> Option<(Dir, String)> {
        open_selected_root(
            &config.knowledge_base_dir()?,
            Some(config.knowledge_base_identity()?),
        )
        .ok()
    }

    fn open_summaries(config: &ConfigStore) -> anyhow::Result<Option<(Dir, String)>> {
        if let Some(storage) = &config.snapshot().storage {
            match storage.summaries_dir.as_deref() {
                None => return Ok(None),
                Some(SUMMARIES_DIR) => (),
                Some(_) => anyhow::bail!("summary layout needs migration"),
            }
        }
        let path = Self::configured_home(config)
            .ok_or_else(|| anyhow::anyhow!("Brauser home is unavailable"))?;
        let identity = config
            .root_identity()
            .ok_or_else(|| anyhow::anyhow!("Brauser home has not been verified"))?;
        let (home, _) = open_selected_root(path, Some(identity))?;
        match open_child(&home, SUMMARIES_DIR) {
            Ok(dir) => {
                let identity = crate::folder_identity::directory_identity(&dir, None)?;
                Ok(Some((dir, identity)))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn open_source(config: &ConfigStore, kind: Kind) -> Option<(Dir, String)> {
        match kind {
            Kind::Knowledge => Self::open_knowledge(config),
            Kind::Summary => Self::open_summaries(config).ok().flatten(),
        }
    }

    fn root(&self, kind: Kind) -> Option<&Dir> {
        match kind {
            Kind::Knowledge => self.knowledge.as_ref(),
            Kind::Summary => self.summaries.as_ref(),
        }
        .map(|(dir, _)| dir)
    }

    fn identity(&self) -> (Option<String>, Option<String>, bool) {
        (
            self.knowledge
                .as_ref()
                .map(|(_, identity)| identity.clone()),
            self.summaries
                .as_ref()
                .map(|(_, identity)| identity.clone()),
            self.summaries_unavailable,
        )
    }
}

fn relative_to(base: &Path, candidate: &Path) -> Option<PathBuf> {
    if let Ok(relative) = candidate.strip_prefix(base) {
        return Some(relative.to_path_buf());
    }
    let base = std::fs::canonicalize(base).ok()?;
    let candidate = std::fs::canonicalize(candidate).ok()?;
    candidate.strip_prefix(base).ok().map(Path::to_path_buf)
}

struct Scan {
    id: String,
    revision: String,
    identity: (Option<String>, Option<String>, bool),
    query: String,
    summaries_only: bool,
    walks: [Walk; 2],
    next_walk: usize,
    locations: Vec<Location>,
    checked: u32,
    skipped: u32,
    limited: bool,
    resumable: bool,
}

struct Location {
    kind: Kind,
    path: PathBuf,
    digest: [u8; 32],
}

impl Scan {
    fn new(config: &ConfigStore, roots: &Roots, query: String, summaries_only: bool) -> Self {
        let mut skipped = 0;
        let walks = [Kind::Knowledge, Kind::Summary].map(|kind| {
            let mut walk = Walk {
                kind,
                dirs: Vec::new(),
            };
            if kind == Kind::Knowledge && roots.knowledge_is_managed {
                return walk;
            }
            if let Some(dir) = roots.root(kind) {
                match dir.entries() {
                    Ok(entries) => walk.dirs.push(Folder {
                        path: PathBuf::new(),
                        entries,
                    }),
                    Err(_) => skipped += 1,
                }
            }
            walk
        });
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            revision: config.revision().into(),
            identity: roots.identity(),
            query,
            summaries_only,
            walks,
            next_walk: 0,
            locations: Vec::new(),
            checked: 0,
            skipped,
            limited: false,
            resumable: true,
        }
    }

    fn current(&self, config: &ConfigStore, roots: &Roots) -> bool {
        self.revision == config.revision() && self.identity == roots.identity()
    }

    fn source_identity(&self, kind: Kind) -> Option<&String> {
        match kind {
            Kind::Knowledge => self.identity.0.as_ref(),
            Kind::Summary => self.identity.1.as_ref(),
        }
    }

    fn page(&mut self, id: &str, roots: &Roots) -> DocumentWorkspaceBatch {
        let started = Instant::now();
        let mut bytes = 0;
        let mut items = Vec::new();
        for _ in 0..BATCH_STEPS {
            if self.limited
                || self.walks.iter().all(|walk| walk.dirs.is_empty())
                || items.len() == BATCH_RESULTS
                || bytes + FILE_BYTES > BATCH_BYTES
                || started.elapsed() >= BATCH_TIME
            {
                break;
            }
            let walk = &mut self.walks[self.next_walk];
            self.next_walk = 1 - self.next_walk;
            let kind = walk.kind;
            let Some(root) = roots.root(kind) else {
                continue;
            };
            let path = match walk.step(root, &roots.excluded) {
                Ok(Some(path)) => path,
                Ok(None) => continue,
                Err(_) => {
                    self.skipped = self.skipped.saturating_add(1);
                    continue;
                }
            };
            self.checked = self.checked.saturating_add(1);
            let Ok((data, used)) = read_checked(root, &path) else {
                self.skipped = self.skipped.saturating_add(1);
                continue;
            };
            bytes += used;
            let Some(doc) = document(kind, &path, &data) else {
                self.skipped = self.skipped.saturating_add(1);
                continue;
            };
            let Some(snippet) = doc.match_query(&path, &self.query) else {
                continue;
            };
            items.push(DocumentWorkspaceHit {
                id: self.locations.len() as u32,
                kind,
                path: plain_line(&path.to_string_lossy(), 1024),
                title: doc.title,
                snippet,
            });
            self.locations.push(Location {
                kind,
                path,
                digest: digest(&data),
            });
            self.limited = self.locations.len() == RESULT_LIMIT;
        }
        if self.limited {
            for walk in &mut self.walks {
                walk.dirs.clear();
            }
        }
        DocumentWorkspaceBatch {
            protocol_version: PROTOCOL_VERSION,
            request_id: id.to_owned(),
            scan_id: self.id.clone(),
            items,
            checked: self.checked,
            skipped: self.skipped,
            complete: self.walks.iter().all(|walk| walk.dirs.is_empty()),
            limited: self.limited,
            knowledge_unavailable: !self.summaries_only && roots.knowledge.is_none(),
            summaries_unavailable: roots.summaries_unavailable,
        }
    }
}

struct Folder {
    path: PathBuf,
    entries: ReadDir,
}

struct Walk {
    kind: Kind,
    dirs: Vec<Folder>,
}

impl Walk {
    /// Take one traversal step even when it finds no usable document.
    fn step(&mut self, root: &Dir, excluded: &[PathBuf]) -> io::Result<Option<PathBuf>> {
        let Some(folder) = self.dirs.last_mut() else {
            return Ok(None);
        };
        let Some(entry) = folder.entries.next() else {
            self.dirs.pop();
            return Ok(None);
        };
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Ok(None);
        };
        if name.starts_with('.') {
            return Ok(None);
        }
        let path = folder.path.join(name);
        let kind = entry.file_type()?;
        if kind.is_dir() && self.kind == Kind::Knowledge {
            if excluded.contains(&path) || name == "node_modules" {
                return Ok(None);
            }
            if self.dirs.len() >= MAX_DEPTH {
                return Err(io::Error::other("document directory nesting limit"));
            }
            let entries = relative_dir(root, &path)?.entries()?;
            self.dirs.push(Folder { path, entries });
        } else if kind.is_file() {
            let summary = name.ends_with(".summary.md");
            let markdown = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")
                });
            if (self.kind == Kind::Summary && summary) || (self.kind == Kind::Knowledge && markdown)
            {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }
}

fn open_child(parent: &Dir, name: &str) -> io::Result<Dir> {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if parent.symlink_metadata(name)?.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::Error::other("document directory is a reparse point"));
        }
    }
    open_plain_child(parent, name)
}

fn relative_dir(root: &Dir, path: &Path) -> io::Result<Dir> {
    let mut dir = root.try_clone()?;
    for part in path.components() {
        let Component::Normal(name) = part else {
            return Err(io::Error::other("invalid document path"));
        };
        let name = name
            .to_str()
            .ok_or_else(|| io::Error::other("invalid document name"))?;
        dir = open_child(&dir, name)?;
    }
    Ok(dir)
}

fn read_checked(root: &Dir, path: &Path) -> anyhow::Result<(Vec<u8>, u64)> {
    let dir = relative_dir(root, path.parent().unwrap_or(Path::new("")))?;
    let name = path
        .file_name()
        .and_then(|part| part.to_str())
        .ok_or_else(|| anyhow::anyhow!("invalid document name"))?;
    let Inspection::Present(file) = Occupant::inspect(&dir, name.to_owned())? else {
        anyhow::bail!("document is not a regular file");
    };
    let reserved = file.reservation();
    anyhow::ensure!(reserved <= FILE_BYTES + 1, "document exceeds size limit");
    let bytes = file.read()?;
    Ok((bytes, reserved))
}

struct Document<'a> {
    title: String,
    body: &'a str,
    metadata: &'a str,
    source_url: Option<String>,
}

impl Document<'_> {
    fn match_query(&self, path: &Path, query: &str) -> Option<String> {
        let mapper = CaseMapper::new();
        if let Some(snippet) = self.body.lines().find_map(|line| {
            let line = line.trim();
            let folded = mapper.fold_string(line);
            let match_at = folded.find(query)?;
            let start = if line.is_ascii() {
                match_at.saturating_sub(40)
            } else {
                let mut folded_bytes = 0;
                let mut context = std::collections::VecDeque::with_capacity(41);
                for (offset, character) in line.char_indices() {
                    context.push_back(offset);
                    if context.len() == 41 {
                        context.pop_front();
                    }
                    if folded_bytes >= match_at {
                        break;
                    }
                    folded_bytes += mapper.fold_string(character.encode_utf8(&mut [0; 4])).len();
                    if folded_bytes > match_at {
                        break;
                    }
                }
                context.front().copied().unwrap_or_default()
            };
            Some(plain_line(&line[start..], 200))
        }) {
            return Some(snippet);
        }
        (mapper.fold_string(self.metadata).contains(query)
            || mapper.fold_string(&self.title).contains(query)
            || mapper.fold_string(&path.to_string_lossy()).contains(query))
        .then(String::new)
    }
}

fn document<'a>(kind: Kind, path: &Path, bytes: &'a [u8]) -> Option<Document<'a>> {
    let text = std::str::from_utf8(bytes)
        .ok()?
        .trim_start_matches('\u{feff}');
    let (metadata, contents) = split_frontmatter(text);
    let (title, body, source_url) = if kind == Kind::Summary {
        let (key, canonical) = summary_identity(bytes)?;
        let expected = summary_filename(&key, &canonical).ok()?;
        if path.file_name()?.to_str()? != expected || !owned_summary(bytes, &key) {
            return None;
        }
        let (source, title, body) = reader_content(bytes)?;
        (plain_line(&title, TITLE_LIMIT), body, Some(source))
    } else {
        let body = contents;
        let title = metadata
            .lines()
            .find_map(|line| line.strip_prefix("title:"))
            .map(|title| title.trim().trim_matches(['"', '\'']))
            .or_else(|| {
                body.lines()
                    .take(16)
                    .find_map(|line| line.strip_prefix("# "))
            })
            .unwrap_or_default();
        (plain_line(title, TITLE_LIMIT), body, None)
    };
    let title = if title.is_empty() {
        let stem = plain_line(path.file_stem()?.to_str()?, TITLE_LIMIT);
        if stem.is_empty() {
            "Untitled document".into()
        } else {
            stem
        }
    } else {
        title
    };
    Some(Document {
        title,
        body,
        metadata,
        source_url,
    })
}

fn split_frontmatter(text: &str) -> (&str, &str) {
    let Some(rest) = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
    else {
        return ("", text);
    };
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end_matches(['\r', '\n']) == "---" {
            return (&rest[..offset], &rest[offset + line.len()..]);
        }
        offset += line.len();
    }
    ("", text)
}

#[cfg(test)]
mod tests;
