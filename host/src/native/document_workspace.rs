//! Search state and checked previews for one native messaging connection.

use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use brauser_protocol::{
    DocumentWorkspaceBatch, DocumentWorkspaceHit, DocumentWorkspaceKind as Kind, ErrorCode,
    PROTOCOL_VERSION, ReadWorkspaceDocumentRequest, Response, SearchDocumentWorkspaceRequest,
    WorkspaceDocument,
};
use cap_std::{
    ambient_authority,
    fs::{Dir, ReadDir},
};
use icu_casemap::CaseMapper;
use sha2::{Digest, Sha256};

use super::error;
use crate::config::ConfigStore;
use crate::knowledge_search::Settings;
use crate::layout::{ARTIFACTS_DIR, LATER_DIR, LOGS_DIR, SUMMARIES_DIR};
use crate::presentation::plain_line;
use crate::summary::{owned_summary, reader_content, summary_filename, summary_identity};
use crate::vault::open_selected_root;
use crate::vault::stash_search::{Inspection, Occupant, same_occupant};

mod editor;
mod provider;
mod shortlist;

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
pub(super) struct Workspace {
    scan: Option<Scan>,
    provider_scan: Option<provider::Scan>,
    proof: Option<shortlist::Proof>,
    pin_proof: Option<shortlist::Proof>,
    edit: editor::EditState,
}

impl Workspace {
    fn clear_preview_proofs(&mut self) {
        self.proof = None;
        self.pin_proof = None;
    }

    pub(super) fn search(
        &mut self,
        config: &mut ConfigStore,
        request: SearchDocumentWorkspaceRequest,
    ) -> Response {
        self.search_with(config, request, || {})
    }

    fn search_with(
        &mut self,
        config: &mut ConfigStore,
        request: SearchDocumentWorkspaceRequest,
        before_disclosure_lock: impl FnOnce(),
    ) -> Response {
        let id = &request.request_id;
        let browse = request.browse == Some(true);
        let query = request.query.trim();
        let query = if browse {
            if !request.query.is_empty() {
                return error(
                    id,
                    ErrorCode::InvalidRequest,
                    "Browse requires an empty query.",
                );
            }
            None
        } else {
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
            Some(CaseMapper::new().fold_string(query).into_owned())
        };
        if !refresh_config(config) {
            self.clear_preview_proofs();
            return unavailable(id);
        }
        let summaries_only = request.summaries_only.unwrap_or(false);
        // Legacy version-8 readers reject unknown reply fields. An explicit
        // browse flag opts in to checked document keys, including for phrases.
        let include_document_keys = request.browse.is_some();
        // An active or unreadable API setting leaves the summary source independent.
        let local_knowledge_revision = if include_document_keys && !summaries_only {
            Settings::local_revision(config)
        } else {
            None
        };
        if include_document_keys && !browse && !summaries_only && local_knowledge_revision.is_none()
        {
            self.clear_preview_proofs();
            return stale(id);
        }
        let summaries_only = summaries_only || (browse && local_knowledge_revision.is_none());
        let roots = Roots::open(config, summaries_only);
        if let Some(cursor) = request.scan_id {
            let Some(scan) = self.scan.as_ref().filter(|scan| scan.id == cursor) else {
                return stale(id);
            };
            if !scan.resumable
                || scan.query != query
                || scan.summaries_only != summaries_only
                || scan.include_document_keys != include_document_keys
            {
                return stale(id);
            }
            if scan.local_knowledge_revision != local_knowledge_revision
                || !scan.current(config, &roots)
            {
                self.clear_preview_proofs();
                return stale(id);
            }
        } else {
            self.clear_preview_proofs();
            self.scan = Some(Scan::new(
                config,
                &roots,
                query,
                summaries_only,
                include_document_keys,
                local_knowledge_revision,
            ));
        }
        let Some(scan) = &mut self.scan else {
            return stale(id);
        };

        // Files on slow or synchronized volumes must not hold up capture or
        // settings changes. Check the authority again before disclosing bytes.
        let accepted = scan.locations.len();
        let batch = scan.page(id, &roots);
        if !refresh_config(config)
            || !scan.current(config, &Roots::open(config, summaries_only))
            || !scan.disclosure_current(
                config,
                roots.root(Kind::Knowledge),
                roots.root(Kind::Summary),
                true,
                before_disclosure_lock,
            )
        {
            scan.locations.truncate(accepted);
            scan.resumable = false;
            self.clear_preview_proofs();
            return stale(id);
        }
        Response::DocumentWorkspaceBatch(batch)
    }

