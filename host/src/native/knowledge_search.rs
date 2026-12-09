use brauser_protocol::{
    GetKnowledgeSearchRequest, KnowledgeSearchStatus, PROTOCOL_VERSION, Response,
    SetKnowledgeSearchRequest,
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

fn status(request_id: String, saved: &Settings, sample_title: Option<String>) -> Response {
    Response::KnowledgeSearchStatus(KnowledgeSearchStatus {
        protocol_version: PROTOCOL_VERSION,
        request_id,
        revision: saved.revision(),
        url: saved.url(),
        sample_title,
    })
}
