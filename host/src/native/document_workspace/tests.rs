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

pub(super) fn selected_at(
    config_path: PathBuf,
    home: &Path,
    knowledge: Option<&Path>,
) -> ConfigStore {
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
            browse: None,
            include_captures: None,
        },
    );
    let Response::DocumentWorkspaceBatch(batch) = response else {
        panic!("{response:?}")
    };
    batch
}

fn read(workspace: &mut Workspace, config: &mut ConfigStore, scan_id: &str, id: u32) -> Response {
    workspace.read(
        config,
        ReadWorkspaceDocumentRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "preview-fixture".into(),
            scan_id: scan_id.into(),
            id,
            shortlist_profile_key: None,
            view_id: None,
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
    let mut complete = first.complete;
    let mut saw_partial_results = !complete && !first.items.is_empty();
    let scan_id = first.scan_id;
    let mut hits = first.items;
    for _ in 0..30 {
        if complete {
            break;
        }
        let page = batch(&mut workspace, &mut config, "Aurora", Some(scan_id.clone()));
        assert!(!page.knowledge_unavailable && !page.summaries_unavailable);
        complete = page.complete;
        saw_partial_results |= !complete && !page.items.is_empty();
        hits.extend(page.items);
    }
    assert!(
        complete,
        "the scan should complete within the fixture's batch limit"
    );
    assert!(
        saw_partial_results,
        "a nonempty batch should arrive before completion"
    );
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
    assert!(
        matches!(read(&mut workspace, &mut config, &scan_id, other.id),
        Response::WorkspaceDocument(doc) if doc.body.trim() == "An Aurora decision." && doc.source_url.is_none())
    );
    assert!(
        matches!(read(&mut workspace, &mut config, &scan_id, summaries[0].id),
        Response::WorkspaceDocument(doc) if doc.body.contains("captured page") && doc.source_url.as_deref() == Some(URL))
    );
    assert!(
        matches!(read(&mut Workspace::default(), &mut config, &scan_id, other.id),
        Response::Error(error) if error.code == ErrorCode::Conflict)
    );

    fs::write(tree.path().join(&other.path), "Updated after scanning.").unwrap();
    assert!(
        matches!(read(&mut workspace, &mut config, &scan_id, other.id),
        Response::Error(error) if error.code == ErrorCode::Conflict)
    );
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
        browse: None,
        include_captures: None,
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
        matches!(read(&mut workspace, &mut config, &batch.scan_id, batch.items[0].id),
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
        matches!(read(&mut workspace, &mut config, &first.scan_id, hit.id),
        Response::Error(error) if error.code == ErrorCode::Conflict)
    );
    let summary = first
        .items
        .iter()
        .find(|hit| hit.kind == Kind::Summary)
        .unwrap();
    assert!(
        matches!(read(&mut workspace, &mut config, &first.scan_id, summary.id),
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
fn knowledge_exclusions_distinguish_folders_and_follow_real_case_aliases() {
    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path().join("home");
    let managed = home.join(SUMMARIES_DIR);
    let alternate = home.join("Summaries");
    fs::create_dir_all(&managed).unwrap();
    fs::write(managed.join("generated.md"), "Aurora managed content").unwrap();
    let distinct = match fs::create_dir(&alternate) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
        Err(error) => panic!("could not observe fixture case behavior: {error}"),
    };
    if distinct {
        fs::write(alternate.join("decision.md"), "Aurora user decision").unwrap();
    }

    // Exercise both an alternate spelling used as the entire KB and a
    // path under a broader KB. The fixture volume determines which branch
    // can run without modifying or mounting a volume.
    let mut config = selected_at(fixture.path().join("config.toml"), &home, Some(&alternate));
    assert_eq!(knowledge_exclusions(&config).0, !distinct);
    let mut workspace = Workspace::default();
    let mut response = batch(&mut workspace, &mut config, "Aurora", None);
    let mut paths = Vec::new();
    loop {
        paths.extend(response.items.into_iter().map(|hit| hit.path));
        if response.complete {
            break;
        }
        response = batch(
            &mut workspace,
            &mut config,
            "Aurora",
            Some(response.scan_id),
        );
    }
    if distinct {
        assert_eq!(paths, ["decision.md"]);
    } else {
        assert!(paths.is_empty());
    }

    let root = Dir::open_ambient_dir(&home, ambient_authority()).unwrap();
    let excluded = [PathBuf::from(SUMMARIES_DIR)];
    assert!(knowledge_path_excluded(
        &root,
        &Path::new(SUMMARIES_DIR).join("generated.md"),
        &excluded,
    ));
    assert_eq!(
        knowledge_path_excluded(
            &root,
            &Path::new("Summaries").join("document.md"),
            &excluded
        ),
        !distinct,
    );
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
    let _verified = Roots::open_knowledge(&config).unwrap();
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
    let data = read(
        &mut workspace,
        &mut config,
        &first.scan_id,
        first.items[0].id,
    );
    assert!(
        matches!(&data, Response::WorkspaceDocument(doc) if doc.truncated && doc.body.len() == PREVIEW_BYTES)
    );
    assert!(serde_json::to_vec(&data).unwrap().len() < crate::frame::MAX_OUTBOUND_BYTES);
}

const PROFILE_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROFILE_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn native(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    mut request: serde_json::Value,
) -> Response {
    request["protocol_version"] = serde_json::json!(PROTOCOL_VERSION);
    request["request_id"] = "shortlist-fixture".into();
    crate::native::dispatch_json(
        &serde_json::to_vec(&request).unwrap(),
        config,
        &mut crate::consent::ConsentAuthority::new(),
        &crate::native::SetupContext::new(),
        workspace,
    )
}

fn preview(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    query: &str,
    kind: Kind,
    profile: &str,
) -> WorkspaceDocument {
    let batch = batch(workspace, config, query, None);
    let hit = batch.items.iter().find(|hit| hit.kind == kind).unwrap();
    let response = native(
        workspace,
        config,
        serde_json::json!({
            "type": "read_workspace_document", "scan_id": batch.scan_id, "id": hit.id,
            "shortlist_profile_key": profile,
        }),
    );
    let Response::WorkspaceDocument(doc) = response else {
        panic!("{response:?}");
    };
    doc
}

fn keep(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    profile: &str,
    token: &str,
) -> Response {
    native(
        workspace,
        config,
        serde_json::json!({
            "type": "keep_workspace_document", "profile_key": profile, "keep_token": token,
        }),
    )
}

fn kept(response: Response) -> String {
    let Response::WorkspaceDocumentKept(kept) = response else {
        panic!("{response:?}");
    };
    assert_eq!(kept.request_id, "shortlist-fixture");
    kept.id
}

fn list(config: &mut ConfigStore, profile: &str) -> Vec<brauser_protocol::WorkspaceShortlistEntry> {
    let response = native(
        &mut Workspace::default(),
        config,
        serde_json::json!({"type": "list_workspace_shortlist", "profile_key": profile}),
    );
    let Response::WorkspaceShortlist(list) = response else {
        panic!("{response:?}");
    };
    list.items
}

fn reopen(
    config: &mut ConfigStore,
    profile: &str,
    id: &str,
) -> brauser_protocol::WorkspaceShortlistDocument {
    let response = native(
        &mut Workspace::default(),
        config,
        serde_json::json!({
            "type": "open_workspace_shortlist_item", "profile_key": profile, "id": id,
        }),
    );
    let Response::WorkspaceShortlistDocument(doc) = response else {
        panic!("{response:?}");
    };
    doc
}

fn remove(config: &mut ConfigStore, profile: &str, id: &str) -> Response {
    native(
        &mut Workspace::default(),
        config,
        serde_json::json!({
            "type": "remove_workspace_shortlist_item", "profile_key": profile, "id": id,
        }),
    )
}

fn assert_redacted(
    doc: brauser_protocol::WorkspaceShortlistDocument,
    state: brauser_protocol::WorkspaceShortlistState,
) {
    assert_eq!(doc.entry.state, state);
    assert_eq!(doc.entry.title, None);
    assert_eq!(doc.entry.kind, None);
    assert_eq!(doc.entry.document_key, None);
    assert_eq!(doc.entry.location, None);
    assert_eq!(doc.body, None);
    assert_eq!(doc.source_url, None);
    assert!(!doc.truncated);
}

#[test]
fn shortlist_persists_two_sources_and_scopes_id_and_proof_to_the_profile_and_port() {
    use brauser_protocol::WorkspaceShortlistState::{Ready, Unavailable};

    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    let mut config = selected(root, None);
    fs::write(
        root.join("research.md"),
        "# Research fixture\nEvidence alpha.",
    )
    .unwrap();
    write_summary(root, "Evidence beta.");
    let mut workspace = Workspace::default();

    let note = preview(
        &mut workspace,
        &mut config,
        "alpha",
        Kind::Knowledge,
        PROFILE_A,
    );
    let token = note.keep_token.as_deref().expect("checked local preview");
    assert!(list(&mut config, PROFILE_A).is_empty());
    assert!(
        matches!(keep(&mut Workspace::default(), &mut config, PROFILE_A, token),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_B, token),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    let note_id = kept(keep(&mut workspace, &mut config, PROFILE_A, token));
    assert_eq!(
        kept(keep(&mut workspace, &mut config, PROFILE_A, token)),
        note_id
    );

    let summary = preview(
        &mut workspace,
        &mut config,
        "beta",
        Kind::Summary,
        PROFILE_A,
    );
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_A, token),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    let summary_token = summary.keep_token.unwrap();
    let summary_id = kept(keep(&mut workspace, &mut config, PROFILE_A, &summary_token));

    let mut restarted = ConfigStore::for_test(root.join("config.toml"));
    let items = list(&mut restarted, PROFILE_A);
    assert_eq!(
        items.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        [&summary_id, &note_id]
    );
    assert!(items.iter().all(|row| row.state == Ready));
    assert_eq!(
        reopen(&mut restarted, PROFILE_A, &note_id).body.as_deref(),
        Some("# Research fixture\nEvidence alpha.")
    );
    assert_eq!(
        reopen(&mut restarted, PROFILE_A, &summary_id)
            .source_url
            .as_deref(),
        Some(URL)
    );

    assert!(list(&mut restarted, PROFILE_B).is_empty());
    assert_redacted(reopen(&mut restarted, PROFILE_B, &note_id), Unavailable);
    assert!(matches!(
        remove(&mut restarted, PROFILE_B, &note_id),
        Response::WorkspaceShortlistRemoved(_)
    ));
    assert_eq!(list(&mut restarted, PROFILE_A).len(), 2);
    let persisted = fs::read_to_string(root.join("workspace-shortlist.json")).unwrap();
    for excluded in [
        PROFILE_A,
        PROFILE_B,
        URL,
        "Research fixture",
        "Evidence alpha",
        "Evidence beta",
    ] {
        assert!(!persisted.contains(excluded));
    }
    assert!(matches!(
        remove(&mut restarted, PROFILE_A, &summary_id),
        Response::WorkspaceShortlistRemoved(_)
    ));
    assert_eq!(
        kept(keep(
            &mut workspace,
            &mut restarted,
            PROFILE_A,
            &summary_token
        )),
        summary_id,
    );
    assert_eq!(list(&mut restarted, PROFILE_A).len(), 1);
}

#[test]
fn shortlist_replacement_with_identical_bytes_refuses_old_proof_and_kept_revision() {
    use brauser_protocol::WorkspaceShortlistState::{Changed, Unavailable};

    let home = tempfile::tempdir().unwrap();
    let mut config = selected(home.path(), None);
    let note = home.path().join("decision.md");
    fs::write(&note, "# Durable fixture").unwrap();
    let mut workspace = Workspace::default();
    let initial = preview(
        &mut workspace,
        &mut config,
        "durable",
        Kind::Knowledge,
        PROFILE_A,
    );
    let old_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &initial.keep_token.unwrap(),
    ));

    let pending = preview(
        &mut workspace,
        &mut config,
        "durable",
        Kind::Knowledge,
        PROFILE_A,
    );
    let mut old_scan = Workspace::default();
    let matches = batch(&mut old_scan, &mut config, "durable", None);
    fs::rename(&note, home.path().join("original.md")).unwrap();
    fs::write(&note, "# Durable fixture").unwrap();
    assert!(
        matches!(read(&mut old_scan, &mut config, &matches.scan_id, matches.items[0].id),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_A, &pending.keep_token.unwrap()),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    assert_redacted(reopen(&mut config, PROFILE_A, &old_id), Changed);

    fs::remove_file(home.path().join("original.md")).unwrap();
    let fresh = preview(
        &mut workspace,
        &mut config,
        "durable",
        Kind::Knowledge,
        PROFILE_A,
    );
    let new_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &fresh.keep_token.unwrap(),
    ));
    assert_ne!(old_id, new_id);
    assert_redacted(reopen(&mut config, PROFILE_A, &old_id), Unavailable);
    assert!(matches!(
        remove(&mut config, PROFILE_A, &old_id),
        Response::WorkspaceShortlistRemoved(_)
    ));
    assert_eq!(list(&mut config, PROFILE_A)[0].id, new_id);

    fs::write(&note, "# Edited fixture").unwrap();
    assert_redacted(reopen(&mut config, PROFILE_A, &new_id), Changed);
    assert!(matches!(
        remove(&mut config, PROFILE_A, &new_id),
        Response::WorkspaceShortlistRemoved(_)
    ));
    assert_eq!(fs::read_to_string(note).unwrap(), "# Edited fixture");
}

