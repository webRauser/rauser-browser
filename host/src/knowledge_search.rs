//! A verified, host-owned search mapping. The provider supplies data; it never
//! supplies executable code, a second destination, or local file authority.

mod http;

use std::io;
use std::path::Path;

use brauser_protocol::{ErrorCode, KnowledgeSearchHit};
use cap_std::{ambient_authority, fs::Dir};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};
use uuid::Uuid;

use crate::config::{ConfigStore, publish_config};
use crate::presentation::plain_line;
use crate::vault::stash_search::{Inspection, Occupant};

const SETTINGS_FILE: &str = "knowledge-search.json";
const SETTINGS_BYTES: u64 = 8192;
const VERSION: u32 = 1;
const RESULT_LIMIT: usize = 50;
const DEFAULT_TEST_QUERY: &str = "documentation";
const SNIPPET_FIELDS: [&str; 4] = ["snippet", "excerpt", "summary", "description"];
const URL_FIELDS: [&str; 3] = ["source_url", "url", "link"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Failure(pub ErrorCode, pub &'static str);

type Result<T> = std::result::Result<T, Failure>;

const STORE_ERROR: Failure = Failure(
    ErrorCode::InvalidConfig,
    "Could not save the knowledge-base search settings.",
);
const UNREADABLE_SETTINGS: Failure = Failure(
    ErrorCode::InvalidConfig,
    "Rename knowledge-search.json in the Brauser settings folder, then reload Settings to restore local search.",
);
const CHANGED: Failure = Failure(
    ErrorCode::Conflict,
    "The search connection changed. Reload and try again.",
);
const BAD_URL: Failure = Failure(
    ErrorCode::InvalidRequest,
    "Enter a full HTTPS search API URL, or HTTP at a literal loopback address. Enter the address without credentials, a query, or a fragment.",
);
const UNSUPPORTED: Failure = Failure(
    ErrorCode::InvalidRequest,
    "The API description does not identify a supported GET or JSON POST search at this URL.",
);
const BAD_RESPONSE: Failure = Failure(
    ErrorCode::ServiceUnavailable,
    "The search API returned an unexpected result format. Test the connection again in Settings.",
);
const NO_TEST_MATCH: Failure = Failure(
    ErrorCode::InvalidRequest,
    "The test returned no recognizable matches. Try a phrase you know is in the knowledge base.",
);
const AUTH_REQUIRED: Failure = Failure(
    ErrorCode::Unauthorized,
    "This search API requires credentials. This connection supports credential-free search.",
);
const POST_APPROVAL: Failure = Failure(
    ErrorCode::Unauthorized,
    "This endpoint documents a POST search. Select Allow POST search and test again if this operation is read-only.",
);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Method {
    Get,
    Post,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    url: String,
    method: Method,
    query_field: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Mapping {
    results: Option<String>,
    title: String,
    snippet: Option<String>,
    url: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Connection {
    request: Binding,
    result: Mapping,
}

#[derive(Debug, PartialEq)]
pub(super) struct SearchHit {
    pub item: KnowledgeSearchHit,
    pub path: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    format: u32,
    generation: Option<String>,
    connection: Option<Connection>,
}

impl Settings {
    pub(super) fn load(config: &ConfigStore) -> Result<Self> {
        let directory = config.dir().map_err(|_| STORE_ERROR)?;
        let empty = || Self {
            format: VERSION,
            generation: None,
            connection: None,
        };
        let directory = match Dir::open_ambient_dir(directory, ambient_authority()) {
            Ok(directory) => directory,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(empty()),
            Err(_) => return Err(UNREADABLE_SETTINGS),
        };
        let bytes = match Occupant::inspect_replaceable_settings(&directory, SETTINGS_FILE.into())
            .map_err(|_| UNREADABLE_SETTINGS)?
        {
            Inspection::Absent => return Ok(empty()),
            Inspection::Present(file) if file.reservation() <= SETTINGS_BYTES + 1 => {
                file.read().map_err(|_| UNREADABLE_SETTINGS)?
            }
            _ => return Err(UNREADABLE_SETTINGS),
        };
        let saved: Self = serde_json::from_slice(&bytes).map_err(|_| UNREADABLE_SETTINGS)?;
        if saved.format != VERSION
            || saved
                .generation
                .as_deref()
                .is_none_or(|value| Uuid::parse_str(value).is_err())
            || saved
                .connection
                .as_ref()
                .is_some_and(|connection| !connection.valid())
        {
            return Err(UNREADABLE_SETTINGS);
        }
        Ok(saved)
    }

    /// Local reads only need to know whether local search is allowed and
    /// which settings publication granted it. This never contacts a provider.
    pub(crate) fn local_revision(config: &ConfigStore) -> Option<String> {
        let settings = Self::load(config).ok()?;
        settings.connection.is_none().then(|| settings.revision())
    }

    pub(super) fn revision(&self) -> String {
        self.generation.clone().unwrap_or_else(|| "missing".into())
    }

    pub(super) fn url(&self) -> Option<String> {
        self.connection
            .as_ref()
            .map(|saved| saved.request.url.clone())
    }

    fn check_revision(&self, expected: &str) -> Result<()> {
        if self.revision() == expected {
            Ok(())
        } else {
            Err(CHANGED)
        }
    }

    pub(super) fn update(
        config: &ConfigStore,
        expected: &str,
        url: Option<&str>,
        sample: Option<&str>,
        allow_post: bool,
    ) -> Result<(Self, Option<String>)> {
        Self::update_with(config, expected, url, sample, allow_post, http::json)
    }

    fn update_with(
        config: &ConfigStore,
        expected: &str,
        url: Option<&str>,
        sample: Option<&str>,
        allow_post: bool,
        mut fetch: impl FnMut(&Url, Method, Option<Value>) -> Result<Value>,
    ) -> Result<(Self, Option<String>)> {
        Self::load(config)?.check_revision(expected)?;
        let (connection, title) = match url {
            Some(url) => {
                let endpoint = endpoint(url)?;
                let sample = query_text(sample.unwrap_or(DEFAULT_TEST_QUERY))?;
                let mut description = endpoint.clone();
                description.set_path("/openapi.json");
                let spec = fetch(&description, Method::Get, None)?;
                let request = Binding::discover(&spec, endpoint)?;
                if request.method == Method::Post && !allow_post {
                    return Err(POST_APPROVAL);
                }
                let response = request.search(sample, &mut fetch)?;
                let result = Mapping::discover(&response).ok_or(NO_TEST_MATCH)?;
                let (hits, _) = result.hits(&response, false)?;
                let title = hits.first().ok_or(NO_TEST_MATCH)?.item.title.clone();
                (Some(Connection { request, result }), Some(title))
            }
            None => (None, None),
        };
        // A slow connection test must not block capture or settings. Only the
        // final revision check and atomic replacement run under the lock.
        let _lock = config.lock_current().map_err(|_| STORE_ERROR)?;
        Self::load(config)?.check_revision(expected)?;
        let saved = Self {
            format: VERSION,
            generation: Some(Uuid::new_v4().to_string()),
            connection,
        };
        saved.publish(config.dir().map_err(|_| STORE_ERROR)?)?;
        Ok((saved, title))
    }

    fn publish(&self, directory: &Path) -> Result<()> {
        let serialized = serde_json::to_string_pretty(self).map_err(|_| STORE_ERROR)?;
        publish_config(directory, &directory.join(SETTINGS_FILE), &serialized)
            .map_err(|_| STORE_ERROR)?;
        Ok(())
    }

    pub(super) fn search(
        config: &ConfigStore,
        expected: &str,
        query: &str,
    ) -> Result<(Vec<SearchHit>, bool)> {
        Self::search_with(config, expected, query, http::json)
    }

    fn search_with(
        config: &ConfigStore,
        expected: &str,
        query: &str,
        mut fetch: impl FnMut(&Url, Method, Option<Value>) -> Result<Value>,
    ) -> Result<(Vec<SearchHit>, bool)> {
        let saved = Self::load(config)?;
        saved.check_revision(expected)?;
        let connection = saved.connection.ok_or(Failure(
            ErrorCode::NotConfigured,
            "Connect a search endpoint in Settings first.",
        ))?;
        let reply = connection.request.search(query_text(query)?, &mut fetch);
        Self::load(config)?.check_revision(expected)?;
        let local_paths = endpoint(&connection.request.url).is_ok_and(|url| is_loopback(&url));
        connection.result.hits(&reply?, local_paths)
    }
}

fn endpoint(raw: &str) -> Result<Url> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > 2048 || raw.chars().any(char::is_control) {
        return Err(BAD_URL);
    }
    let url = Url::parse(raw).map_err(|_| BAD_URL)?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > 2048
        || !(url.scheme() == "https" || url.scheme() == "http" && is_loopback(&url))
    {
        return Err(BAD_URL);
    }
    Ok(url)
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        _ => false,
    }
}

fn query_text(raw: &str) -> Result<&str> {
    let text = raw.trim();
    if text.is_empty()
        || text.chars().count() > 256
        || text
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
    {
        return Err(Failure(
            ErrorCode::InvalidRequest,
            "Enter 1–256 characters to search.",
        ));
    }
    Ok(text)
}

fn field(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'_' || ch == b'-')
}

impl Binding {
    fn discover(spec: &Value, url: Url) -> Result<Self> {
        if !spec["openapi"]
            .as_str()
            .is_some_and(|version| version.starts_with("3."))
        {
            return Err(UNSUPPORTED);
        }
        let mut requires_auth = false;
        for (method, key) in [(Method::Get, "get"), (Method::Post, "post")] {
            let Some((path, operation)) = matching_operation(spec, &url, key) else {
                continue;
            };
            if method == Method::Post && !declares_search(operation) {
                continue;
            }
            let security = operation.get("security").or_else(|| spec.get("security"));
            if security.is_some_and(|value| {
                !value.as_array().is_some_and(|options| {
                    options.is_empty()
                        || options.iter().any(|option| {
                            option.as_object().is_some_and(|scopes| scopes.is_empty())
                        })
                })
            }) {
                requires_auth = true;
                continue;
            }
            let query_field = if method == Method::Get {
                get_binding(spec, path, operation)
            } else {
                post_binding(spec, path, operation)
            };
            if let Some(query_field) = query_field.filter(|name| field(name)) {
                return Ok(Self {
                    url: url.to_string(),
                    method,
                    query_field: query_field.into(),
                });
            }
        }
        Err(if requires_auth {
            AUTH_REQUIRED
        } else {
            UNSUPPORTED
        })
    }

    fn search(
        &self,
        query: &str,
        fetch: &mut impl FnMut(&Url, Method, Option<Value>) -> Result<Value>,
    ) -> Result<Value> {
        let mut url = endpoint(&self.url)?;
        match self.method {
            Method::Get => {
                url.query_pairs_mut().append_pair(&self.query_field, query);
                fetch(&url, Method::Get, None)
            }
            Method::Post => fetch(
                &url,
                Method::Post,
                Some(serde_json::json!({ &self.query_field: query })),
            ),
        }
    }
}

fn matching_operation<'a>(
    spec: &'a Value,
    endpoint: &Url,
    method: &str,
) -> Option<(&'a Value, &'a Value)> {
    let description = endpoint.join("/openapi.json").ok()?;
    let mut matching = spec["paths"]
        .as_object()?
        .iter()
        .filter_map(|(route, path)| {
            if !route.starts_with('/') || route.contains(['{', '}', '?', '#']) {
                return None;
            }
            let operation = path.get(method)?;
            let servers = operation
                .get("servers")
                .or_else(|| path.get("servers"))
                .or_else(|| spec.get("servers"));
            let matches = match servers {
                None => route == endpoint.path(),
                Some(value) => {
                    let list = value.as_array()?;
                    if list.is_empty() {
                        route == endpoint.path()
                    } else {
                        list.len() <= 32
                            && list.iter().any(|server| {
                                let Some(base) = server["url"]
                                    .as_str()
                                    .filter(|url| !url.contains(['{', '}']))
                                else {
                                    return false;
                                };
                                let Ok(base) = description.join(base) else {
                                    return false;
                                };
                                let server_path = if base.path() == "/" { "" } else { base.path() };
                                base.origin() == endpoint.origin()
                                    && base.username().is_empty()
                                    && base.password().is_none()
                                    && base.query().is_none()
                                    && base.fragment().is_none()
                                    && endpoint.path().strip_prefix(server_path) == Some(route)
                            })
                    }
                }
            };
            matches.then_some((path, operation))
        });
    let found = matching.next()?;
    matching.next().is_none().then_some(found)
}

