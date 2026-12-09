use super::*;
use serde_json::json;

const URL: &str = "http://127.0.0.1:3000/search";

fn post_spec() -> Value {
    json!({
        "openapi": "3.1.0",
        "paths": { "/search": { "post": {
            "operationId": "search_catalog",
            "requestBody": { "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Query" } } } },
            "responses": { "200": { "content": { "application/json": { "schema": {} } } } }
        } } },
        "components": { "schemas": { "Query": {
            "type": "object", "required": ["term"], "properties": { "term": { "type": "string" } }
        } } }
    })
}

fn matches(title: &str) -> Value {
    json!({ "matches": [
        { "label": title, "excerpt": "Found the passage.", "url": "https://docs.example.test/item" },
        { "label": "Local file", "excerpt": "Second passage.", "path": "/tmp/example.md", "url": "file:///tmp/example.md" }
    ], "related_notes": [{"label": "Extra"}] })
}

#[test]
fn setup_saves_a_verifiable_binding_and_a_fresh_host_replays_it() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("config.toml");
    let setup = ConfigStore::load_from(path.clone());
    assert!(Settings::load(&setup).unwrap().url().is_none());
    let mut calls = 0;
    let (saved, title) = Settings::update_with(
        &setup,
        "missing",
        Some(URL),
        Some("test phrase"),
        true,
        |url, method, body| {
            calls += 1;
            if method == Method::Get {
                assert_eq!(calls, 1);
                assert_eq!(url.as_str(), "http://127.0.0.1:3000/openapi.json");
                assert_eq!(body, None);
                Ok(post_spec())
            } else {
                assert_eq!(calls, 2);
                assert_eq!(url.as_str(), URL);
                assert_eq!(body, Some(json!({ "term": "test phrase" })));
                Ok(matches("Reference"))
            }
        },
    )
    .unwrap();
    assert_eq!(calls, 2);
    assert_eq!(saved.url().as_deref(), Some(URL));
    assert_eq!(title.as_deref(), Some("Reference"));
    drop(setup);

    let replay = ConfigStore::load_from(path);
    let mut calls = 0;
    let (hits, limited) = Settings::search_with(
        &replay,
        &saved.revision(),
        " New & phrase ",
        |url, method, body| {
            calls += 1;
            assert_eq!(url.as_str(), URL);
            assert_eq!(method, Method::Post);
            assert_eq!(body, Some(json!({ "term": "New & phrase" })));
            Ok(matches("Replay reference"))
        },
    )
    .unwrap();
    assert_eq!(calls, 1);
    assert!(!limited);
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].item.title, "Replay reference");
    assert_eq!(hits[0].item.snippet, "Found the passage.");
    assert_eq!(
        hits[0].item.url.as_deref(),
        Some("https://docs.example.test/item")
    );
    assert_eq!(hits[1].item.url, None);
    assert_eq!(hits[1].path.as_deref(), Some("/tmp/example.md"));

    let (local, _) =
        Settings::update_with(&replay, &saved.revision(), None, None, false, |_, _, _| {
            panic!("local switch used HTTP")
        })
        .unwrap();
    assert!(local.url().is_none());
    assert_eq!(
        Settings::search_with(&replay, &saved.revision(), "query", |_, _, _| panic!(
            "stale connection used HTTP"
        )),
        Err(CHANGED)
    );
}

#[test]
fn get_discovers_the_query_name_and_encodes_the_original_phrase() {
    let spec = json!({"openapi": "3.0.3", "paths": {"/search": {"get": {"parameters": [
        {"name": "q", "in": "query", "schema": {"type": "string"}}
    ] } } } });
    let request =
        Binding::discover(&spec, endpoint("https://docs.example.test/search").unwrap()).unwrap();
    request
        .search("New + Résumé", &mut |url, method, body| {
            assert_eq!(method, Method::Get);
            assert_eq!(
                url.query_pairs().collect::<Vec<_>>(),
                [("q".into(), "New + Résumé".into())]
            );
            assert!(body.is_none());
            Ok(json!([]))
        })
        .unwrap();
}

#[test]
fn a_title_only_test_can_later_show_optional_excerpts_and_links() {
    let learned = Mapping::discover(&json!({"matches": [{"label": "First"}]})).unwrap();
    let (hits, _) = learned.hits(&matches("Follow-up"), false).unwrap();
    assert_eq!(hits[0].item.snippet, "Found the passage.");
    assert_eq!(
        hits[0].item.url.as_deref(),
        Some("https://docs.example.test/item")
    );
    assert_eq!(hits[1].item.url, None);
    assert_eq!(hits[1].path, None);
    let preferred =
        Mapping::discover(&json!({"matches": [{"label": "First", "snippet": "Preview"}]})).unwrap();
    let (hits, _) = preferred
        .hits(
            &json!({"matches": [{"label": "Later", "snippet": "  ", "excerpt": "Use this"}]}),
            false,
        )
        .unwrap();
    assert_eq!(hits[0].item.snippet, "Use this");
}