#[test]
fn shortlist_read_fence_withholds_edits_and_replacements_but_keeps_other_rows_ready() {
    use brauser_protocol::{
        ListWorkspaceShortlistRequest, OpenWorkspaceShortlistItemRequest,
        WorkspaceShortlistState::{Ready, Unavailable},
    };

    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path().join("home");
    let kb = fixture.path().join("kb");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&kb).unwrap();
    let mut config = selected_at(fixture.path().join("config.toml"), &home, Some(&kb));
    let file = kb.join("decision.md");
    let original = "# Fixture decision";
    fs::write(&file, original).unwrap();
    write_summary(&home, "Fixture evidence.");
    let mut workspace = Workspace::default();

    let note = preview(
        &mut workspace,
        &mut config,
        "decision",
        Kind::Knowledge,
        PROFILE_A,
    );
    let note_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &note.keep_token.unwrap(),
    ));
    let summary = preview(
        &mut workspace,
        &mut config,
        "evidence",
        Kind::Summary,
        PROFILE_A,
    );
    let summary_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &summary.keep_token.unwrap(),
    ));

    let ready = list(&mut config, PROFILE_A);
    assert_eq!(ready.len(), 2);
    assert!(ready.iter().all(|entry| entry.state == Ready));
    assert_eq!(
        reopen(&mut config, PROFILE_A, &note_id).body.as_deref(),
        Some(original)
    );

    let response = Workspace::list_with(
        &mut config,
        ListWorkspaceShortlistRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "read-fence-fixture".into(),
            profile_key: PROFILE_A.into(),
            view_id: None,
        },
        || fs::write(&file, "# Updated fixture decision").unwrap(),
    );
    let Response::WorkspaceShortlist(fenced) = response else {
        panic!("{response:?}");
    };
    let changed = fenced.items.iter().find(|row| row.id == note_id).unwrap();
    assert_eq!(changed.state, Unavailable);
    assert!(changed.title.is_none() && changed.kind.is_none());
    let ready = fenced
        .items
        .iter()
        .find(|row| row.id == summary_id)
        .unwrap();
    assert_eq!(ready.state, Ready);
    assert_eq!(ready.title.as_deref(), Some("Saved study"));

    fs::write(&file, original).unwrap();
    assert_eq!(
        reopen(&mut config, PROFILE_A, &note_id).body.as_deref(),
        Some(original)
    );
    let response = Workspace::open_with(
        &mut config,
        OpenWorkspaceShortlistItemRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "read-fence-fixture".into(),
            profile_key: PROFILE_A.into(),
            view_id: None,
            id: note_id,
        },
        || {
            fs::rename(&file, kb.join("original.md")).unwrap();
            fs::write(&file, original).unwrap();
        },
    );
    let Response::WorkspaceShortlistDocument(fenced) = response else {
        panic!("{response:?}");
    };
    assert_redacted(fenced, Unavailable);
}

