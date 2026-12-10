//! Local document references from a loopback search, held only on its native port.

use brauser_protocol::{KnowledgeSearchResults, SearchKnowledgeBaseRequest};

use super::{
    Component, ConfigStore, ErrorCode, Kind, MAX_DEPTH, PROTOCOL_VERSION, Path, PathBuf,
    ReadWorkspaceDocumentRequest, Response, Roots, Workspace, WorkspaceDocument, document, error,
    is_markdown, knowledge_exclusions, knowledge_path_excluded, preview_body, read_checked,
    refresh_config, revision_matches, stale,
};
use crate::knowledge_search::{Failure, SearchHit, Settings};

pub(super) struct Scan {
    pub(super) id: String,
    provider_revision: String,
    config_revision: String,
    paths: Vec<Option<PathBuf>>,
}

impl Workspace {
    pub(in crate::native) fn search_provider(
        &mut self,
        config: &mut ConfigStore,
        request: SearchKnowledgeBaseRequest,
    ) -> Response {
        self.search_provider_with(config, request, Settings::search)
    }

    fn search_provider_with(
        &mut self,
        config: &mut ConfigStore,
        request: SearchKnowledgeBaseRequest,
        search: impl FnOnce(&ConfigStore, &str, &str) -> Result<(Vec<SearchHit>, bool), Failure>,
    ) -> Response {
        self.provider_scan = None;
        let revision = (request.include_document_ids == Some(true) && refresh_config(config))
            .then(|| config.revision().to_owned());
        let (mut hits, limited) = match search(config, &request.expected_revision, &request.query) {
            Ok(results) => results,
            Err(Failure(code, message)) => return error(&request.request_id, code, message),
        };
        if let Some(revision) = revision
            && hits.iter().any(|hit| hit.path.is_some())
            && refresh_config(config)
            && config.revision() == revision
        {
            self.provider_scan = Scan::bind(config, request.expected_revision, &mut hits);
        }
        Response::KnowledgeSearchResults(KnowledgeSearchResults {
            protocol_version: PROTOCOL_VERSION,
            request_id: request.request_id,
            items: hits.into_iter().map(|hit| hit.item).collect(),
            limited,
            scan_id: self.provider_scan.as_ref().map(|scan| scan.id.clone()),
        })
    }
}

impl Scan {
    fn bind(config: &ConfigStore, revision: String, hits: &mut [SearchHit]) -> Option<Self> {
        let root = config.knowledge_base_dir()?;
        config.knowledge_base_identity()?;
        let paths: Vec<_> = hits
            .iter_mut()
            .enumerate()
            .map(|(index, hit)| {
                let path = relative_markdown(Path::new(hit.path.as_deref()?), &root)?;
                hit.item.id = Some(index as u32);
                Some(path)
            })
            .collect();
        paths.iter().any(Option::is_some).then(|| Self {
            id: uuid::Uuid::new_v4().to_string(),
            provider_revision: revision,
            config_revision: config.revision().into(),
            paths,
        })
    }

    pub(super) fn read(
        &self,
        config: &mut ConfigStore,
        request: ReadWorkspaceDocumentRequest,
    ) -> Response {
        let id = &request.request_id;
        let Some(Some(path)) = self.paths.get(request.id as usize) else {
            return error(
                id,
                ErrorCode::InvalidRequest,
                "This result has no readable Markdown file.",
            );
        };
        if !refresh_config(config)
            || config.revision() != self.config_revision
            || !self.provider_current(config)
        {
            return stale(id);
        }
        let Some((root, identity)) = Roots::open_knowledge(config) else {
            return file_unavailable(id);
        };
        let (managed_root, excluded) = knowledge_exclusions(config);
        if managed_root || knowledge_path_excluded(&root, path, &excluded) {
            return file_unavailable(id);
        }
        let Ok(read) = read_checked(&root, path) else {
            return file_unavailable(id);
        };
        let Some(document) = document(Kind::Knowledge, path, &read.bytes) else {
            return file_unavailable(id);
        };
        if !Roots::open_knowledge(config).is_some_and(|(_, current)| current == identity)
            || !revision_matches(config, &self.config_revision)
            || !self.provider_current(config)
        {
            return stale(id);
        }
        let (body, truncated) = preview_body(document.body);
        Response::WorkspaceDocument(WorkspaceDocument {
            protocol_version: PROTOCOL_VERSION,
            request_id: request.request_id,
            body: body.into(),
            source_url: None,
            truncated,
            keep_token: None,
            pin_token: None,
            editable: None,
        })
    }

    fn provider_current(&self, config: &ConfigStore) -> bool {
        Settings::load(config).is_ok_and(|saved| saved.revision() == self.provider_revision)
    }
}

fn file_unavailable(id: &str) -> Response {
    error(
        id,
        ErrorCode::ServiceUnavailable,
        "The Markdown file for this search result is unavailable.",
    )
}

fn relative_markdown(path: &Path, root: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    // Do not resolve aliases in a path from the provider. The relative
    // suffix reaches the filesystem only through the picked root handle.
    let relative = path.strip_prefix(root).ok();
    #[cfg(windows)]
    let relative = relative.or_else(|| {
        // The picker saves a verbatim path. A provider can use the
        // conventional spelling for the same drive or share.
        let (prefix, path) = windows_root(path)?;
        let (root_prefix, root) = windows_root(root)?;
        if prefix != root_prefix {
            return None;
        }
        path.strip_prefix(root).ok()
    });
    let relative = relative?;
    if !is_markdown(relative)
        || relative.components().count() > MAX_DEPTH
        || !relative.components().all(ordinary_component)
        || relative
            .parent()?
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case("node_modules"))
    {
        return None;
    }
    Some(relative.into())
}

fn ordinary_component(part: Component<'_>) -> bool {
    let Component::Normal(name) = part else {
        return false;
    };
    let Some(name) = name.to_str().filter(|name| !name.starts_with('.')) else {
        return false;
    };
    #[cfg(windows)]
    if name.contains([':', '/', '\\']) || name.ends_with(['.', ' ']) {
        return false;
    }
    #[cfg(not(windows))]
    let _ = name;
    true
}

#[cfg(windows)]
fn windows_root(path: &Path) -> Option<(std::path::Prefix<'_>, &Path)> {
    use std::path::Prefix::{Disk, UNC, VerbatimDisk, VerbatimUNC};

    let mut parts = path.components();
    let Component::Prefix(prefix) = parts.next()? else {
        return None;
    };
    let ordinary = match prefix.kind() {
        Disk(drive) | VerbatimDisk(drive) => Disk(drive),
        UNC(server, share) | VerbatimUNC(server, share) => UNC(server, share),
        _ => return None,
    };
    Some((ordinary, parts.as_path()))
}

#[cfg(test)]
mod tests;