#[test]
fn remote_provider_paths_do_not_reach_the_reader() {
    let folder = tempfile::tempdir().unwrap();
    let config = ConfigStore::load_from(folder.path().join("config.toml"));
    let remote = "https://docs.example.test/search";
    let (saved, _) = Settings::update_with(
        &config,
        "missing",
        Some(remote),
        None,
        true,
        |_, method, _| {
            Ok(if method == Method::Get {
                post_spec()
            } else {
                matches("Example")
            })
        },
    )
    .unwrap();
    let (hits, _) = Settings::search_with(&config, &saved.revision(), "query", |_, _, _| {
        Ok(matches("Example"))
    })
    .unwrap();
    assert_eq!(hits.len(), 2);
    assert!(hits.iter().all(|hit| hit.path.is_none()));
}

#[test]
fn discovery_resolves_relative_server_base_paths_and_level_overrides() {
    let mut spec = post_spec();
    spec["servers"] = json!([{"url": "/api/v1"}]);
    assert_eq!(
        Binding::discover(&spec, endpoint(URL).unwrap()),
        Err(UNSUPPORTED)
    );
    let scoped = endpoint("http://127.0.0.1:3000/api/v1/search").unwrap();
    assert_eq!(
        Binding::discover(&spec, scoped.clone()).unwrap().url,
        scoped.as_str()
    );
    spec["servers"] = json!([{"url": "/api/v1/"}]);
    assert_eq!(Binding::discover(&spec, scoped.clone()), Err(UNSUPPORTED));
    let exact = endpoint("http://127.0.0.1:3000/api/v1//search").unwrap();
    assert_eq!(
        Binding::discover(&spec, exact.clone()).unwrap().url,
        exact.as_str()
    );
    spec["paths"]["/search"]["servers"] = json!([{"url": "/alternate"}]);
    assert_eq!(Binding::discover(&spec, exact), Err(UNSUPPORTED));
    spec["paths"]["/search"]["post"]["servers"] = json!([{"url": "https://another.example.test"}]);
    assert_eq!(
        Binding::discover(&spec, endpoint(URL).unwrap()),
        Err(UNSUPPORTED)
    );
}

#[test]
fn get_chooses_the_search_parameter_independently_of_requiredness() {
    let mut spec = json!({"openapi": "3.0.3", "paths": {"/search": {"get": {"parameters": [
        {"name": "q", "in": "query", "schema": {"type": "string"}},
        {"name": "language", "in": "query", "required": true, "schema": {"type": "string"}}
    ] } } } });
    let target = endpoint(URL).unwrap();
    assert_eq!(Binding::discover(&spec, target.clone()), Err(UNSUPPORTED));
    spec["paths"]["/search"]["get"]["parameters"][1]["required"] = json!(false);
    assert_eq!(
        Binding::discover(&spec, target.clone())
            .unwrap()
            .query_field,
        "q"
    );
    spec["paths"]["/search"]["get"]["parameters"][1]["name"] = json!("keywords");
    spec["paths"]["/search"]["get"]["parameters"][1]["schema"]["type"] = json!("array");
    assert_eq!(
        Binding::discover(&spec, target.clone())
            .unwrap()
            .query_field,
        "q"
    );
    spec["paths"]["/search"]["get"]["parameters"][1]["schema"]["type"] = json!("string");
    assert_eq!(Binding::discover(&spec, target), Err(UNSUPPORTED));
}

#[test]
fn documented_search_accepts_a_unique_custom_string_with_numeric_options() {
    let get = json!({"openapi": "3.0.3", "paths": {"/search": {"get": {"summary": "Search documents", "parameters": [
        {"name": "needle", "in": "query", "required": true, "schema": {"type": "string"}},
        {"name": "limit", "in": "query", "schema": {"type": "integer"}}
    ] } } } });
    let target = endpoint(URL).unwrap();
    assert_eq!(
        Binding::discover(&get, target.clone()).unwrap().query_field,
        "needle"
    );
    let mut post = post_spec();
    post["components"]["schemas"]["Query"]["required"] = json!(["needle"]);
    post["components"]["schemas"]["Query"]["properties"] = json!({
        "needle": {"type":"string"}, "limit": {"type":"integer"}
    });
    assert_eq!(
        Binding::discover(&post, target).unwrap().query_field,
        "needle"
    );
}