#[test]
fn shortlist_concurrent_keeps_merge_and_deduplicate() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    let mut config = selected(root, None);
    fs::write(root.join("one.md"), "# Fixture one").unwrap();
    fs::write(root.join("two.md"), "# Fixture two").unwrap();
    let candidates = ["fixture one", "fixture one", "fixture two"].map(|query| {
        let mut workspace = Workspace::default();
        let doc = preview(
            &mut workspace,
            &mut config,
            query,
            Kind::Knowledge,
            PROFILE_A,
        );
        (workspace, doc.keep_token.unwrap())
    });
    let barrier = std::sync::Barrier::new(candidates.len());
    let ids = std::thread::scope(|scope| {
        let barrier = &barrier;
        let threads = candidates.map(|(mut workspace, token)| {
            scope.spawn(move || {
                let mut config = ConfigStore::for_test(root.join("config.toml"));
                barrier.wait();
                kept(keep(&mut workspace, &mut config, PROFILE_A, &token))
            })
        });
        threads.map(|thread| thread.join().unwrap())
    });
    assert_eq!(ids[0], ids[1]);
    assert_ne!(ids[0], ids[2]);
    assert_eq!(list(&mut config, PROFILE_A).len(), 2);
}

#[test]
fn shortlist_keeps_proof_across_scan_continuations_and_clears_it_on_new_preview() {
    let home = tempfile::tempdir().unwrap();
    let mut config = selected(home.path(), None);
    for n in 0..24 {
        fs::write(
            home.path().join(format!("fixture-{n}.md")),
            "# Scan fixture",
        )
        .unwrap();
    }
    let mut workspace = Workspace::default();
    let first = batch(&mut workspace, &mut config, "scan", None);
    assert!(!first.complete);
    let preview_hit = |workspace: &mut Workspace, config: &mut ConfigStore, hit: u32| {
        let Response::WorkspaceDocument(doc) = native(
            workspace,
            config,
            serde_json::json!({
                "type": "read_workspace_document", "scan_id": first.scan_id, "id": hit,
                "shortlist_profile_key": PROFILE_A,
            }),
        ) else {
            panic!("expected checked preview");
        };
        doc.keep_token.unwrap()
    };

    let proof = preview_hit(&mut workspace, &mut config, first.items[0].id);
    let next = batch(
        &mut workspace,
        &mut config,
        "scan",
        Some(first.scan_id.clone()),
    );
    assert_eq!(next.scan_id, first.scan_id);
    let id = kept(keep(&mut workspace, &mut config, PROFILE_A, &proof));
    let fresh = preview_hit(&mut workspace, &mut config, first.items[0].id);
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_A, &proof),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    assert_eq!(
        kept(keep(&mut workspace, &mut config, PROFILE_A, &fresh)),
        id
    );
    batch(&mut workspace, &mut config, "scan", None);
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_A, &fresh),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
}

fn publish_provider(config: &ConfigStore, url: Option<&str>) {
    let json = serde_json::json!({
        "format": 1,
        "generation": uuid::Uuid::new_v4().to_string(),
        "connection": url.map(|url| serde_json::json!({
            "request": {"url": url, "method": "get", "query_field": "q"},
            "result": {"results": null, "title": "title", "snippet": null, "url": null},
        })),
    });
    let _lock = config.lock_current().unwrap();
    let dir = config.dir().unwrap();
    crate::config::publish_config(dir, &dir.join("knowledge-search.json"), &json.to_string())
        .unwrap();
}

#[test]
fn shortlist_provider_mode_withholds_kb_details_and_preserves_independent_summaries() {
    use brauser_protocol::WorkspaceShortlistState::{Ready, Unavailable};

    let provider = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    provider.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/search", provider.local_addr().unwrap());
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let home = root.join("home");
    let kb = root.join("kb");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&kb).unwrap();
    let mut config = selected_at(root.join("config.toml"), &home, Some(&kb));
    fs::write(kb.join("policy.md"), "# Fixture policy").unwrap();
    write_summary(&home, "# Fixture independent");

    let mut workspace = Workspace::default();
    let note = preview(
        &mut workspace,
        &mut config,
        "policy",
        Kind::Knowledge,
        PROFILE_A,
    );
    let note_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &note.keep_token.unwrap(),
    ));
    let summary = preview(
        &mut workspace,
        &mut config,
        "independent",
        Kind::Summary,
        PROFILE_A,
    );
    let summary_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &summary.keep_token.unwrap(),
    ));
    let pending = preview(
        &mut workspace,
        &mut config,
        "policy",
        Kind::Knowledge,
        PROFILE_A,
    )
    .keep_token
    .unwrap();

    publish_provider(&config, Some(&endpoint));
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_A, &pending),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );
    assert!(
        preview(
            &mut Workspace::default(),
            &mut config,
            "policy",
            Kind::Knowledge,
            PROFILE_A
        )
        .keep_token
        .is_none()
    );
    assert_redacted(reopen(&mut config, PROFILE_A, &note_id), Unavailable);
    let rows = list(&mut config, PROFILE_A);
    assert_eq!(rows[0].state, Ready);
    assert_eq!(rows[1].state, Unavailable);
    assert!(rows[1].title.is_none() && rows[1].kind.is_none());
    assert_eq!(
        reopen(&mut config, PROFILE_A, &summary_id).entry.state,
        Ready
    );
    assert!(matches!(provider.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock));

    fs::write(root.join("knowledge-search.json"), "malformed").unwrap();
    assert_redacted(reopen(&mut config, PROFILE_A, &note_id), Unavailable);
    assert_eq!(
        reopen(&mut config, PROFILE_A, &summary_id).entry.state,
        Ready
    );

    publish_provider(&config, None);
    assert_eq!(reopen(&mut config, PROFILE_A, &note_id).entry.state, Ready);
    assert!(
        matches!(keep(&mut workspace, &mut config, PROFILE_A, &pending),
        Response::Error(e) if e.code == ErrorCode::Conflict)
    );

    fs::rename(&kb, root.join("former-kb")).unwrap();
    fs::create_dir(&kb).unwrap();
    fs::write(kb.join("policy.md"), "# Fixture policy").unwrap();
    assert_redacted(reopen(&mut config, PROFILE_A, &note_id), Unavailable);
    assert_eq!(
        reopen(&mut config, PROFILE_A, &summary_id).entry.state,
        Ready
    );
    assert!(matches!(
        remove(&mut config, PROFILE_A, &note_id),
        Response::WorkspaceShortlistRemoved(_)
    ));
    assert_eq!(
        fs::read_to_string(kb.join("policy.md")).unwrap(),
        "# Fixture policy"
    );
}

