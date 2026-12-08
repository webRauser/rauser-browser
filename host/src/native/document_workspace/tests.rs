use std::fs;

use brauser_protocol::StorageConfig;

use super::*;
use crate::config::empty_config;
use crate::markdown::yaml_string;
use crate::vault::{selected_root_identity, url_record_key};

const URL: &str = "https://library.example.test/record";

fn selected(home: &Path, knowledge: Option<&Path>) -> ConfigStore {
    selected_at(home.join("config.toml"), home, knowledge)
}

fn selected_at(config_path: PathBuf, home: &Path, knowledge: Option<&Path>) -> ConfigStore {
    let mut config = ConfigStore::for_test(config_path);
    let snapshot = brauser_protocol::ConfigSnapshot {
        storage: Some(StorageConfig {
            root: home.to_string_lossy().into_owned(),
            profile: "neutral".into(),
            log_dir: LOGS_DIR.into(),
            pages_dir: "notes".into(),
            later_dir: LATER_DIR.into(),
            artifacts_dir: ARTIFACTS_DIR.into(),
            summaries_dir: Some(SUMMARIES_DIR.into()),
            knowledge_base_dir: knowledge.map(|path| path.to_string_lossy().into_owned()),
        }),
        ..empty_config()
    };
    let home_id = selected_root_identity(home).unwrap();
    let knowledge_id = knowledge.map(|path| selected_root_identity(path).unwrap());
    config
        .update_with_grants(
            snapshot,
            "missing",
            Some(&home_id),
            knowledge_id.as_deref(),
            None,
        )
        .unwrap()
        .unwrap();
    config
}

fn batch(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    query: &str,
    scan_id: Option<String>,
) -> DocumentWorkspaceBatch {
    let response = workspace.search(
        config,
        SearchDocumentWorkspaceRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "workspace-fixture".into(),
            query: query.into(),
            scan_id,
            summaries_only: None,
        },
    );
    let Response::DocumentWorkspaceBatch(batch) = response else {
        panic!("{response:?}")
    };
    batch
}

fn read(workspace: &Workspace, config: &mut ConfigStore, scan_id: &str, id: u32) -> Response {
    workspace.read(
        config,
        ReadWorkspaceDocumentRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "preview-fixture".into(),
            scan_id: scan_id.into(),
            id,
        },
    )
}

fn write_summary(home: &Path, body: &str) {
    let key = url_record_key(URL).unwrap();
    let summaries = home.join(SUMMARIES_DIR);
    fs::create_dir_all(&summaries).unwrap();
    let name = summary_filename(&key, URL).unwrap();
    fs::write(summaries.join(name), format!(
        "---\nbrauser:\n  kind: summary\n  canonical_url: {}\n  url_id: {}\ntitle: \"Saved study\"\n---\n\n{body}\n",
        yaml_string(URL), yaml_string(&key.value),
    )).unwrap();
}

#[test]
fn searches_both_sources_incrementally_and_reads_checked_markdown() {
    let tree = tempfile::tempdir().unwrap();
    let home = tree.path().join("brauser");
    fs::create_dir(&home).unwrap();
    let mut config = selected(&home, Some(tree.path()));
    let knowledge = tree.path().join("topics");
    fs::create_dir(&knowledge).unwrap();
    for n in 0..35 {
        fs::write(
            knowledge.join(format!("study-{n}.md")),
            "---\r\ntitle: Topic study\r\n---\r\n\nAn Aurora decision.",
        )
        .unwrap();
    }
    fs::write(knowledge.join("notes.summary.md"), "# Aurora team notes").unwrap();
    write_summary(&home, "An AURORA result from a captured page.");
    fs::write(home.join("summaries/fake.summary.md"), "# fake\nAurora").unwrap();
    fs::create_dir(tree.path().join(".private")).unwrap();
    fs::write(tree.path().join(".private/secret.md"), "Aurora").unwrap();
    fs::create_dir(home.join(ARTIFACTS_DIR)).unwrap();
    fs::write(home.join("artifacts/metadata.md"), "Aurora").unwrap();

    let mut workspace = Workspace::default();
    let first = batch(&mut workspace, &mut config, "AuRoRa", None);
    assert!(!first.items.is_empty() && !first.complete);
    let scan_id = first.scan_id;
    let mut hits = first.items;
    for _ in 0..30 {
        let page = batch(&mut workspace, &mut config, "Aurora", Some(scan_id.clone()));
        assert!(!page.knowledge_unavailable && !page.summaries_unavailable);
        hits.extend(page.items);
        if page.complete {
            break;
        }
    }
    assert_eq!(hits.len(), 37);
    assert!(hits.iter().any(|hit| hit.title == "Aurora team notes"));
    let summaries: Vec<_> = hits
        .iter()
        .filter(|hit| hit.kind == Kind::Summary)
        .collect();
    assert_eq!(
        summaries.len(),
        1,
        "the managed home also sits under the KB"
    );
    let other = hits.iter().find(|hit| hit.title == "Topic study").unwrap();
    assert_eq!(other.title, "Topic study");
    assert!(other.snippet.contains("Aurora"));
    assert!(matches!(read(&workspace, &mut config, &scan_id, other.id),
        Response::WorkspaceDocument(doc) if doc.body.trim() == "An Aurora decision." && doc.source_url.is_none()));
    assert!(
        matches!(read(&workspace, &mut config, &scan_id, summaries[0].id),
        Response::WorkspaceDocument(doc) if doc.body.contains("captured page") && doc.source_url.as_deref() == Some(URL))
    );
    assert!(
        matches!(read(&Workspace::default(), &mut config, &scan_id, other.id),
        Response::Error(error) if error.code == ErrorCode::Conflict)
    );

    fs::write(tree.path().join(&other.path), "Updated after scanning.").unwrap();
    assert!(matches!(read(&workspace, &mut config, &scan_id, other.id),
        Response::Error(error) if error.code == ErrorCode::Conflict));
}