#[test]
fn invalid_or_concurrent_setup_keeps_the_latest_saved_choice() {
    let folder = tempfile::tempdir().unwrap();
    let config = ConfigStore::load_from(folder.path().join("config.toml"));
    let invalid =
        Settings::update_with(&config, "missing", Some(URL), None, true, |_, method, _| {
            Ok(if method == Method::Get {
                post_spec()
            } else {
                json!({ "matches": [] })
            })
        });
    assert_eq!(invalid.unwrap_err(), NO_TEST_MATCH);
    assert_eq!(Settings::load(&config).unwrap().revision(), "missing");
    let mut winner_revision = String::new();
    let concurrent =
        Settings::update_with(&config, "missing", Some(URL), None, true, |_, method, _| {
            if method == Method::Get {
                return Ok(post_spec());
            }
            let (winner, _) = Settings::update_with(
                &config,
                "missing",
                None,
                None,
                false,
                |_, _, _| unreachable!(),
            )
            .unwrap();
            winner_revision = winner.revision();
            Ok(matches("Test match"))
        });
    assert_eq!(concurrent.unwrap_err(), CHANGED);
    assert_eq!(Settings::load(&config).unwrap().revision(), winner_revision);
    assert!(Settings::load(&config).unwrap().url().is_none());
}

#[test]
fn checked_settings_handle_allows_atomic_replacement_and_rejects_the_changed_name() {
    let folder = tempfile::tempdir().unwrap();
    let config = ConfigStore::load_from(folder.path().join("config.toml"));
    let (original, _) = Settings::update_with(
        &config,
        "missing",
        None,
        None,
        false,
        |_, _, _| unreachable!(),
    )
    .unwrap();
    let directory = Dir::open_ambient_dir(folder.path(), ambient_authority()).unwrap();
    let Inspection::Present(reader) =
        Occupant::inspect_replaceable_settings(&directory, SETTINGS_FILE.into()).unwrap()
    else {
        panic!("the settings file should be readable");
    };
    let (bytes, _held, _) = reader.read_opened().unwrap();
    assert_eq!(
        serde_json::from_slice::<Settings>(&bytes)
            .unwrap()
            .revision(),
        original.revision(),
    );

    let (replacement, _) = Settings::update_with(
        &config,
        &original.revision(),
        None,
        None,
        false,
        |_, _, _| unreachable!(),
    )
    .unwrap();
    assert!(reader.read().is_err(), "the checked name has been replaced");
    assert_eq!(
        Settings::load(&config).unwrap().revision(),
        replacement.revision()
    );
}

#[test]
fn url_and_api_description_are_validated_before_sending_the_phrase() {
    for url in [
        "http://docs.example.test/search",
        "file:///tmp/search",
        "https://abc:secret@docs.example.test/search",
        "https://docs.example.test/search?key=value",
        "http://169.254.169.254/search",
    ] {
        assert_eq!(endpoint(url), Err(BAD_URL));
    }
    let url = endpoint(URL).unwrap();
    let folder = tempfile::tempdir().unwrap();
    let config = ConfigStore::load_from(folder.path().join("config.toml"));
    let refused = Settings::update_with(
        &config,
        "missing",
        Some(URL),
        None,
        false,
        |_, method, _| {
            assert_eq!(
                method,
                Method::Get,
                "discovery must not send an unapproved POST"
            );
            Ok(post_spec())
        },
    );
    assert_eq!(refused.unwrap_err(), POST_APPROVAL);
    assert_eq!(Settings::load(&config).unwrap().revision(), "missing");
    let mut unrelated = post_spec();
    unrelated["paths"]["/search"]["post"]["operationId"] = json!("reindex_search");
    assert_eq!(Binding::discover(&unrelated, url.clone()), Err(UNSUPPORTED));
    assert_eq!(
        Binding::discover(
            &post_spec(),
            endpoint("http://127.0.0.1:3000/another").unwrap()
        ),
        Err(UNSUPPORTED)
    );
    let mut spec = post_spec();
    spec["security"] = json!([{"bearer": []}]);
    assert_eq!(Binding::discover(&spec, url.clone()), Err(AUTH_REQUIRED));
    spec["security"] = json!([]);
    spec["paths"]["/search"]["post"]["requestBody"]["content"]["application/json"]["schema"]["$ref"] =
        json!("https://docs.example.test/schema");
    assert_eq!(Binding::discover(&spec, url), Err(UNSUPPORTED));
}