#[test]
fn shortlist_rechecks_summary_ownership_and_preserves_unreadable_state() {
    use brauser_protocol::WorkspaceShortlistState::Unavailable;

    let home = tempfile::tempdir().unwrap();
    let mut config = selected(home.path(), None);
    write_summary(home.path(), "Fixture summary.");
    let mut workspace = Workspace::default();
    let doc = preview(
        &mut workspace,
        &mut config,
        "fixture",
        Kind::Summary,
        PROFILE_A,
    );
    let id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &doc.keep_token.unwrap(),
    ));
    let key = url_record_key(URL).unwrap();
    let file = home
        .path()
        .join(SUMMARIES_DIR)
        .join(summary_filename(&key, URL).unwrap());
    fs::write(file, "# An unrelated file").unwrap();
    assert_redacted(reopen(&mut config, PROFILE_A, &id), Unavailable);

    let state = home.path().join("workspace-shortlist.json");
    let mut foreign =
        serde_json::from_slice::<serde_json::Value>(&fs::read(&state).unwrap()).unwrap();
    foreign["kind"] = "some_other_state".into();
    let bytes = serde_json::to_vec(&foreign).unwrap();
    fs::write(&state, &bytes).unwrap();
    assert!(matches!(remove(&mut config, PROFILE_A, &id),
        Response::Error(e) if e.code == ErrorCode::InvalidConfig));
    assert_eq!(fs::read(state).unwrap(), bytes);
}

#[test]
fn shortlist_does_not_reopen_a_kb_locator_now_under_a_managed_folder() {
    use brauser_protocol::WorkspaceShortlistState::Unavailable;

    let fixture = tempfile::tempdir().unwrap();
    let kb = fixture.path().join("kb");
    let first_home = fixture.path().join("first-home");
    let new_home = kb.join("new-home");
    fs::create_dir(&first_home).unwrap();
    fs::create_dir_all(new_home.join(SUMMARIES_DIR)).unwrap();
    fs::write(
        new_home.join("summaries/synthetic.md"),
        "# Fixture decision",
    )
    .unwrap();
    let mut config = selected_at(fixture.path().join("config.toml"), &first_home, Some(&kb));
    let mut workspace = Workspace::default();
    let doc = preview(
        &mut workspace,
        &mut config,
        "decision",
        Kind::Knowledge,
        PROFILE_A,
    );
    let id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &doc.keep_token.unwrap(),
    ));

    let mut next = config.snapshot().clone();
    next.storage.as_mut().unwrap().root = new_home.to_str().unwrap().into();
    let grant = selected_root_identity(&new_home).unwrap();
    let revision = config.revision().to_owned();
    assert!(
        config
            .update_with_grants(next, &revision, Some(&grant), None, None)
            .unwrap()
            .is_some()
    );
    assert_redacted(reopen(&mut config, PROFILE_A, &id), Unavailable);
    assert!(list(&mut config, PROFILE_A)[0].title.is_none());
    assert!(
        batch(&mut workspace, &mut config, "decision", None)
            .items
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn shortlist_refuses_symlink_aliases_inside_the_root() {
    use brauser_protocol::WorkspaceShortlistState::Unavailable;
    use std::os::unix::fs::symlink;

    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    let mut config = selected(root, None);
    fs::create_dir(root.join("drafts")).unwrap();
    fs::write(root.join("drafts/plan.md"), "# Draft fixture").unwrap();
    let mut workspace = Workspace::default();
    let doc = preview(
        &mut workspace,
        &mut config,
        "draft",
        Kind::Knowledge,
        PROFILE_A,
    );
    let id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &doc.keep_token.unwrap(),
    ));

    fs::rename(root.join("drafts"), root.join("former-drafts")).unwrap();
    symlink("former-drafts", root.join("drafts")).unwrap();
    assert_redacted(reopen(&mut config, PROFILE_A, &id), Unavailable);
    fs::remove_file(root.join("drafts")).unwrap();
    fs::rename(root.join("former-drafts"), root.join("drafts")).unwrap();
    fs::rename(root.join("drafts/plan.md"), root.join("same-object.md")).unwrap();
    symlink("../same-object.md", root.join("drafts/plan.md")).unwrap();
    assert_redacted(reopen(&mut config, PROFILE_A, &id), Unavailable);
}

#[test]
fn browse_lists_checked_documents_without_a_phrase_or_provider_request() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let home = root.join("home");
    let kb = root.join("kb");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&kb).unwrap();
    let mut config = selected_at(root.join("config.toml"), &home, Some(&kb));
    fs::write(kb.join("brief.MARKDOWN"), "# Local fixture").unwrap();
    fs::write(kb.join(".hidden.md"), "# Hidden fixture").unwrap();
    fs::write(kb.join("invalid.md"), [0xff]).unwrap();
    write_summary(&home, "# Summary fixture");

    let mut workspace = Workspace::default();
    let browse = |workspace: &mut Workspace, config: &mut ConfigStore| {
        let response = native(
            workspace,
            config,
            serde_json::json!({
                "type": "search_document_workspace",
                "query": "",
                "browse": true,
                "scan_id": null,
            }),
        );
        let Response::DocumentWorkspaceBatch(batch) = response else {
            panic!("{response:?}");
        };
        batch
    };
    let first = browse(&mut workspace, &mut config);
    assert_eq!(first.items.len(), 2);
    let note = first
        .items
        .iter()
        .find(|hit| hit.kind == Kind::Knowledge)
        .unwrap();
    assert_eq!(note.path, "brief.MARKDOWN");
    assert!(note.document_key.is_some());
    assert!(first.items.iter().all(|hit| hit.snippet.is_empty()));
    let legacy = batch(&mut Workspace::default(), &mut config, "fixture", None);
    assert_eq!(legacy.items.len(), 2);
    assert!(legacy.items.iter().all(|hit| hit.document_key.is_none()));

    let provider = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    provider.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/search", provider.local_addr().unwrap());
    publish_provider(&config, Some(&endpoint));
    assert!(matches!(
        read(&mut workspace, &mut config, &first.scan_id, note.id),
        Response::Error(error) if error.code == ErrorCode::Conflict
    ));
    let api = browse(&mut workspace, &mut config);
    assert_eq!(api.items.len(), 1);
    assert_eq!(api.items[0].kind, Kind::Summary);
    assert!(matches!(provider.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock));

    fs::write(root.join("knowledge-search.json"), "malformed").unwrap();
    let unreadable = browse(&mut workspace, &mut config);
    assert_eq!(unreadable.items.len(), 1);
    assert_eq!(unreadable.items[0].kind, Kind::Summary);
    assert_eq!(api.items[0].document_key, unreadable.items[0].document_key);
    assert!(matches!(
        native(
            &mut workspace,
            &mut config,
            serde_json::json!({
                "type": "search_document_workspace",
                "query": "fixture",
                "browse": true,
                "scan_id": null,
            }),
        ),
        Response::Error(error) if error.code == ErrorCode::InvalidRequest
    ));
}

