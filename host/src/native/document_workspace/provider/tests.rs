use std::fs;

use brauser_protocol::KnowledgeSearchHit;
use serde_json::json;

use super::super::tests::selected_at;
use super::*;

const REVISION: &str = "00000000-0000-4000-8000-000000000001";
const CHANGED_REVISION: &str = "00000000-0000-4000-8000-000000000002";

fn set_provider(config: &ConfigStore, revision: &str) {
    fs::write(
        config.dir().unwrap().join("knowledge-search.json"),
        json!({
            "format": 1, "generation": revision,
            "connection": {
                "request": {"url": "http://127.0.0.1:3000/search", "method": "get", "query_field": "q"},
                "result": {"results": "matches", "title": "label", "snippet": "excerpt", "url": null}
            }
        })
        .to_string(),
    )
    .unwrap();
}

fn request(include_document_ids: Option<bool>) -> SearchKnowledgeBaseRequest {
    SearchKnowledgeBaseRequest {
        protocol_version: PROTOCOL_VERSION,
        request_id: "provider-search-fixture".into(),
        query: "fixture".into(),
        expected_revision: REVISION.into(),
        include_document_ids,
    }
}

fn results(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    request: SearchKnowledgeBaseRequest,
    paths: impl IntoIterator<Item = PathBuf>,
) -> KnowledgeSearchResults {
    let Response::KnowledgeSearchResults(results) =
        workspace.search_provider_with(config, request, |_, _, _| Ok((hits(paths), false)))
    else {
        panic!("expected provider search results");
    };
    results
}

fn hits(paths: impl IntoIterator<Item = PathBuf>) -> Vec<SearchHit> {
    paths
        .into_iter()
        .map(|path| SearchHit {
            item: KnowledgeSearchHit {
                id: None,
                title: "Fixture match".into(),
                snippet: "An excerpt.".into(),
                url: None,
            },
            path: Some(path.into_os_string().into_string().unwrap()),
        })
        .collect()
}

fn read(workspace: &mut Workspace, config: &mut ConfigStore, scan_id: &str, id: u32) -> Response {
    workspace.read(
        config,
        ReadWorkspaceDocumentRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "provider-preview-fixture".into(),
            scan_id: scan_id.into(),
            id,
            shortlist_profile_key: Some("a".repeat(64)),
            view_id: None,
        },
    )
}

#[test]
fn provider_ids_open_the_markdown_on_the_issuing_connection() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let path = base.join("field study.md");
    fs::write(
        &path,
        "---\ntitle: Study\n---\n\n# Full study\nA finding beyond the excerpt.\n",
    )
    .unwrap();
    let mut config = selected_at(base.join("config.toml"), &base, None);
    set_provider(&config, REVISION);
    let mut workspace = Workspace::default();
    let legacy = results(&mut workspace, &mut config, request(None), [path.clone()]);
    assert_eq!(legacy.scan_id, None);
    assert_eq!(legacy.items[0].id, None);

    let linked = results(
        &mut workspace,
        &mut config,
        request(Some(true)),
        [path.clone()],
    );
    let scan = linked.scan_id.as_deref().unwrap();
    let id = linked.items[0].id.unwrap();
    let serialized = serde_json::to_string(&linked).unwrap();
    assert!(!serialized.contains("field study.md"));
    let Response::WorkspaceDocument(document) = read(&mut workspace, &mut config, scan, id) else {
        panic!("a checked result should open");
    };
    assert_eq!(
        document.body.trim(),
        "# Full study\nA finding beyond the excerpt."
    );
    assert_eq!(document.keep_token, None);
    assert!(matches!(
        read(&mut Workspace::default(), &mut config, scan, id),
        Response::Error(_)
    ));
    assert!(matches!(
        read(&mut workspace, &mut config, scan, id + 1),
        Response::Error(_)
    ));

    // A failed replacement search also invalidates the previous results.
    let bad = SearchKnowledgeBaseRequest {
        query: String::new(),
        ..request(Some(true))
    };
    assert!(matches!(
        workspace.search_provider(&mut config, bad),
        Response::Error(_)
    ));
    assert!(matches!(
        read(&mut workspace, &mut config, scan, id),
        Response::Error(_)
    ));

    let linked = results(&mut workspace, &mut config, request(Some(true)), [path]);
    set_provider(&config, CHANGED_REVISION);
    assert!(matches!(
        read(&mut workspace, &mut config, linked.scan_id.as_deref().unwrap(), linked.items[0].id.unwrap()),
        Response::Error(error) if error.code == ErrorCode::Conflict
    ));
}