#[test]
fn external_search_scope_scans_only_owned_summaries() {
    let home = tempfile::tempdir().unwrap();
    let mut config = selected(home.path(), None);
    fs::write(home.path().join("local.md"), "Aurora knowledge-base text").unwrap();
    write_summary(home.path(), "Aurora summary text");
    let mut workspace = Workspace::default();
    let request = SearchDocumentWorkspaceRequest {
        protocol_version: PROTOCOL_VERSION,
        request_id: "summary-scan".into(),
        query: "Aurora".into(),
        scan_id: None,
        summaries_only: Some(true),
    };
    let Response::DocumentWorkspaceBatch(batch) = workspace.search(&mut config, request.clone())
    else {
        panic!("expected a summary batch");
    };
    assert_eq!(batch.checked, 1);
    assert_eq!(batch.items.len(), 1);
    assert_eq!(batch.items[0].kind, Kind::Summary);
    assert!(!batch.knowledge_unavailable);
    assert!(
        matches!(read(&workspace, &mut config, &batch.scan_id, batch.items[0].id),
        Response::WorkspaceDocument(doc) if doc.body.contains("Aurora summary text"))
    );
    let continuation = SearchDocumentWorkspaceRequest {
        scan_id: Some(batch.scan_id),
        summaries_only: None,
        ..request
    };
    assert!(matches!(workspace.search(&mut config, continuation),
        Response::Error(error) if error.code == ErrorCode::Conflict));
}

#[test]
fn replaced_knowledge_base_leaves_owned_summaries_available() {
    let home = tempfile::tempdir().unwrap();
    let tree = tempfile::tempdir().unwrap();
    let knowledge = tree.path().join("library");
    fs::create_dir(&knowledge).unwrap();
    fs::write(knowledge.join("original.md"), "Aurora").unwrap();
    let mut config = selected(home.path(), Some(&knowledge));
    write_summary(home.path(), "Aurora");
    let mut workspace = Workspace::default();
    let first = batch(&mut workspace, &mut config, "Aurora", None);
    let hit = first
        .items
        .iter()
        .find(|hit| hit.kind == Kind::Knowledge)
        .unwrap();
    fs::rename(&knowledge, tree.path().join("moved")).unwrap();
    fs::create_dir(&knowledge).unwrap();
    fs::write(knowledge.join("replacement.md"), "Aurora").unwrap();
    assert!(
        matches!(read(&workspace, &mut config, &first.scan_id, hit.id),
        Response::Error(error) if error.code == ErrorCode::Conflict)
    );
    let summary = first
        .items
        .iter()
        .find(|hit| hit.kind == Kind::Summary)
        .unwrap();
    assert!(
        matches!(read(&workspace, &mut config, &first.scan_id, summary.id),
        Response::WorkspaceDocument(doc) if doc.source_url.as_deref() == Some(URL))
    );
    let next = batch(&mut workspace, &mut config, "Aurora", None);
    assert!(next.knowledge_unavailable);
    assert!(next.items.iter().all(|hit| hit.kind == Kind::Summary));
    assert_eq!(next.items.len(), 1);
}

#[test]
fn replacement_home_cannot_expose_managed_folders_as_knowledge_documents() {
    let fixture = tempfile::tempdir().unwrap();
    let kb = fixture.path().join("kb");
    let home = kb.join("brauser");
    fs::create_dir_all(&home).unwrap();
    let mut config = selected_at(fixture.path().join("config.toml"), &home, Some(&kb));
    fs::rename(&home, fixture.path().join("former-home")).unwrap();
    for name in [SUMMARIES_DIR, ARTIFACTS_DIR, LOGS_DIR, LATER_DIR] {
        fs::create_dir_all(home.join(name)).unwrap();
        fs::write(
            home.join(name).join("generated.md"),
            "Aurora generated content",
        )
        .unwrap();
    }
    fs::write(kb.join("decision.md"), "Aurora user decision").unwrap();
    let first = batch(&mut Workspace::default(), &mut config, "Aurora", None);
    assert!(first.summaries_unavailable);
    assert!(!first.knowledge_unavailable);
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].path, "decision.md");
}