fn write_captured_page(home: &Path, id: &str, title: &str, opened: u32, timeline: &str) -> PathBuf {
    let artifact_type = "fixture.page";
    let name =
        crate::index::artifact_file(ARTIFACTS_DIR, id, artifact_type, "library.example.test");
    let path = home.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, format!(
        "---\ntitle: {}\nurl: {}\nbrauser:\n  kind: artifact\n  artifact_id: {}\n  type: {}\n  opens: {opened}\n---\n\n## Timeline\n\n{timeline}\n",
        yaml_string(title), yaml_string(URL), yaml_string(id), yaml_string(artifact_type),
    )).unwrap();
    path
}

fn captured_workspace_request(query: &str) -> SearchDocumentWorkspaceRequest {
    SearchDocumentWorkspaceRequest {
        protocol_version: PROTOCOL_VERSION,
        request_id: "captured-workspace".into(),
        query: query.into(),
        scan_id: None,
        summaries_only: None,
        browse: Some(query.is_empty()),
        include_captures: Some(true),
    }
}

fn collect_workspace(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    mut request: SearchDocumentWorkspaceRequest,
) -> (String, Vec<DocumentWorkspaceHit>) {
    let mut hits = Vec::new();
    for _ in 0..30 {
        let response = workspace.search(config, request.clone());
        let Response::DocumentWorkspaceBatch(batch) = response else {
            panic!("{response:?}");
        };
        assert_eq!(batch.captures_unavailable, Some(false));
        assert!(batch.items.len() <= BATCH_RESULTS);
        hits.extend(batch.items);
        if batch.complete {
            return (batch.scan_id, hits);
        }
        request.scan_id = Some(batch.scan_id);
    }
    panic!("Workspace fixture did not finish");
}

#[test]
fn workspace_browses_captured_pages_and_kb_site_summaries_with_api_connected() {
    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path().join("home");
    let kb = fixture.path().join("kb");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&kb).unwrap();
    let mut config = selected_at(fixture.path().join("config.toml"), &home, Some(&kb));
    let captured = write_captured_page(
        &home,
        "fixture/captured",
        "Workspace capture fixture",
        1,
        "",
    );
    write_captured_page(
        &home,
        "fixture/summary-only",
        "Summary-only artifact fixture",
        0,
        "",
    );
    fs::copy(&captured, captured.with_file_name("copied-artifact.md")).unwrap();
    let other_site = captured
        .parent()
        .unwrap()
        .with_file_name("misplaced-example-test");
    fs::create_dir(&other_site).unwrap();
    fs::copy(&captured, other_site.join(captured.file_name().unwrap())).unwrap();
    write_captured_page(
        &home,
        "fixture/short-focus",
        "Short focus fixture",
        0,
        "- 2026-12-10 · focused <1 min",
    );
    fs::write(
        captured.with_file_name("foreign-artifact.md"),
        "# Foreign artifact fixture",
    )
    .unwrap();
    write_summary(&home, "# Home summary fixture");
    write_summary(&kb, "# KB site summary fixture");
    fs::write(kb.join("plain.md"), "# Ordinary KB Markdown").unwrap();
    fs::write(kb.join("summaries/fake.summary.md"), "# Unchecked summary").unwrap();

    let provider = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    provider.set_nonblocking(true).unwrap();
    publish_provider(
        &config,
        Some(&format!("http://{}/search", provider.local_addr().unwrap())),
    );

    let mut workspace = Workspace::default();
    let (scan_id, hits) =
        collect_workspace(&mut workspace, &mut config, captured_workspace_request(""));
    assert_eq!(hits.len(), 4, "{hits:?}");
    assert!(
        hits.iter()
            .any(|hit| hit.kind == Kind::Capture && hit.title == "Short focus fixture")
    );
    let captured = hits
        .iter()
        .find(|hit| hit.title == "Workspace capture fixture")
        .unwrap();
    let kb_summary = hits.iter().find(|hit| hit.kind == Kind::Knowledge).unwrap();
    assert_eq!(captured.title, "Workspace capture fixture");
    assert!(Path::new(&kb_summary.path).starts_with(SUMMARIES_DIR));

    for (id, text) in [
        (captured.id, "## Timeline"),
        (kb_summary.id, "KB site summary fixture"),
    ] {
        let response = workspace.read(
            &mut config,
            ReadWorkspaceDocumentRequest {
                protocol_version: PROTOCOL_VERSION,
                request_id: "read-new-sources".into(),
                scan_id: scan_id.clone(),
                id,
                shortlist_profile_key: Some(PROFILE_A.into()),
                view_id: Some(VIEW_A.into()),
            },
        );
        assert!(matches!(response,
            Response::WorkspaceDocument(doc) if doc.body.contains(text)
            && doc.source_url.as_deref() == Some(URL) && doc.keep_token.is_none()
            && doc.pin_token.is_none() && doc.editable.is_none()));
    }
    assert!(matches!(provider.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock));

    publish_provider(&config, Some("http://127.0.0.1:1/another-search"));
    assert!(
        matches!(read(&mut workspace, &mut config, &scan_id, kb_summary.id),
        Response::Error(error) if error.code == ErrorCode::Conflict)
    );
    assert!(matches!(
        read(&mut workspace, &mut config, &scan_id, captured.id),
        Response::WorkspaceDocument(_)
    ));

    let mut phrase = captured_workspace_request("fixture");
    phrase.summaries_only = Some(true);
    let (_, hits) = collect_workspace(&mut workspace, &mut config, phrase);
    assert_eq!(
        hits.iter().map(|hit| hit.kind).collect::<Vec<_>>(),
        [Kind::Summary, Kind::Capture, Kind::Capture]
    );

    publish_provider(&config, None);
    let (_, hits) = collect_workspace(
        &mut workspace,
        &mut config,
        captured_workspace_request("fixture"),
    );
    assert!(hits.iter().any(|hit| hit.kind == Kind::Capture));
    assert!(
        hits.iter()
            .any(|hit| hit.kind == Kind::Knowledge && hit.snippet.contains("KB site summary"))
    );
}

#[cfg(unix)]
#[test]
fn workspace_rechecks_captured_and_kb_summary_children_before_disclosure() {
    for (kind, directory) in [
        (Kind::Capture, ARTIFACTS_DIR),
        (Kind::Knowledge, SUMMARIES_DIR),
    ] {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path().join("home");
        let kb = fixture.path().join("kb");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&kb).unwrap();
        let mut config = selected_at(fixture.path().join("config.toml"), &home, Some(&kb));
        write_captured_page(&home, "fixture/captured", "Captured fixture", 1, "");
        write_summary(&kb, "# KB site summary fixture");
        publish_provider(&config, Some("http://127.0.0.1:1/search"));
        let mut workspace = Workspace::default();
        let (scan_id, hits) =
            collect_workspace(&mut workspace, &mut config, captured_workspace_request(""));
        let id = hits.iter().find(|hit| hit.kind == kind).unwrap().id;
        let current = if kind == Kind::Capture { home } else { kb }.join(directory);
        let previous = current.with_extension("previous");
        let response = workspace.read_with(
            &mut config,
            ReadWorkspaceDocumentRequest {
                protocol_version: PROTOCOL_VERSION,
                request_id: "read-replaced-child".into(),
                scan_id,
                id,
                shortlist_profile_key: None,
                view_id: None,
            },
            || {
                fs::rename(&current, &previous).unwrap();
                std::os::unix::fs::symlink(&previous, &current).unwrap();
            },
        );
        assert!(matches!(response, Response::Error(error) if error.code == ErrorCode::Conflict));
    }
}