#[test]
fn provider_paths_cannot_bypass_the_picker_or_reader_checks() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let kb = base.join("kb");
    let home = kb.join("brauser");
    fs::create_dir_all(home.join(crate::layout::SUMMARIES_DIR)).unwrap();
    let managed = home.join(crate::layout::SUMMARIES_DIR).join("managed.md");
    fs::write(&managed, "Managed").unwrap();
    let private = base.join("outside.md");
    fs::write(&private, "Outside the picked folder").unwrap();
    let mut config = selected_at(base.join("config.toml"), &home, Some(&kb));
    set_provider(&config, REVISION);
    let oversized = kb.join("oversized.MARKDOWN");
    fs::File::create(&oversized)
        .unwrap()
        .set_len(super::super::FILE_BYTES + 1)
        .unwrap();
    let valid = kb.join("readable.md");
    let body = "é".repeat(super::super::PREVIEW_BYTES);
    fs::write(&valid, &body).unwrap();

    let mut workspace = Workspace::default();
    let paths = [
        PathBuf::from("relative.md"),
        private.clone(),
        kb.join("../outside.md"),
        kb.join(".hidden/private.md"),
        kb.join("node_modules/package/readme.md"),
        kb.join("image.png"),
    ];
    let invalid = results(&mut workspace, &mut config, request(Some(true)), paths);
    assert!(invalid.scan_id.is_none());
    assert!(invalid.items.iter().all(|item| item.id.is_none()));

    let paths = [managed, oversized, kb.join("missing.md"), valid];
    #[cfg(unix)]
    let paths = {
        let link = kb.join("linked.md");
        std::os::unix::fs::symlink(private, &link).unwrap();
        paths.into_iter().chain([link])
    };
    let linked = results(&mut workspace, &mut config, request(Some(true)), paths);
    let scan = linked.scan_id.as_deref().unwrap();
    for item in &linked.items {
        let id = item.id.unwrap();
        if id == 3 {
            assert!(matches!(
                read(&mut workspace, &mut config, scan, id),
                Response::WorkspaceDocument(doc) if doc.truncated && body.starts_with(&doc.body)
            ));
        } else {
            assert!(matches!(
                read(&mut workspace, &mut config, scan, id),
                Response::Error(_)
            ));
        }
    }

    fs::rename(&kb, base.join("previous")).unwrap();
    fs::create_dir_all(&home).unwrap();
    fs::write(kb.join("readable.md"), "Replacement folder").unwrap();
    assert!(matches!(
        read(&mut workspace, &mut config, scan, 3),
        Response::Error(_)
    ));
}

#[cfg(windows)]
#[test]
fn picker_windows_spelling_matches_conventional_drive_and_share_paths() {
    let root = Path::new(r"\\?\C:\Library");
    assert_eq!(
        relative_markdown(Path::new(r"C:\Library\section\field study.md"), root),
        Some(PathBuf::from(r"section\field study.md"))
    );
    assert!(relative_markdown(Path::new(r"D:\Library\field study.md"), root).is_none());
    assert!(relative_markdown(Path::new(r"C:\Library\file.txt:preview.md"), root).is_none());
    assert!(relative_markdown(Path::new(r"C:\Library\section..\file.md"), root).is_none());
    let share = Path::new(r"\\?\UNC\server\shared\Library");
    assert_eq!(
        relative_markdown(Path::new(r"\\server\shared\Library\report.md"), share),
        Some(PathBuf::from("report.md"))
    );
    assert!(relative_markdown(Path::new(r"\\server\other\Library\report.md"), share).is_none());
    assert!(relative_markdown(Path::new(r"\\other\shared\Library\report.md"), share).is_none());
}

#[test]
fn a_folder_change_during_provider_search_disables_preview_ids() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let kb = base.join("library");
    fs::create_dir(&kb).unwrap();
    let source = kb.join("study.md");
    fs::write(&source, "Inside both the previous and new knowledge base.").unwrap();
    let config_path = base.join("config.toml");
    let mut config = selected_at(config_path.clone(), &base, None);
    set_provider(&config, REVISION);

    let mut workspace = Workspace::default();
    let response = workspace.search_provider_with(&mut config, request(Some(true)), |_, _, _| {
        let mut settings = ConfigStore::load_from(config_path);
        let mut snapshot = settings.snapshot().clone();
        snapshot.storage.as_mut().unwrap().knowledge_base_dir = kb.to_str().map(str::to_owned);
        let revision = settings.revision().to_owned();
        let identity = crate::vault::selected_root_identity(&kb).unwrap();
        settings
            .update_with_grants(snapshot, &revision, None, Some(&identity), None)
            .unwrap()
            .unwrap();
        Ok((hits([source.clone()]), false))
    });
    let Response::KnowledgeSearchResults(results_before_change) = response else {
        panic!("the search should still return its excerpt");
    };
    assert_eq!(results_before_change.items[0].snippet, "An excerpt.");
    assert_eq!(results_before_change.items[0].id, None);
    assert_eq!(results_before_change.scan_id, None);
    let results_after_change = results(&mut workspace, &mut config, request(Some(true)), [source]);
    assert!(results_after_change.scan_id.is_some());
    assert_eq!(results_after_change.items[0].id, Some(0));
}