    pub(super) fn read(
        &mut self,
        config: &mut ConfigStore,
        request: ReadWorkspaceDocumentRequest,
    ) -> Response {
        self.read_with(config, request, || {})
    }

    fn read_with(
        &mut self,
        config: &mut ConfigStore,
        request: ReadWorkspaceDocumentRequest,
        before_disclosure_lock: impl FnOnce(),
    ) -> Response {
        let id = &request.request_id;
        self.clear_preview_proofs();
        let profile = match request.shortlist_profile_key.as_deref() {
            Some(key) => match shortlist::profile_digest(key) {
                Some(profile) => Some(profile),
                None => return shortlist::invalid(id),
            },
            None => None,
        };
        if request
            .view_id
            .as_deref()
            .is_some_and(|view| profile.is_none() || !shortlist::valid_uuid(view))
        {
            return error(id, ErrorCode::InvalidRequest, "Invalid View pin reference.");
        }
        if let Some(scan) = &self.provider_scan
            && scan.id == request.scan_id
        {
            return scan.read(config, request);
        }
        let Some(scan) = self.scan.as_ref().filter(|scan| scan.id == request.scan_id) else {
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
        if config.revision() != scan.revision
            || scan.local_revision(found.kind).is_some_and(|expected| {
                Settings::local_revision(config).as_deref() != Some(expected)
            })
        {
            return stale(id);
        }
        let Some((root, root_id)) = Roots::open_source(config, found.kind) else {
            return stale(id);
        };
        if scan.source_identity(found.kind) != Some(&root_id) {
            return stale(id);
        }
        let Ok(read) = read_checked(&root, &found.path) else {
            return stale(id);
        };
        if found.digest != digest(&read.bytes)
            || found
                .instance
                .zip(read.evidence.instance)
                .is_some_and(|(a, b)| a != b)
        {
            return stale(id);
        }
        let Some(document) = document(found.kind, &found.path, &read.bytes) else {
            return stale(id);
        };
        let proof = profile
            .and_then(|profile| shortlist::Proof::for_preview(config, profile, found, &read));
        let pin_proof = proof
            .as_ref()
            .zip(request.view_id)
            .and_then(|(proof, view_id)| proof.for_view(config, view_id));
        // Collect editor eligibility before the final fence. Legacy v8 clients
        // reject unfamiliar fields, so they still use the ordinary reader.
        let editable = scan
            .include_document_keys
            .then(|| {
                self.edit
                    .preview(config, scan, request.id, &root, found, &read)
            })
            .flatten();
        if !refresh_config(config)
            || config.revision() != scan.revision
            || !Roots::open_source(config, found.kind)
                .is_some_and(|(_, identity)| identity == root_id)
            || !scan.disclosure_current(
                config,
                (found.kind == Kind::Knowledge).then_some(&root),
                (found.kind == Kind::Summary).then_some(&root),
                found.kind == Kind::Knowledge,
                before_disclosure_lock,
            )
        {
            return stale(id);
        }
        self.pin_proof = pin_proof;
        self.proof = proof;
        let (body, truncated) = preview_body(document.body);
        Response::WorkspaceDocument(WorkspaceDocument {
            protocol_version: PROTOCOL_VERSION,
            request_id: request.request_id,
            body: body.into(),
            source_url: document.source_url,
            truncated,
            keep_token: self.proof.as_ref().map(shortlist::Proof::token),
            pin_token: self.pin_proof.as_ref().map(shortlist::Proof::token),
            editable,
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

fn relative_parts(path: &Path) -> Option<Vec<String>> {
    path.components()
        .map(|part| match part {
            Component::Normal(name) => name.to_str().map(str::to_owned),
            _ => None,
        })
        .collect()
}

// Presentation identity only. Native reads still require a result or pin ID
// and the current authority. This digest is unrelated to a scan cursor.
fn document_key(
    kind: Kind,
    parts: &[String],
    instance: [u8; 32],
    revision: [u8; 32],
) -> Option<String> {
    let input =
        serde_json::to_vec(&("workspace-document-v1", kind, parts, instance, revision)).ok()?;
    Some(hex::encode(digest(&input)))
}

fn preview_body(body: &str) -> (&str, bool) {
    (
        &body[..body.floor_char_boundary(PREVIEW_BYTES)],
        body.len() > PREVIEW_BYTES,
    )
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
        let (knowledge_is_managed, excluded) = if summaries_only {
            (false, Vec::new())
        } else {
            knowledge_exclusions(config)
        };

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

// Reserve the managed locations even if the home grant no longer resolves.
fn knowledge_exclusions(config: &ConfigStore) -> (bool, Vec<PathBuf>) {
    let (Some(kb), Some(storage)) = (
        config.knowledge_base_dir(),
        config.snapshot().storage.as_ref(),
    ) else {
        return (false, Vec::new());
    };
    let home = Path::new(&storage.root);
    let canonical_kb = kb.canonicalize().ok();
    let mut whole = false;
    let mut excluded = Vec::new();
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
        whole |= strip_prefix(&kb, &managed).is_some();
        if let Some(path) = strip_prefix(&managed, &kb)
            && !excluded.contains(&path)
        {
            excluded.push(path);
        }
        if let (Some(kb), Ok(managed)) = (&canonical_kb, managed.canonicalize()) {
            whole |= strip_prefix(kb, &managed).is_some();
            if let Some(path) = strip_prefix(&managed, kb)
                && !excluded.contains(&path)
            {
                excluded.push(path);
            }
        }
    }
    (whole, excluded)
}

fn strip_prefix(path: &Path, base: &Path) -> Option<PathBuf> {
    if let Ok(relative) = path.strip_prefix(base) {
        return Some(relative.to_path_buf());
    }
    if !path.is_absolute() || !base.is_absolute() {
        return None;
    }
    // Observe alternate spellings of the configured roots. The exact match
    // above still reserves the configured namespace if a directory is gone.
    let prefix = prefix_at_depth(path, base)?;
    let actual = Dir::open_ambient_dir(prefix, ambient_authority()).ok()?;
    let reserved = Dir::open_ambient_dir(base, ambient_authority()).ok()?;
    if !same_directory(&actual, &reserved).ok()? {
        return None;
    }
    path.strip_prefix(prefix).ok().map(Path::to_path_buf)
}

fn prefix_at_depth<'a>(path: &'a Path, base: &Path) -> Option<&'a Path> {
    let remaining = path
        .components()
        .count()
        .checked_sub(base.components().count())?;
    path.ancestors().nth(remaining)
}

/// Check a directory or a document path against the same reserved namespace.
/// A different spelling counts only if both names open the same directory
/// under the held knowledge root.
fn knowledge_path_excluded(root: &Dir, path: &Path, excluded: &[PathBuf]) -> bool {
    excluded.iter().any(|reserved| {
        if path.starts_with(reserved) {
            return true;
        }
        let Some(prefix) = prefix_at_depth(path, reserved) else {
            return false;
        };
        let (Ok(actual), Ok(reserved)) = (relative_dir(root, prefix), relative_dir(root, reserved))
        else {
            return false;
        };
        same_directory(&actual, &reserved).unwrap_or(false)
    })
}

fn same_directory(left: &Dir, right: &Dir) -> io::Result<bool> {
    #[cfg(unix)]
    {
        use cap_std::fs::MetadataExt;
        let left = left.dir_metadata()?;
        let right = right.dir_metadata()?;
        Ok(left.ino() != 0 && (left.dev(), left.ino()) == (right.dev(), right.ino()))
    }
    #[cfg(windows)]
    {
        let left = winapi_util::file::information(left.try_clone()?.into_std_file())?;
        let right = winapi_util::file::information(right.try_clone()?.into_std_file())?;
        Ok(left.file_index() != 0
            && (left.volume_serial_number(), left.file_index())
                == (right.volume_serial_number(), right.file_index()))
    }
}

struct Scan {
    id: String,
    revision: String,
    identity: (Option<String>, Option<String>, bool),
    query: Option<String>,
    summaries_only: bool,
    include_document_keys: bool,
    local_knowledge_revision: Option<String>,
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
    instance: Option<[u8; 32]>,
}

impl Location {
    fn document_key(&self) -> Option<String> {
        document_key(
            self.kind,
            &relative_parts(&self.path)?,
            self.instance?,
            self.digest,
        )
    }
}

impl Scan {
    fn new(
        config: &ConfigStore,
        roots: &Roots,
        query: Option<String>,
        summaries_only: bool,
        include_document_keys: bool,
        local_knowledge_revision: Option<String>,
    ) -> Self {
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
            include_document_keys,
            local_knowledge_revision,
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

    fn local_revision(&self, kind: Kind) -> Option<&str> {
        match kind {
            Kind::Summary => None,
            Kind::Knowledge => self.local_knowledge_revision.as_deref(),
        }
    }

    fn disclosure_current(
        &self,
        config: &ConfigStore,
        knowledge: Option<&Dir>,
        summaries: Option<&Dir>,
        check_local_mode: bool,
        before_lock: impl FnOnce(),
    ) -> bool {
        if !self.include_document_keys {
            return revision_matches(config, &self.revision);
        }
        // Only bounded handle checks belong under the lock. Resolve the home
        // grant before waiting and then check both it and the summary child.
        let summary_home = summaries.and_then(|_| Roots::configured_home(config));
        let checked_home = summary_home.and_then(|path| {
            open_selected_root(path, Some(config.root_identity()?))
                .ok()
                .map(|(dir, _)| dir)
        });
        before_lock();
        let Ok(lock) = config.lock_for_read() else {
            return false;
        };
        if !lock.still_names_held_file()
            || !config
                .disk_revision_matches_locked(&lock, &self.revision)
                .unwrap_or(false)
        {
            return false;
        }
        if check_local_mode
            && self
                .local_revision(Kind::Knowledge)
                .is_some_and(|expected| {
                    Settings::local_revision(config).as_deref() != Some(expected)
                })
        {
            return false;
        }
        let same =
            |expected: &Dir, current: &Dir| same_directory(expected, current).unwrap_or(false);
        if let Some(expected) = knowledge
            && !config
                .knowledge_base_dir()
                .and_then(|path| Dir::open_ambient_dir(path, ambient_authority()).ok())
                .is_some_and(|dir| same(expected, &dir))
        {
            return false;
        }
        let Some(expected) = summaries else {
            return true;
        };
        summary_home
            .zip(checked_home)
            .and_then(|(path, home)| {
                let named = Dir::open_ambient_dir(path, ambient_authority()).ok()?;
                same(&home, &named).then_some(named)
            })
            .and_then(|home| open_child(&home, SUMMARIES_DIR).ok())
            .is_some_and(|dir| same(expected, &dir))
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
            let Ok(read) = read_checked(root, &path) else {
                self.skipped = self.skipped.saturating_add(1);
                continue;
            };
            bytes += read.reserved;
            let Some(doc) = document(kind, &path, &read.bytes) else {
                self.skipped = self.skipped.saturating_add(1);
                continue;
            };
            let snippet = match &self.query {
                Some(query) => {
                    let Some(snippet) = doc.match_query(&path, query) else {
                        continue;
                    };
                    snippet
                }
                None => String::new(),
            };
            let location = Location {
                kind,
                path,
                digest: digest(&read.bytes),
                instance: read.evidence.instance,
            };
            items.push(DocumentWorkspaceHit {
                id: self.locations.len() as u32,
                kind,
                path: plain_line(&location.path.to_string_lossy(), 1024),
                title: doc.title,
                snippet,
                document_key: self
                    .include_document_keys
                    .then(|| location.document_key())
                    .flatten(),
            });
            self.locations.push(location);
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
            if name == "node_modules" || knowledge_path_excluded(root, &path, excluded) {
                return Ok(None);
            }
            if self.dirs.len() >= MAX_DEPTH {
                return Err(io::Error::other("document directory nesting limit"));
            }
            let entries = relative_dir(root, &path)?.entries()?;
            self.dirs.push(Folder { path, entries });
        } else if kind.is_file() {
            let summary = name.ends_with(".summary.md");
            if (self.kind == Kind::Summary && summary)
                || (self.kind == Kind::Knowledge && is_markdown(&path))
            {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
}

fn open_child(parent: &Dir, name: &str) -> io::Result<Dir> {
    let parent = parent.try_clone()?.into_std_file();
    let opened = cap_primitives::fs::open_dir_nofollow(&parent, Path::new(name))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if opened.metadata()?.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::Error::other("document directory is a reparse point"));
        }
    }
    Ok(Dir::from_std_file(opened))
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

fn checked_file<T>(
    root: &Dir,
    path: &Path,
    operation: impl FnOnce(&Occupant<'_>) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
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
    operation(&file)
}

struct CheckedRead {
    bytes: Vec<u8>,
    reserved: u64,
    evidence: ReadEvidence,
}

struct ReadEvidence {
    metadata: cap_std::fs::Metadata,
    instance: Option<[u8; 32]>,
}

impl ReadEvidence {
    fn still_named(&self, root: &Dir, path: &Path) -> bool {
        self.instance.is_some()
            && checked_file(root, path, |file| {
                let (opened, metadata) = file.open_checked()?;
                Ok(same_occupant(&self.metadata, &metadata)?
                    && self.instance == shortlist::instance(&opened.into_std()))
            })
            .unwrap_or(false)
    }
}

fn read_checked(root: &Dir, path: &Path) -> anyhow::Result<CheckedRead> {
    checked_file(root, path, |file| {
        let (bytes, opened, metadata) = file.read_opened()?;
        Ok(CheckedRead {
            reserved: file.reservation(),
            evidence: ReadEvidence {
                metadata,
                instance: shortlist::instance(&opened.into_std()),
            },
            bytes,
        })
    })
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