#[test]
fn workspace_batch_spends_its_step_budget_on_active_sources() {
    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path().join("home");
    let kb = fixture.path().join("kb");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&kb).unwrap();
    let config = selected_at(fixture.path().join("config.toml"), &home, Some(&kb));
    for index in 0..=BATCH_STEPS {
        fs::write(kb.join(format!("note-{index}.md")), "# Fixture note").unwrap();
    }

    for include_captures in [false, true] {
        let knowledge = KnowledgeScan::Local(None);
        let roots = Roots::open(&config, &knowledge, include_captures);
        let mut scan = Scan::new(
            &config,
            &roots,
            Some("unmatched".into()),
            knowledge,
            include_captures,
            include_captures,
        );
        let batch = scan.page_until("active-walk-budget", &roots, || false);
        assert_eq!(batch.checked, BATCH_STEPS as u32);
        assert!(batch.items.is_empty());
        assert!(!batch.complete);
    }
}

#[test]
fn browse_preserves_its_mode_and_caps_results_across_batches() {
    let home = tempfile::tempdir().unwrap();
    let mut config = selected(home.path(), None);
    for n in 0..=RESULT_LIMIT {
        fs::write(home.path().join(format!("fixture-{n}.md")), "# Fixture").unwrap();
    }
    let request = |scan_id: Option<String>| SearchDocumentWorkspaceRequest {
        protocol_version: PROTOCOL_VERSION,
        request_id: "browse-fixture".into(),
        query: String::new(),
        scan_id,
        summaries_only: None,
        browse: Some(true),
        include_captures: None,
    };
    let mut workspace = Workspace::default();
    let Response::DocumentWorkspaceBatch(first) = workspace.search(&mut config, request(None))
    else {
        panic!("expected initial Browse batch");
    };
    assert!(!first.complete);
    let continuation = request(Some(first.scan_id.clone()));
    assert!(matches!(
        workspace.search(&mut config, SearchDocumentWorkspaceRequest {
            query: "fixture".into(),
            browse: Some(false),
            ..continuation.clone()
        }),
        Response::Error(error) if error.code == ErrorCode::Conflict
    ));

    let mut loaded = first.items.len();
    for _ in 0..RESULT_LIMIT {
        let Response::DocumentWorkspaceBatch(batch) =
            workspace.search(&mut config, continuation.clone())
        else {
            panic!("expected Browse continuation");
        };
        assert!(batch.items.len() <= BATCH_RESULTS);
        loaded += batch.items.len();
        if batch.complete {
            assert!(batch.limited);
            assert_eq!(loaded, RESULT_LIMIT);
            return;
        }
    }
    panic!("Browse did not reach its result cap");
}

const VIEW_A: &str = "00000000-0000-4000-8000-000000000001";
const VIEW_B: &str = "00000000-0000-4000-8000-000000000002";

#[test]
fn checked_phrase_fences_local_mode_changes_but_legacy_and_summaries_remain_readable() {
    let fixture = tempfile::tempdir().unwrap();
    let mut config = selected(fixture.path(), None);
    fs::write(fixture.path().join("decision.md"), "# Local fixture").unwrap();
    write_summary(fixture.path(), "# Summary fixture");
    let mut workspace = Workspace::default();
    let mut phrase = SearchDocumentWorkspaceRequest {
        protocol_version: PROTOCOL_VERSION,
        request_id: "phrase-fixture".into(),
        query: "fixture".into(),
        scan_id: None,
        summaries_only: None,
        browse: Some(false),
        include_captures: None,
    };
    let Response::DocumentWorkspaceBatch(initial) = workspace.search(&mut config, phrase.clone())
    else {
        panic!("expected a local phrase scan");
    };
    let knowledge = initial
        .items
        .iter()
        .find(|hit| hit.kind == Kind::Knowledge)
        .unwrap();
    let summary = initial
        .items
        .iter()
        .find(|hit| hit.kind == Kind::Summary)
        .unwrap();
    let mut writer = ConfigStore::load_from(fixture.path().join("config.toml"));
    assert!(writer.refresh().is_ok());
    let response = workspace.read_with(
        &mut config,
        ReadWorkspaceDocumentRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "phrase-preview-fixture".into(),
            scan_id: initial.scan_id.clone(),
            id: knowledge.id,
            shortlist_profile_key: None,
            view_id: None,
        },
        || {
            publish_provider(&writer, Some("http://127.0.0.1:1/search"));
        },
    );
    assert!(matches!(response, Response::Error(error) if error.code == ErrorCode::Conflict));
    assert!(
        matches!(read(&mut workspace, &mut config, &initial.scan_id, summary.id),
        Response::WorkspaceDocument(document) if document.body.contains("Summary fixture"))
    );
    phrase.scan_id = Some(initial.scan_id);
    assert!(matches!(workspace.search(&mut config, phrase.clone()),
        Response::Error(error) if error.code == ErrorCode::Conflict));
    phrase.scan_id = None;
    assert!(matches!(workspace.search(&mut config, phrase.clone()),
        Response::Error(error) if error.code == ErrorCode::Conflict));
    phrase.summaries_only = Some(true);
    assert!(matches!(workspace.search(&mut config, phrase.clone()),
        Response::DocumentWorkspaceBatch(result) if result.items.len() == 1 && result.items[0].kind == Kind::Summary));
    phrase.summaries_only = None;
    phrase.browse = None;
    assert!(matches!(workspace.search(&mut config, phrase),
        Response::DocumentWorkspaceBatch(result) if result.items.iter().any(|hit| hit.kind == Kind::Knowledge && hit.document_key.is_none())));
}

#[cfg(unix)]
#[test]
fn checked_scan_and_preview_recheck_named_roots_at_the_disclosure_lock() {
    for replacing_summary in [false, true] {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path().join("home");
        let kb = fixture.path().join("kb");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&kb).unwrap();
        let mut config = selected_at(fixture.path().join("config.toml"), &home, Some(&kb));
        fs::write(kb.join("decision.md"), "# Local fixture").unwrap();
        write_summary(&home, "# Summary fixture");
        let mut workspace = Workspace::default();
        let request = SearchDocumentWorkspaceRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "root-fence-fixture".into(),
            query: "fixture".into(),
            scan_id: None,
            summaries_only: None,
            browse: Some(false),
            include_captures: None,
        };
        let response = if replacing_summary {
            let Response::DocumentWorkspaceBatch(batch) =
                workspace.search(&mut config, request.clone())
            else {
                panic!("expected a checked scan");
            };
            let summary = batch
                .items
                .iter()
                .find(|hit| hit.kind == Kind::Summary)
                .unwrap();
            let lock = config.lock_for_read().unwrap();
            workspace.read_with(
                &mut config,
                ReadWorkspaceDocumentRequest {
                    protocol_version: PROTOCOL_VERSION,
                    request_id: "summary-root-fence-fixture".into(),
                    scan_id: batch.scan_id,
                    id: summary.id,
                    shortlist_profile_key: None,
                    view_id: None,
                },
                || {
                    let previous = fixture.path().join("previous-home");
                    fs::rename(&home, &previous).unwrap();
                    fs::create_dir(&home).unwrap();
                    // The child itself is unchanged, but the parent lost its grant.
                    fs::rename(previous.join(SUMMARIES_DIR), home.join(SUMMARIES_DIR)).unwrap();
                    drop(lock);
                },
            )
        } else {
            let lock = config.lock_for_read().unwrap();
            workspace.search_with(&mut config, request, || {
                fs::rename(&kb, fixture.path().join("previous-kb")).unwrap();
                fs::create_dir(&kb).unwrap();
                drop(lock);
            })
        };
        assert!(matches!(response, Response::Error(error) if error.code == ErrorCode::Conflict));
    }
}

