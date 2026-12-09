//! The transport follows only a caller-selected URL and never follows redirects.

use std::io;
use std::net::IpAddr;
use std::time::Duration;

use brauser_protocol::ErrorCode;
use serde_json::Value;
use ureq::config::Config;
use ureq::http::Uri;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use url::Url;

use super::{AUTH_REQUIRED, Failure, Method, Result, is_loopback};

const RESPONSE_BYTES: u64 = 1024 * 1024;
const API_DESCRIPTION_MEDIA: &str = "application/vnd.oai.openapi+json";
const CONNECTION_ERROR: Failure = Failure(
    ErrorCode::ServiceUnavailable,
    "Could not reach the search API. Check the URL and try again.",
);
const TIMEOUT: Failure = Failure(
    ErrorCode::ServiceUnavailable,
    "The search API took too long to respond. Try again with a more specific phrase.",
);
const DESCRIPTION_ERROR: Failure = Failure(
    ErrorCode::ServiceUnavailable,
    "Could not find the API description at /openapi.json. Check that the service publishes its OpenAPI description.",
);
const RESPONSE_ERROR: Failure = Failure(
    ErrorCode::ServiceUnavailable,
    "The search API did not return a supported JSON response.",
);

pub(super) fn json(url: &Url, method: Method, body: Option<Value>) -> Result<Value> {
    let description =
        method == Method::Get && url.path() == "/openapi.json" && url.query().is_none();
    let config = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .timeout_connect(Some(Duration::from_secs(4)))
        .build();
    let agent = ureq::Agent::with_parts(
        config,
        DefaultConnector::default(),
        SearchResolver {
            loopback: is_loopback(url),
        },
    );
    let mut response = match method {
        Method::Get => agent
            .get(url.as_str())
            .header(
                "Accept",
                if description {
                    "application/json, application/vnd.oai.openapi+json"
                } else {
                    "application/json"
                },
            )
            .call(),
        Method::Post => {
            let bytes =
                serde_json::to_vec(&body.ok_or(RESPONSE_ERROR)?).map_err(|_| RESPONSE_ERROR)?;
            agent
                .post(url.as_str())
                .header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .send(bytes)
        }
    }
    .map_err(|error| match error {
        ureq::Error::Timeout(_) => TIMEOUT,
        _ => CONNECTION_ERROR,
    })?;
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err(AUTH_REQUIRED);
    }
    if !response.status().is_success() {
        return Err(if description {
            DESCRIPTION_ERROR
        } else {
            RESPONSE_ERROR
        });
    }
    let is_json = response
        .headers()
        .get("Content-Type")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|media| {
            let media = media.trim();
            media.eq_ignore_ascii_case("application/json")
                || description && media.eq_ignore_ascii_case(API_DESCRIPTION_MEDIA)
        });
    if !is_json {
        return Err(if description {
            DESCRIPTION_ERROR
        } else {
            RESPONSE_ERROR
        });
    }
    let body = response
        .body_mut()
        .with_config()
        .limit(RESPONSE_BYTES)
        .read_to_vec()
        .map_err(|error| match error {
            ureq::Error::Timeout(_) => TIMEOUT,
            _ => RESPONSE_ERROR,
        })?;
    serde_json::from_slice(&body).map_err(|_| RESPONSE_ERROR)
}

#[derive(Debug)]
struct SearchResolver {
    loopback: bool,
}

impl Resolver for SearchResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> std::result::Result<ResolvedSocketAddrs, ureq::Error> {
        // This is the resolver that supplies the connector's socket addresses,
        // so there is no second DNS lookup between validation and connection.
        let addresses = DefaultResolver::default().resolve(uri, config, timeout)?;
        if addresses.iter().all(|address| {
            if self.loopback {
                address.ip().is_loopback()
            } else {
                globally_routable(address.ip())
            }
        }) {
            return Ok(addresses);
        }
        Err(ureq::Error::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "search destination is outside the approved network scope",
        )))
    }
}

fn globally_routable(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_link_local()
                && !ip.is_loopback()
                && !matches!(
                    (a, b, c),
                    (0 | 224..=255, _, _)
                        | (100, 64..=127, _)
                        | (192, 0, 0 | 2)
                        | (192, 88, 99)
                        | (198, 18 | 19, _)
                        | (198, 51, 100)
                        | (203, 0, 113)
                )
        }
        // IPv4-mapped, link-local, local translation and multicast addresses
        // are outside IPv6 global unicast.
        IpAddr::V6(ip) => ip.segments()[0] & 0xe000 == 0x2000,
    }
}