#[test]
fn overlapping_knowledge_search_excludes_legacy_paths_awaiting_migration() {
    let fixture = tempfile::tempdir().unwrap();
    let kb = fixture.path().join("kb");
    let home = kb.join("brauser");
    fs::create_dir_all(home.join("summaries")).unwrap();
    fs::create_dir_all(home.join("old/content")).unwrap();
    fs::create_dir_all(home.join("old/history")).unwrap();
    fs::write(kb.join("decision.md"), "Aurora user decision").unwrap();
    fs::write(home.join("old/content/summary.md"), "Aurora old summary").unwrap();
    fs::write(home.join("old/history/log.md"), "Aurora old log").unwrap();
    let config_path = fixture.path().join("config.toml");
    let mut config = selected_at(config_path.clone(), &home, Some(&kb));

    // Create the persisted pre-migration layout directly. Selecting new
    // settings requires fixed paths, so the normal updater can't create it.
    let old = fs::read_to_string(&config_path)
        .unwrap()
        .replace(
            "summaries_dir = \"summaries\"",
            "summaries_dir = \"old/content\"",
        )
        .replace("log_dir = \"logs\"", "log_dir = \"old/history\"");
    assert!(
        old.contains("summaries_dir = \"old/content\"")
            && old.contains("log_dir = \"old/history\"")
    );
    fs::write(config_path, old).unwrap();

    let mut workspace = Workspace::default();
    let first = batch(&mut workspace, &mut config, "Aurora", None);
    assert!(first.summaries_unavailable);
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].path, "decision.md");
}

#[test]
fn rechecks_on_disk_config_after_opening_a_previously_selected_root() {
    let fixture = tempfile::tempdir().unwrap();
    let mut config = selected(fixture.path(), None);
    let before = config.revision().to_owned();
    assert!(revision_matches(&config, &before));
    let _verified = Roots::open_source(&config, Kind::Knowledge).unwrap();
    let mut writer = ConfigStore::for_test(fixture.path().join("config.toml"));
    writer.refresh().unwrap();
    let mut updated = writer.snapshot().clone();
    updated.strip_params.push("example".into());
    writer.update(updated, &before).unwrap().unwrap();
    assert_eq!(
        config.revision(),
        before,
        "the reader snapshot still names the previous settings"
    );
    assert!(!revision_matches(&config, &before));
    config.refresh().unwrap();
    assert!(revision_matches(&config, config.revision()));
}

#[test]
fn unicode_literal_search_shows_the_occurrence_in_a_long_paragraph() {
    let text = format!("{} ΚΟΣΜΟΣ is the matching word.", "début ".repeat(80));
    let path = Path::new("topic.md");
    let doc = document(Kind::Knowledge, path, text.as_bytes()).unwrap();
    let sigma = CaseMapper::new().fold_string("ς");
    let snippet = doc.match_query(path, &sigma).unwrap();
    assert!(snippet.contains("ΚΟΣΜΟΣ"));
    assert!(snippet.chars().count() <= 200);
}

#[cfg(unix)]
#[test]
fn skips_links_and_caps_the_worst_case_encoded_preview() {
    let home = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let mut config = selected(home.path(), None);
    fs::write(outside.path().join("hidden.md"), "Aurora, beyond the root.").unwrap();
    std::os::unix::fs::symlink(outside.path(), home.path().join("linked-dir")).unwrap();
    std::os::unix::fs::symlink(
        outside.path().join("hidden.md"),
        home.path().join("linked.md"),
    )
    .unwrap();
    let contents = format!("# Aurora\n{}", "\u{1}".repeat(PREVIEW_BYTES + 8));
    fs::write(home.path().join("source.md"), contents).unwrap();
    fs::write(
        home.path().join("oversize.md"),
        vec![0; FILE_BYTES as usize + 1],
    )
    .unwrap();
    let mut workspace = Workspace::default();
    let first = batch(&mut workspace, &mut config, "aurora", None);
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].path, "source.md");
    assert_eq!(first.skipped, 1);
    let data = read(&workspace, &mut config, &first.scan_id, first.items[0].id);
    assert!(
        matches!(&data, Response::WorkspaceDocument(doc) if doc.truncated && doc.body.len() == PREVIEW_BYTES)
    );
    assert!(serde_json::to_vec(&data).unwrap().len() < crate::frame::MAX_OUTBOUND_BYTES);
}