fn view_preview(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    profile: &str,
    view: &str,
) -> (WorkspaceDocument, String) {
    let response = native(
        workspace,
        config,
        serde_json::json!({
            "type": "search_document_workspace",
            "query": "fixture",
            "browse": false,
            "scan_id": null,
        }),
    );
    let Response::DocumentWorkspaceBatch(batch) = response else {
        panic!("{response:?}");
    };
    let hit = batch
        .items
        .iter()
        .find(|hit| hit.path == "decision.md")
        .unwrap();
    let response = native(
        workspace,
        config,
        serde_json::json!({
            "type": "read_workspace_document",
            "scan_id": batch.scan_id,
            "id": hit.id,
            "shortlist_profile_key": profile,
            "view_id": view,
        }),
    );
    let Response::WorkspaceDocument(doc) = response else {
        panic!("{response:?}");
    };
    (doc, hit.document_key.clone().unwrap())
}

#[test]
fn invalid_view_pin_generation_does_not_block_preview_or_global_keep() {
    let folder = tempfile::tempdir().unwrap();
    let mut config = selected(folder.path(), None);
    fs::write(folder.path().join("decision.md"), "# Fixture decision").unwrap();
    let mut workspace = Workspace::default();
    let (initial, _) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    assert!(initial.pin_token.is_some());
    fs::write(
        folder.path().join("workspace-view-pins.json"),
        r#"{"kind":"workspace_view_pins","format":1,"generation":"invalid","profiles":[]}"#,
    )
    .unwrap();
    let (doc, _) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    assert_eq!(doc.body, "# Fixture decision");
    assert!(doc.pin_token.is_none());
    assert!(matches!(
        keep(
            &mut workspace,
            &mut config,
            PROFILE_A,
            &doc.keep_token.unwrap()
        ),
        Response::WorkspaceDocumentKept(_)
    ));
}

fn pin(
    workspace: &mut Workspace,
    config: &mut ConfigStore,
    profile: &str,
    view: &str,
    token: &str,
) -> Response {
    native(
        workspace,
        config,
        serde_json::json!({
            "type": "keep_workspace_document", "profile_key": profile,
            "view_id": view, "keep_token": token,
        }),
    )
}

fn view_pins(
    config: &mut ConfigStore,
    profile: &str,
    view: &str,
) -> Vec<brauser_protocol::WorkspaceShortlistEntry> {
    let response = native(
        &mut Workspace::default(),
        config,
        serde_json::json!({
            "type": "list_workspace_shortlist", "profile_key": profile, "view_id": view,
        }),
    );
    let Response::WorkspaceShortlist(list) = response else {
        panic!("{response:?}");
    };
    list.items
}

fn reopen_pin(
    config: &mut ConfigStore,
    profile: &str,
    view: &str,
    id: &str,
) -> brauser_protocol::WorkspaceShortlistDocument {
    let response = native(
        &mut Workspace::default(),
        config,
        serde_json::json!({
            "type": "open_workspace_shortlist_item", "profile_key": profile,
            "view_id": view, "id": id,
        }),
    );
    let Response::WorkspaceShortlistDocument(doc) = response else {
        panic!("{response:?}");
    };
    doc
}

#[test]
fn view_pins_survive_restart_and_isolate_proofs_profiles_and_shortlist() {
    use brauser_protocol::WorkspaceShortlistState::{Ready, Unavailable};

    let home = tempfile::tempdir().unwrap();
    let root = home.path();
    let mut config = selected(root, None);
    fs::write(root.join("decision.md"), "# Fixture decision").unwrap();
    let mut workspace = Workspace::default();
    let (doc, key) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    let keep_token = doc.keep_token.unwrap();
    let pin_token = doc.pin_token.unwrap();
    assert_ne!(keep_token, pin_token);
    assert!(matches!(
        keep(&mut workspace, &mut config, PROFILE_A, &pin_token),
        Response::Error(error) if error.code == ErrorCode::Conflict
    ));
    for (profile, view, token) in [
        (PROFILE_A, VIEW_A, &keep_token),
        (PROFILE_A, VIEW_B, &pin_token),
        (PROFILE_B, VIEW_A, &pin_token),
    ] {
        assert!(matches!(
            pin(&mut workspace, &mut config, profile, view, token),
            Response::Error(error) if error.code == ErrorCode::Conflict
        ));
    }
    assert!(matches!(
        pin(&mut Workspace::default(), &mut config, PROFILE_A, VIEW_A, &pin_token),
        Response::Error(error) if error.code == ErrorCode::Conflict
    ));

    let kept_id = kept(keep(&mut workspace, &mut config, PROFILE_A, &keep_token));
    let legacy = fs::read(root.join("workspace-shortlist.json")).unwrap();
    let id = kept(pin(
        &mut workspace,
        &mut config,
        PROFILE_A,
        VIEW_A,
        &pin_token,
    ));
    assert_eq!(
        kept(pin(
            &mut workspace,
            &mut config,
            PROFILE_A,
            VIEW_A,
            &pin_token
        )),
        id
    );
    let (second, _) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    assert_eq!(
        kept(pin(
            &mut workspace,
            &mut config,
            PROFILE_A,
            VIEW_A,
            &second.pin_token.unwrap()
        )),
        id
    );
    let (other, _) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_B);
    let other_id = kept(pin(
        &mut workspace,
        &mut config,
        PROFILE_A,
        VIEW_B,
        &other.pin_token.unwrap(),
    ));
    assert_ne!(id, other_id);
    drop(workspace);

    let mut restarted = ConfigStore::load_from(root.join("config.toml"));
    let rows = view_pins(&mut restarted, PROFILE_A, VIEW_A);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, id);
    assert_eq!(rows[0].document_key.as_deref(), Some(key.as_str()));
    assert_eq!(rows[0].location.as_deref(), Some("decision.md"));
    assert!(view_pins(&mut restarted, PROFILE_B, VIEW_A).is_empty());
    assert_redacted(
        reopen_pin(&mut restarted, PROFILE_A, VIEW_B, &id),
        Unavailable,
    );
    assert_eq!(
        reopen_pin(&mut restarted, PROFILE_A, VIEW_A, &id)
            .entry
            .state,
        Ready
    );
    let global = list(&mut restarted, PROFILE_A);
    assert_eq!(global[0].id, kept_id);
    assert_eq!(global[0].document_key, None);
    assert_eq!(global[0].location, None);

    let clear = brauser_protocol::ClearWorkspaceViewPinsRequest {
        protocol_version: PROTOCOL_VERSION,
        request_id: "clear-fixture".into(),
        profile_key: PROFILE_A.into(),
        view_id: VIEW_A.into(),
    };
    assert!(matches!(
        Workspace::clear_view_pins(&restarted, clear),
        Response::WorkspaceViewPinsCleared(cleared) if cleared.view_id == VIEW_A
    ));
    assert!(view_pins(&mut restarted, PROFILE_A, VIEW_A).is_empty());
    assert_eq!(view_pins(&mut restarted, PROFILE_A, VIEW_B)[0].id, other_id);
    assert_eq!(
        fs::read(root.join("workspace-shortlist.json")).unwrap(),
        legacy
    );
    assert_eq!(
        fs::read_to_string(root.join("decision.md")).unwrap(),
        "# Fixture decision"
    );
}