fn local_ref<'a>(spec: &'a Value, mut value: &'a Value) -> Option<&'a Value> {
    for _ in 0..8 {
        let Some(reference) = value.get("$ref") else {
            return Some(value);
        };
        let reference = reference.as_str()?.strip_prefix('#')?;
        if !reference.starts_with("/components/") || reference.len() > 256 {
            return None;
        }
        value = spec.pointer(reference)?;
    }
    None
}

fn parameters<'a>(
    spec: &'a Value,
    path: &'a Value,
    operation: &'a Value,
) -> Option<Vec<&'a Value>> {
    let mut parameters: Vec<&Value> = Vec::new();
    for owner in [path, operation] {
        let Some(list) = owner.get("parameters") else {
            continue;
        };
        let list = list.as_array()?;
        if list.len() > 32 {
            return None;
        }
        for entry in list {
            let parameter = local_ref(spec, entry)?;
            let name = parameter.get("name")?.as_str()?;
            let placement = parameter.get("in")?.as_str()?;
            parameters.retain(|previous| previous["name"] != name || previous["in"] != placement);
            parameters.push(parameter);
        }
    }
    Some(parameters)
}

fn get_binding<'a>(spec: &'a Value, path: &'a Value, operation: &'a Value) -> Option<&'a str> {
    let parameters = parameters(spec, path, operation)?;
    let strings: Vec<_> = parameters
        .iter()
        .copied()
        .filter(|parameter| {
            parameter["in"] == "query"
                && parameter
                    .get("schema")
                    .and_then(|schema| local_ref(spec, schema))
                    .is_some_and(|schema| schema["type"] == "string")
        })
        .collect();
    let mut named = strings
        .iter()
        .copied()
        .filter(|value| value["name"].as_str().is_some_and(query_name));
    let candidate = if let Some(candidate) = named.next() {
        if named.next().is_some() {
            return None;
        }
        candidate
    } else {
        let [only] = strings.as_slice() else {
            return None;
        };
        if !declares_search(operation) || only["required"] != true {
            return None;
        }
        *only
    };
    if parameters
        .iter()
        .any(|value| value["required"] == true && !std::ptr::eq(*value, candidate))
    {
        return None;
    }
    candidate["name"].as_str()
}

