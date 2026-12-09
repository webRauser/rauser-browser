use brauser_protocol::{
    GetKnowledgeSearchRequest, KnowledgeSearchResults, KnowledgeSearchStatus, PROTOCOL_VERSION,
    Response, SearchKnowledgeBaseRequest, SetKnowledgeSearchRequest,
};

use super::error;
use crate::config::ConfigStore;
use crate::knowledge_search::{Failure, Settings};

pub(super) fn get(config: &ConfigStore, request: GetKnowledgeSearchRequest) -> Response {
    match Settings::load(config) {
        Ok(saved) => status(request.request_id, &saved, None),
        Err(Failure(code, message)) => error(&request.request_id, code, message),
    }
}

pub(super) fn set(config: &ConfigStore, request: SetKnowledgeSearchRequest) -> Response {
    match Settings::update(
        config,
        &request.expected_revision,
        request.url.as_deref(),
        request.sample_query.as_deref(),
        request.allow_post.unwrap_or(false),
    ) {
        Ok((saved, title)) => status(request.request_id, &saved, title),
        Err(Failure(code, message)) => error(&request.request_id, code, message),
    }
}

pub(super) fn search(config: &ConfigStore, request: SearchKnowledgeBaseRequest) -> Response {
    match Settings::search(config, &request.expected_revision, &request.query) {
        Ok((items, limited)) => Response::KnowledgeSearchResults(KnowledgeSearchResults {
            protocol_version: PROTOCOL_VERSION,
            request_id: request.request_id,
            items,
            limited,
        }),
        Err(Failure(code, message)) => error(&request.request_id, code, message),
    }
}

fn status(request_id: String, saved: &Settings, sample_title: Option<String>) -> Response {
    Response::KnowledgeSearchStatus(KnowledgeSearchStatus {
        protocol_version: PROTOCOL_VERSION,
        request_id,
        revision: saved.revision(),
        url: saved.url(),
        sample_title,
    })
}