fn checked_pin_revision(config: &ConfigStore, name: &str) -> shortlist::PinRevision {
    let (root, _) = Roots::open_knowledge(config).unwrap();
    let path = PathBuf::from(name);
    let read = read_checked(&root, &path).unwrap();
    let location = Location {
        kind: Kind::Knowledge,
        path,
        digest: digest(&read.bytes),
        instance: read.evidence.instance,
    };
    shortlist::pin_revision_for_edit(config, &location, &read).unwrap()
}

#[test]
fn verified_workspace_edit_advances_only_exact_pins_in_the_active_profile() {
    use brauser_protocol::WorkspaceShortlistState::{Changed, Ready};

    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let mut config = selected(root, None);
    let note = root.join("decision.md");
    fs::write(&note, "# Initial fixture").unwrap();
    let mut workspace = Workspace::default();
    let pin_in = |workspace: &mut Workspace, config: &mut ConfigStore, profile, view| {
        let (doc, _) = view_preview(workspace, config, profile, view);
        kept(pin(
            workspace,
            config,
            profile,
            view,
            &doc.pin_token.unwrap(),
        ))
    };
    let first = pin_in(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    let (doc, _) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    let short_id = kept(keep(
        &mut workspace,
        &mut config,
        PROFILE_A,
        &doc.keep_token.unwrap(),
    ));
    let legacy = fs::read(root.join("workspace-shortlist.json")).unwrap();
    let second = pin_in(&mut workspace, &mut config, PROFILE_A, VIEW_B);
    let other = pin_in(&mut workspace, &mut config, PROFILE_B, VIEW_A);

    // Prior evidence can be captured during editor publication without locking again.
    let lock = config.lock_for_read().unwrap();
    let prior = checked_pin_revision(&config, "decision.md");
    drop(lock);
    fs::rename(&note, root.join("displaced.md")).unwrap();
    fs::write(&note, "# Confirmed fixture").unwrap();
    let outdated = checked_pin_revision(&config, "decision.md");
    fs::write(&note, "# Revised fixture").unwrap();
    assert!(!shortlist::advance_pins_after_edit(
        &mut config,
        PROFILE_A,
        &prior,
        &outdated
    ));
    assert_redacted(reopen_pin(&mut config, PROFILE_A, VIEW_A, &first), Changed);

    let wrong_slot = checked_pin_revision(&config, "displaced.md");
    assert!(!shortlist::advance_pins_after_edit(
        &mut config,
        PROFILE_A,
        &prior,
        &wrong_slot
    ));
    let next = checked_pin_revision(&config, "decision.md");
    assert!(shortlist::advance_pins_after_edit(
        &mut config,
        PROFILE_A,
        &prior,
        &next
    ));
    assert!(shortlist::advance_pins_after_edit(
        &mut config,
        PROFILE_A,
        &prior,
        &next
    ));
    let (_, key) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    for (view, id) in [(VIEW_A, first), (VIEW_B, second)] {
        let doc = reopen_pin(&mut config, PROFILE_A, view, &id);
        assert_eq!(doc.entry.state, Ready);
        assert_eq!(doc.entry.document_key.as_deref(), Some(key.as_str()));
        assert_eq!(doc.body.as_deref(), Some("# Revised fixture"));
    }
    assert_redacted(reopen_pin(&mut config, PROFILE_B, VIEW_A, &other), Changed);
    assert_redacted(reopen(&mut config, PROFILE_A, &short_id), Changed);
    assert_eq!(
        fs::read(root.join("workspace-shortlist.json")).unwrap(),
        legacy
    );
}

#[test]
fn view_pin_replacement_and_revoked_knowledge_root_withhold_details() {
    use brauser_protocol::WorkspaceShortlistState::{Changed, Unavailable};

    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let kb = root.join("kb");
    let other = root.join("other");
    fs::create_dir(&kb).unwrap();
    fs::create_dir(&other).unwrap();
    let file = kb.join("decision.md");
    let markdown = "# Replacement fixture";
    fs::write(&file, markdown).unwrap();
    let mut config = selected_at(root.join("config.toml"), root, Some(&kb));
    let mut workspace = Workspace::default();
    let (doc, key) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    let id = kept(pin(
        &mut workspace,
        &mut config,
        PROFILE_A,
        VIEW_A,
        &doc.pin_token.unwrap(),
    ));
    let (pending, _) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    fs::rename(&file, kb.join("original.md")).unwrap();
    fs::write(&file, markdown).unwrap();

    assert!(matches!(
        pin(&mut workspace, &mut config, PROFILE_A, VIEW_A, &pending.pin_token.unwrap()),
        Response::Error(error) if error.code == ErrorCode::Conflict
    ));
    assert_redacted(reopen_pin(&mut config, PROFILE_A, VIEW_A, &id), Changed);
    let (fresh, new_key) = view_preview(&mut workspace, &mut config, PROFILE_A, VIEW_A);
    assert_ne!(key, new_key);
    let replacement = kept(pin(
        &mut workspace,
        &mut config,
        PROFILE_A,
        VIEW_A,
        &fresh.pin_token.unwrap(),
    ));
    assert_ne!(id, replacement);
    assert_redacted(reopen_pin(&mut config, PROFILE_A, VIEW_A, &id), Unavailable);

    let mut next = config.snapshot().clone();
    next.storage.as_mut().unwrap().knowledge_base_dir = Some(other.to_str().unwrap().into());
    let grant = selected_root_identity(&other).unwrap();
    let revision = config.revision().to_owned();
    assert!(
        config
            .update_with_grants(next, &revision, None, Some(&grant), None)
            .unwrap()
            .is_some()
    );
    assert_redacted(
        reopen_pin(&mut config, PROFILE_A, VIEW_A, &replacement),
        Unavailable,
    );
    let rows = view_pins(&mut config, PROFILE_A, VIEW_A);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].state, Unavailable);
    assert!(rows[0].title.is_none() && rows[0].kind.is_none());
    assert!(rows[0].document_key.is_none() && rows[0].location.is_none());
    assert!(matches!(
        native(
            &mut workspace,
            &mut config,
            serde_json::json!({
                "type": "remove_workspace_shortlist_item",
                "profile_key": PROFILE_A, "view_id": VIEW_A, "id": replacement,
            }),
        ),
        Response::WorkspaceShortlistRemoved(_)
    ));
    assert!(view_pins(&mut config, PROFILE_A, VIEW_A).is_empty());
    assert_eq!(fs::read_to_string(file).unwrap(), markdown);
}