fn declares_search(operation: &Value) -> bool {
    ["operationId", "summary"].into_iter().any(|field| {
        operation[field]
            .as_str()
            .and_then(|text| text.trim().split([' ', '_', '-']).next())
            .is_some_and(|word| word.eq_ignore_ascii_case("search"))
    })
}

fn query_name(name: &str) -> bool {
    [
        "q",
        "query",
        "search",
        "term",
        "text",
        "keywords",
        "search_term",
        "search_text",
        "searchText",
    ]
    .iter()
    .any(|candidate| name.eq_ignore_ascii_case(candidate))
}

fn post_binding<'a>(spec: &'a Value, path: &'a Value, operation: &'a Value) -> Option<&'a str> {
    if parameters(spec, path, operation)?
        .iter()
        .any(|entry| entry["required"] == true)
    {
        return None;
    }
    let body = local_ref(spec, operation.get("requestBody")?)?;
    let schema = local_ref(spec, body["content"]["application/json"].get("schema")?)?;
    let [only] = schema["required"].as_array()?.as_slice() else {
        return None;
    };
    let name = only.as_str()?;
    let properties = schema["properties"].as_object()?;
    if !query_name(name)
        && properties.iter().any(|(other, schema)| {
            other != name
                && local_ref(spec, schema)
                    .is_none_or(|schema| schema["type"] == "string" || schema.get("type").is_none())
        })
    {
        return None;
    }
    let candidate = local_ref(spec, schema["properties"].get(name)?)?;
    (candidate["type"] == "string").then_some(name)
}

impl Connection {
    fn valid(&self) -> bool {
        endpoint(&self.request.url).is_ok()
            && field(&self.request.query_field)
            && field(&self.result.title)
            && [
                self.result.results.as_deref(),
                self.result.snippet.as_deref(),
                self.result.url.as_deref(),
            ]
            .into_iter()
            .flatten()
            .all(field)
    }
}

impl Mapping {
    fn discover(response: &Value) -> Option<Self> {
        // Prefer the primary list. Related-note duplicates or linked extras
        // are not a second source of ranked knowledge-base hits.
        let keys = [
            None,
            Some("matches"),
            Some("hits"),
            Some("results"),
            Some("items"),
            Some("documents"),
            Some("data"),
        ];
        for key in keys {
            let Some(rows) = rows(response, key) else {
                continue;
            };
            if rows.is_empty() {
                continue;
            }
            let sample = &rows[..rows.len().min(RESULT_LIMIT)];
            let title = ["title", "label", "name"].into_iter().find(|key| {
                sample.iter().all(|row| {
                    row[*key]
                        .as_str()
                        .is_some_and(|text| !plain_line(text, 240).is_empty())
                })
            });
            let Some(title) = title else {
                continue;
            };
            let snippet = SNIPPET_FIELDS
                .into_iter()
                .find(|key| sample.iter().any(|row| row[*key].is_string()));
            let url = URL_FIELDS.into_iter().find(|key| {
                sample
                    .iter()
                    .any(|row| row[*key].as_str().and_then(result_url).is_some())
            });
            return Some(Self {
                results: key.map(str::to_owned),
                title: title.into(),
                snippet: snippet.map(str::to_owned),
                url: url.map(str::to_owned),
            });
        }
        None
    }

    fn hits(&self, response: &Value, local_paths: bool) -> Result<(Vec<SearchHit>, bool)> {
        let rows = rows(response, self.results.as_deref()).ok_or(BAD_RESPONSE)?;
        let items = rows
            .iter()
            .take(RESULT_LIMIT)
            .map(|row| {
                let title = row[&self.title]
                    .as_str()
                    .map(|title| plain_line(title, 240))
                    .filter(|title| !title.is_empty())
                    .ok_or(BAD_RESPONSE)?;
                let snippet = self
                    .snippet
                    .as_deref()
                    .into_iter()
                    .chain(SNIPPET_FIELDS)
                    .find_map(|key| {
                        row[key]
                            .as_str()
                            .map(|value| plain_line(value, 800))
                            .filter(|value| !value.is_empty())
                    })
                    .unwrap_or_default();
                let url = self
                    .url
                    .as_deref()
                    .into_iter()
                    .chain(URL_FIELDS)
                    .find_map(|key| row[key].as_str().and_then(result_url));
                let path = row["path"].as_str().filter(|path| {
                    local_paths && path.len() <= 4096 && !path.chars().any(char::is_control)
                });
                Ok(SearchHit {
                    item: KnowledgeSearchHit {
                        title,
                        snippet,
                        url,
                        id: None,
                    },
                    path: path.map(str::to_owned),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok((items, rows.len() > RESULT_LIMIT))
    }
}

fn rows<'a>(response: &'a Value, key: Option<&str>) -> Option<&'a [Value]> {
    key.map_or(Some(response), |key| response.get(key))?
        .as_array()
        .map(Vec::as_slice)
}

fn result_url(raw: &str) -> Option<String> {
    if raw.len() > 2048 || raw.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 2048
    {
        return None;
    }
    Some(url.to_string())
}

#[cfg(test)]
mod tests;
