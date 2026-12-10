/** Runtime shape checks for host responses. The generated types describe the
 * protocol, but a native host is a separate process and its JSON is checked
 * before the extension trusts it. */
import { isFocusSession } from "./focus-session.js";

const ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request", "unsupported_protocol_version", "invalid_config", "not_configured",
  "unauthorized", "conflict", "message_too_large", "internal", "cancelled",
  "service_unavailable",
]);

const AGENT_STATES: ReadonlySet<string> = new Set([
  "not_set_up", "harness_problem", "ready",
]);

function stringOrNull(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function isOverflowMarker(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const gap = value as Record<string, unknown>;
  return isUnsignedInteger(gap.count) && (gap.count as number) > 0 &&
    typeof gap.first_occurred_at === "string" && gap.first_occurred_at.length <= 64 &&
    typeof gap.last_occurred_at === "string" && gap.last_occurred_at.length <= 64;
}

function isHarnessId(value: unknown): boolean {
  return value === "codex" || value === "claude";
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const AGENT_KEYS = ["harness", "binary", "version", "timeout_secs", "probed_at"] as const;

function isAgent(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const agent = value as Record<string, unknown>;
  return hasExactKeys(agent, AGENT_KEYS) && isHarnessId(agent.harness) &&
    typeof agent.binary === "string" && stringOrNull(agent.version) &&
    typeof agent.timeout_secs === "number" && Number.isInteger(agent.timeout_secs) &&
    typeof agent.probed_at === "string";
}

const HARNESS_FOUND_KEYS = ["harness", "binary", "version", "problem"] as const;

function isHarnessFound(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const found = value as Record<string, unknown>;
  return hasExactKeys(found, HARNESS_FOUND_KEYS) && isHarnessId(found.harness) &&
    stringOrNull(found.binary) && stringOrNull(found.version) && stringOrNull(found.problem);
}

function isAgentStatus(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const status = value as Record<string, unknown>;
  return typeof status.state === "string" && AGENT_STATES.has(status.state) &&
    stringOrNull(status.harness_version) && stringOrNull(status.message);
}

function isAdapterDocument(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const document = value as Record<string, unknown>;
  // A host may preserve an invalid document for repair and report its
  // adapter_issue. Check its wire shape here; the adapter engine still
  // enforces format and size limits before enabling or editing policy.
  return typeof document.format === "number" && Number.isInteger(document.format) &&
    Array.isArray(document.artifacts) &&
    document.artifacts.every((artifact: unknown) =>
      typeof artifact === "object" && artifact !== null && !Array.isArray(artifact));
}

function isAdapterWarning(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const warning = value as Record<string, unknown>;
  return ["first_adapter", "first_rule", "second_adapter", "second_rule"]
    .every((key) => typeof warning[key] === "number" && Number.isInteger(warning[key]) &&
      (warning[key] as number) >= 0);
}

function isAdoptedState(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return Object.keys(state).length === 4 && stringOrNull(state.issue) && typeof state.full === "boolean" &&
    typeof state.revision === "string" && state.revision.length > 0 &&
    isStringArray(state.warnings) && (state.warnings as unknown[]).length <= 8;
}

function isRecordKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const key = value as Record<string, unknown>;
  return (key.kind === "url" || key.kind === "artifact") && typeof key.value === "string";
}

function isOlderNote(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const note = value as Record<string, unknown>;
  return isRecordKey(note.key) && typeof note.canonical_url === "string" &&
    typeof note.title === "string" && typeof note.revision === "string";
}

function isPreservedNote(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["key", "canonical_url", "title", "revision"]) &&
    isPlainObject(value.key) && hasExactKeys(value.key, ["kind", "value"]) &&
    value.key.kind === "artifact" && isBoundedString(value.key.value, 512, 1) &&
    isBoundedString(value.canonical_url, 8192, 1) && isBoundedString(value.title, 2048) &&
    isBoundedString(value.revision, 128, 1);
}

function isUnsignedInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const RUN_STATES: ReadonlySet<string> = new Set([
  "queued", "running", "succeeded", "failed", "canceled",
]);

const RUN_ERROR_KINDS: ReadonlySet<string> = new Set([
  "harness_failed", "timed_out", "canceled", "service_restarted", "invalid_output", "save_failed",
]);

const HARNESS_IDS: ReadonlySet<string> = new Set(["codex", "claude"]);

/** Exactly the required v7 `RunView` keys. */
const RUN_VIEW_KEYS: readonly string[] = [
  "run_id", "state", "harness", "record_key", "written_record_key", "url", "title", "cwd",
  "created_at", "started_at", "finished_at", "error", "error_kind", "thread_id", "session_id",
  "summary_path", "stream_bytes", "can_retry_save", "answer",
];
/** The additive v7 and v8 `RunView` keys an older service's view omits.
 * `instruction` belongs to tasks; `task_report` also carries a durable
 * capture review's outcome when `capture_review` is true. */
const RUN_VIEW_OPTIONAL_KEYS: readonly string[] = ["kind", "site_draft", "instruction", "task_report", "no_page", "start_request_id", "task_folder_id", "capture_review"];
const RUN_KINDS: ReadonlySet<string> = new Set(["summary", "site_draft", "task"]);

/** A task view carries its instruction as a string, and its report as a
 * string or null. A durable capture review may carry the report without an
 * instruction; other kinds carry neither key. The service omits the
 * instruction from the failed view of a task whose request record is
 * missing, so a missing one is accepted and the card shows none. */
function taskKeysFit(run: Record<string, unknown>): boolean {
  const task = run.kind === "task";
  const captureReview = run.kind === "site_draft" && run.capture_review === true;
  if (!task && !captureReview) return !Object.hasOwn(run, "instruction") && !Object.hasOwn(run, "task_report");
  if (captureReview && Object.hasOwn(run, "instruction")) return false;
  return (!Object.hasOwn(run, "instruction") || typeof run.instruction === "string") &&
    (!Object.hasOwn(run, "task_report") || run.task_report === null || typeof run.task_report === "string");
}

/** A site-draft run's service-validated tables: 1 to 8 objects. The panel
 * never renders them; the host judges them on `draft_site` with `run_id`. */
function isSiteDraftAnswer(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const answer = value as Record<string, unknown>;
  return hasExactKeys(answer, ["adapters"]) && Array.isArray(answer.adapters) &&
    answer.adapters.length >= 1 && answer.adapters.length <= 8 &&
    answer.adapters.every((table: unknown) =>
      typeof table === "object" && table !== null && !Array.isArray(table));
}

const IMPORTANCE_LEVELS: ReadonlySet<string> = new Set(["high", "medium", "low"]);

const ANSWER_ACCESS: ReadonlySet<string> = new Set(["ok", "sign_in", "denied", "not_found"]);
const ANSWER_READ_SCOPES: ReadonlySet<string> = new Set(["whole", "partial", "page_only"]);

function isOverview(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && Array.from(value).length <= 300;
}

/** The `RunAnswer` keys: `overview` is optional for results retained from
 * before SUMMARY.md v2, `read_scope` is absent for legacy results, and the
 * host sends `access` only for a wall the agent met. */
function isRunAnswer(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const answer = value as Record<string, unknown>;
  const hasOverview = Object.hasOwn(answer, "overview");
  const hasAccess = Object.hasOwn(answer, "access");
  const hasScope = Object.hasOwn(answer, "read_scope");
  return Object.keys(answer).length === 4 + Number(hasOverview) + Number(hasAccess) + Number(hasScope) &&
    (!hasOverview || isOverview(answer.overview)) &&
    (!hasAccess || (typeof answer.access === "string" && ANSWER_ACCESS.has(answer.access))) &&
    (!hasScope || (typeof answer.read_scope === "string" && ANSWER_READ_SCOPES.has(answer.read_scope))) &&
    typeof answer.document_type === "string" && typeof answer.category === "string" &&
    typeof answer.importance === "string" && IMPORTANCE_LEVELS.has(answer.importance) &&
    typeof answer.importance_reason === "string";
}

export function isRunView(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const run = value as Record<string, unknown>;
  const keys = Object.keys(run);
  if (!RUN_VIEW_KEYS.every((key) => keys.includes(key))) return false;
  if (!keys.every((key) => RUN_VIEW_KEYS.includes(key) || RUN_VIEW_OPTIONAL_KEYS.includes(key))) return false;
  if (Object.hasOwn(run, "kind") && !(typeof run.kind === "string" && RUN_KINDS.has(run.kind))) return false;
  if (Object.hasOwn(run, "capture_review") && (run.kind !== "site_draft" || typeof run.capture_review !== "boolean")) return false;
  if (!taskKeysFit(run)) return false;
  if (Object.hasOwn(run, "task_folder_id") && (run.kind !== "task" || !isBoundedString(run.task_folder_id, 128, 1))) return false;
  if (Object.hasOwn(run, "no_page") && (run.kind !== "task" || typeof run.no_page !== "boolean")) return false;
  if (Object.hasOwn(run, "start_request_id") && ((run.kind !== "task" && !(run.kind === "site_draft" && run.capture_review === true)) ||
      typeof run.start_request_id !== "string" || run.start_request_id.length === 0 || Array.from(run.start_request_id).length > 128)) return false;
  if (Object.hasOwn(run, "site_draft") && run.site_draft !== null && !isSiteDraftAnswer(run.site_draft)) {
    return false;
  }
  return typeof run.run_id === "string" && run.run_id.length === 36 &&
    typeof run.state === "string" && RUN_STATES.has(run.state) &&
    typeof run.harness === "string" && HARNESS_IDS.has(run.harness) &&
    isRecordKey(run.record_key) &&
    (run.written_record_key === null || isRecordKey(run.written_record_key)) &&
    typeof run.url === "string" && typeof run.title === "string" && stringOrNull(run.cwd) &&
    typeof run.created_at === "string" && stringOrNull(run.started_at) &&
    stringOrNull(run.finished_at) && stringOrNull(run.error) &&
    (run.error_kind === null ||
      (typeof run.error_kind === "string" && RUN_ERROR_KINDS.has(run.error_kind))) &&
    stringOrNull(run.thread_id) && stringOrNull(run.session_id) &&
    stringOrNull(run.summary_path) && isUnsignedInteger(run.stream_bytes) &&
    typeof run.can_retry_save === "boolean" &&
    (run.answer === null || isRunAnswer(run.answer));
}

const ARTIFACT_REF_KEYS = ["artifact_id", "artifact_type", "title", "url"];

function isArtifactRef(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  return ARTIFACT_REF_KEYS.every((key) => typeof ref[key] === "string");
}

function isContainedArtifact(value: unknown): boolean {
  return isArtifactRef(value) &&
    isUnsignedInteger((value as Record<string, unknown>).focused_seconds);
}

const INCOMING_TRANSITIONS: ReadonlySet<string> = new Set([
  "link", "typed", "auto_bookmark", "auto_subframe", "manual_subframe", "generated",
  "start_page", "form_submit", "reload", "keyword", "keyword_generated",
]);

function isIncomingTrail(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const trail = value as Record<string, unknown>;
  if (!hasExactKeys(trail, ["source", "transition", "last_seen"]) ||
    !isRecordedSource(trail.source) || typeof trail.transition !== "string" ||
    !INCOMING_TRANSITIONS.has(trail.transition) || !isRecordedDay(trail.last_seen)) return false;
  return true;
}

function isRecordedDay(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value;
}

function isRecordedSource(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ARTIFACT_REF_KEYS) &&
    isBoundedString(value.artifact_id, 512, 1) && isBoundedString(value.artifact_type, 64, 1) &&
    isBoundedString(value.title, 2048) && explorerWebUrl(value.url);
}

const PARTIAL_LINK_REASONS = new Set([
  "anchor_limit", "target_limit", "byte_limit", "deadline", "policy_changed",
  "document_unavailable", "document_changed", "restricted_frame", "delivery_gap",
]);

function isLinkedFromItem(value: unknown): boolean {
  if (!isPlainObject(value) || !hasExactKeys(value, ["source", "observed_at", "frame_scope", "coverage"]) ||
    !isRecordedSource(value.source) ||
    (value.frame_scope !== "top_document" && value.frame_scope !== "selected_document") ||
    typeof value.observed_at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(value.observed_at) ||
    !isRecordedDay(value.observed_at.slice(0, 10)) || !Number.isFinite(Date.parse(value.observed_at)) ||
    !isPlainObject(value.coverage) || !hasExactKeys(value.coverage, ["state", "reason", "anchors_inspected"])) return false;
  const coverage = value.coverage;
  return isUnsignedInteger(coverage.anchors_inspected) && Number(coverage.anchors_inspected) > 0 &&
    Number(coverage.anchors_inspected) <= 500 && (coverage.state === "complete" ? coverage.reason === null :
      coverage.state === "partial" && isOneOf(coverage.reason, PARTIAL_LINK_REASONS));
}

function isLinkedFrom(value: unknown, targetId: string): boolean {
  if (!isPlainObject(value) || !hasExactKeys(value, ["items", "truncated"]) ||
    typeof value.truncated !== "boolean" || !isBoundedList(value.items, 8, isLinkedFromItem)) return false;
  const ids = (value.items as Array<{ source: { artifact_id: string } }>).map((item) => item.source.artifact_id);
  return !ids.includes(targetId) && new Set(ids).size === ids.length;
}

function isOptionalLinkedFrom(value: Record<string, unknown>, target: unknown): boolean {
  return !Object.hasOwn(value, "linked_from") ||
    (isPlainObject(target) && typeof target.artifact_id === "string" &&
      isLinkedFrom(value.linked_from, target.artifact_id));
}

function isArtifact(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const artifact = value as Record<string, unknown>;
  return ["artifact_id", "artifact_type", "title", "url", "first_seen", "last_seen"]
    .every((key) => typeof artifact[key] === "string") &&
    ["focused_seconds", "background_seconds", "opens", "days_opened", "linked_count"]
      .every((key) => isUnsignedInteger(artifact[key])) &&
    (artifact.last_mode === null || ["view", "edit", "review"].includes(String(artifact.last_mode))) &&
    stringOrNull(artifact.why) &&
    (artifact.within === null || isArtifactRef(artifact.within)) &&
    Array.isArray(artifact.contained) && artifact.contained.length <= 20 &&
    artifact.contained.every(isContainedArtifact) &&
    Array.isArray(artifact.incoming_trails) && artifact.incoming_trails.length <= 5 &&
    artifact.incoming_trails.every(isIncomingTrail);
}

/** The required summary keys; older events carry no overview or scope. */
const SUMMARY_VIEW_KEYS: readonly string[] = [
  "summarized_at", "document_type", "category", "importance", "summary_path", "harness",
];

export function isSummaryView(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const summary = value as Record<string, unknown>;
  const hasOverview = Object.hasOwn(summary, "overview");
  const hasScope = Object.hasOwn(summary, "read_scope");
  return hasExactKeys(summary, [...SUMMARY_VIEW_KEYS,
    ...(hasOverview ? ["overview"] : []), ...(hasScope ? ["read_scope"] : [])]) &&
    (!hasOverview || isOverview(summary.overview)) &&
    (!hasScope || (typeof summary.read_scope === "string" && ANSWER_READ_SCOPES.has(summary.read_scope))) &&
    typeof summary.summarized_at === "string" && typeof summary.document_type === "string" &&
    typeof summary.category === "string" &&
    typeof summary.importance === "string" && IMPORTANCE_LEVELS.has(summary.importance) &&
    typeof summary.summary_path === "string" && isHarnessId(summary.harness);
}

/** `summary` is required and may be null. */
function hasSummary(value: Record<string, unknown>): boolean {
  return Object.hasOwn(value, "summary") && (value.summary === null || isSummaryView(value.summary));
}

function isArtifactListItem(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return ["local_date", "artifact_id", "artifact_type", "title", "url"]
    .every((key) => typeof item[key] === "string") &&
    ["focused_seconds", "background_seconds", "opens"]
      .every((key) => isUnsignedInteger(item[key])) && stringOrNull(item.why) && hasSummary(item);
}

// Explorer responses are independently bounded and read-only. Check the
// entire nested shape before its metadata becomes navigation or filters.
function explorerText(value: unknown, max: number, min = 0): value is string {
  return typeof value === "string" && Array.from(value).length >= min && Array.from(value).length <= max;
}

function explorerCount(value: unknown): value is number {
  return isUnsignedInteger(value) && (value as number) <= 0xffffffff;
}

function explorerWebUrl(value: unknown): boolean {
  if (!explorerText(value, 8192, 1)) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

function explorerDate(value: unknown): boolean {
  return typeof value === "string" && (value === "" || /^\d{4}-\d{2}-\d{2}$/.test(value));
}

function isExplorerSummary(value: unknown): boolean {
  if (!isSummaryView(value) || !isPlainObject(value)) return false;
  return explorerText(value.summarized_at, 32, 1) && explorerText(value.document_type, 64, 1) &&
    explorerText(value.category, 64, 1) && explorerText(value.summary_path, 1024, 1) &&
    (!Object.hasOwn(value, "overview") || explorerText(value.overview, 300, 1));
}

function isExplorerArtifact(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["artifact_id", "artifact_type", "title", "url",
    "source", "first_seen", "last_seen", "focused_seconds", "opens", "why", "summary"]) &&
    explorerText(value.artifact_id, 512, 1) && explorerText(value.artifact_type, 64, 1) &&
    explorerText(value.title, 2048) && explorerWebUrl(value.url) && explorerText(value.source, 253) &&
    explorerDate(value.first_seen) && explorerDate(value.last_seen) &&
    explorerCount(value.focused_seconds) && explorerCount(value.opens) &&
    (value.why === null || explorerText(value.why, 500)) &&
    (value.summary === null || isExplorerSummary(value.summary));
}

function isExplorerFacets(value: unknown): boolean {
  if (!isPlainObject(value) || !hasExactKeys(value, ["sources", "artifact_types", "categories", "document_types", "truncated"]) ||
    typeof value.truncated !== "boolean") return false;
  return ["sources", "artifact_types", "categories", "document_types"].every((key) => {
    const max = key === "sources" ? 253 : 64;
    if (!isBoundedList(value[key], 64, (facet) => isPlainObject(facet) &&
      hasExactKeys(facet, ["value", "count"]) && explorerText(facet.value, max, 1) && explorerCount(facet.count))) return false;
    const facets = value[key] as Array<{ value: string }>;
    return new Set(facets.map((facet) => facet.value)).size === facets.length;
  });
}

function isExplorerConnection(value: unknown): boolean {
  if (!isPlainObject(value) || !hasExactKeys(value, ["artifact", "basis", "direction", "transition", "last_seen"]) ||
    !isExplorerArtifact(value.artifact) || !["navigation", "title_mention", "container", "same_category"].includes(String(value.basis))) return false;
  if (value.basis === "same_category") {
    return value.direction === "associated" && value.transition === null && value.last_seen === null;
  }
  return ["incoming", "outgoing"].includes(String(value.direction)) &&
    typeof value.last_seen === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.last_seen) &&
    (value.basis === "navigation"
      ? typeof value.transition === "string" && INCOMING_TRANSITIONS.has(value.transition)
      : value.transition === null);
}

/** Exactly the v6 `ConfigSnapshot` keys: a retired key such as
 * `agent_denylist` or `sites` means the host speaks another shape. */
const CONFIG_KEYS: readonly string[] = [
  "storage", "capture_enabled", "strip_params", "agent", "summary_vocabulary", "auto_summary",
  "adapters",
];

/** `AutoSummaryConfig`: exactly its two keys, a dwell of 0–3600 whole seconds. */
function isAutoSummary(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const auto = value as Record<string, unknown>;
  return Object.keys(auto).length === 2 && typeof auto.enabled === "boolean" &&
    Number.isInteger(auto.dwell_secs) && (auto.dwell_secs as number) >= 0 &&
    (auto.dwell_secs as number) <= 3600;
}

/** The host validates entry lengths and duplicates; this checks the shape. */
function isSummaryVocabulary(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const vocabulary = value as Record<string, unknown>;
  return Object.keys(vocabulary).length === 2 &&
    isStringArray(vocabulary.document_types) && isStringArray(vocabulary.categories);
}

export function isConfig(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const config = value as Record<string, unknown>;
  const keys = Object.keys(config);
  if (keys.length !== CONFIG_KEYS.length || !CONFIG_KEYS.every((key) => keys.includes(key))) return false;
  const storage = config.storage;
  if (storage !== null) {
    if (typeof storage !== "object" || storage === null) return false;
    const record = storage as Record<string, unknown>;
    if (!["root", "profile", "log_dir", "pages_dir", "later_dir", "artifacts_dir"]
      .every((key) => typeof record[key] === "string")) return false;
    if (!stringOrNull(record.summaries_dir) || !stringOrNull(record.knowledge_base_dir)) return false;
  }
  return typeof config.capture_enabled === "boolean" &&
    isStringArray(config.strip_params) &&
    isAgent(config.agent) && isSummaryVocabulary(config.summary_vocabulary) &&
    isAutoSummary(config.auto_summary) && isAdapterDocument(config.adapters);
}

// --- Capture Site drafting (additive v7) ---------------------------------
// Every object has exactly its schema keys and every list its schema bound;
// the panel renders this text, so a host speaking another shape is refused.

const MESSAGE_KEYS = ["type", "protocol_version", "request_id"] as const;
const DRAFT_SCOPE_STATES: ReadonlySet<string> = new Set([
  "not_shared", "copied", "pending", "unscoped_only",
]);
const RESOLVED_SCOPES: ReadonlySet<string> = new Set(["not_shared", "scoped", "unscoped"]);
const UNCHECKED_REASONS: ReadonlySet<string> = new Set(["link_only", "token_only", "unseen"]);
const SITE_DRAFTERS: ReadonlySet<string> = new Set(["structural", "agent"]);
const PREVIEW_SOURCES: ReadonlySet<string> = new Set(["visited", "link", "probe"]);
const RULE_VERDICTS: ReadonlySet<string> = new Set(["kept", "dropped", "warned"]);
/** The structural `DropReason` values, then the `DraftErrorCode` values. */
const DRAFT_DROP_REASONS: ReadonlySet<string> = new Set([
  "root", "probe", "search_or_paging", "secret_query", "blocked_route", "param_name", "already_recognized",
  "no_route_word", "no_identifier", "limit",
  "draft_forbidden_key", "draft_no_scope_source", "draft_scope_conflict",
  "draft_no_leading_literal", "draft_rest_second", "draft_id_needs_typed_capture",
  "draft_search_capture", "draft_matches_probe", "draft_overlap", "draft_blocked_route",
  "draft_paging_capture", "draft_secret_capture", "draft_invalid_rule", "draft_scope_pending", "draft_scope_choice",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedList(value: unknown, max: number, item: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length <= max && value.every(item);
}

function isBoundedString(value: unknown, max: number, min = 0): boolean {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function boundedScalars(value: unknown, max: number, min = 0): boolean {
  return isBoundedString(value, 2 * max, min) && typeof value === "string" && [...value].length <= max;
}

function isOneOf(value: unknown, values: ReadonlySet<string>): boolean {
  return typeof value === "string" && values.has(value);
}

function isIndexOrNull(value: unknown): boolean {
  return value === null || isUnsignedInteger(value);
}

function isReasonOrNull(value: unknown): boolean {
  return value === null || isBoundedString(value, 64);
}

function isMessage(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return hasExactKeys(value, [...MESSAGE_KEYS, ...keys]) && isBoundedString(value.revision, 128, 1);
}

function isDraftTenant(value: unknown): boolean {
  return value === null || (isPlainObject(value) && hasExactKeys(value, ["segment", "capture"]) &&
    isUnsignedInteger(value.segment) && isBoundedString(value.capture, 64, 1));
}

function isDraftedRule(value: unknown): boolean {
  return isPlainObject(value) &&
    hasExactKeys(value, ["rule", "checked", "unchecked_reason", "visited", "links", "example"]) &&
    isUnsignedInteger(value.rule) && typeof value.checked === "boolean" &&
    (value.unchecked_reason === null || isOneOf(value.unchecked_reason, UNCHECKED_REASONS)) &&
    isUnsignedInteger(value.visited) && isUnsignedInteger(value.links) &&
    isBoundedString(value.example, 8192);
}

function isDraftedAdapter(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["adapter", "scope", "tenant", "rules"]) &&
    isPlainObject(value.adapter) && isOneOf(value.scope, DRAFT_SCOPE_STATES) &&
    isDraftTenant(value.tenant) && isBoundedList(value.rules, 16, isDraftedRule);
}

function isDropped(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["shape", "adapter", "rule", "reason"]) &&
    (value.shape === null || isBoundedString(value.shape, 2048)) &&
    isIndexOrNull(value.adapter) && isIndexOrNull(value.rule) &&
    isOneOf(value.reason, DRAFT_DROP_REASONS);
}

function isPreviewRow(value: unknown): boolean {
  return isPlainObject(value) &&
    hasExactKeys(value, ["source", "shape", "url", "adapter", "rule", "artifact_id"]) &&
    isOneOf(value.source, PREVIEW_SOURCES) && isBoundedString(value.shape, 2048) &&
    isBoundedString(value.url, 8192) && isIndexOrNull(value.adapter) &&
    isIndexOrNull(value.rule) &&
    (value.artifact_id === null || isBoundedString(value.artifact_id, 2048));
}

function isRuleVerdict(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["verdict", "reason"]) &&
    isOneOf(value.verdict, RULE_VERDICTS) && isReasonOrNull(value.reason);
}

function isScopeVerdict(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["state", "resolved", "reason"]) &&
    isOneOf(value.state, DRAFT_SCOPE_STATES) &&
    (value.resolved === null || isOneOf(value.resolved, RESOLVED_SCOPES)) &&
    isReasonOrNull(value.reason);
}

function isSiteDrafted(value: Record<string, unknown>): boolean {
  return isMessage(value, [
    "revision", "drafter", "adapters", "dropped", "preview", "taken_types", "remapped",
  ]) && isOneOf(value.drafter, SITE_DRAFTERS) && isBoundedList(value.adapters, 8, isDraftedAdapter) &&
    isBoundedList(value.dropped, 128, isDropped) && isBoundedList(value.preview, 128, isPreviewRow) &&
    isBoundedList(value.taken_types, 160, (type) => isBoundedString(type, 64, 1)) &&
    isUnsignedInteger(value.remapped);
}

function isSiteDraftChecked(value: Record<string, unknown>): boolean {
  return isMessage(value, ["revision", "rules", "scope", "preview"]) &&
    isBoundedList(value.rules, 8, (rules) => isBoundedList(rules, 16, isRuleVerdict)) &&
    isBoundedList(value.scope, 8, isScopeVerdict) && isBoundedList(value.preview, 128, isPreviewRow);
}

function isLinkObservationId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

function isHexDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/.test(value);
}

const STASH_SUMMARY_ISSUES: ReadonlySet<string> = new Set(["conflict", "unavailable"]);

function isStashSummary(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const hasScope = Object.hasOwn(value, "read_scope");
  return hasExactKeys(value, [
    "path", "overview", "document_type", "category", "importance", "summarized_at",
    ...(hasScope ? ["read_scope"] : []),
  ]) &&
    (!hasScope || isOneOf(value.read_scope, ANSWER_READ_SCOPES)) &&
    explorerText(value.path, 1024, 1) && /^summaries\/[a-z0-9-]+\.summary\.md$/.test(value.path) &&
    (value.overview === null || explorerText(value.overview, 2400, 1)) &&
    (value.document_type === null || explorerText(value.document_type, 64, 1)) &&
    (value.category === null || explorerText(value.category, 64, 1)) &&
    (value.importance === null || isOneOf(value.importance, IMPORTANCE_LEVELS)) &&
    (value.summarized_at === null || isBoundedString(value.summarized_at, 64, 1));
}

function isStashPin(value: unknown): boolean {
  return isPlainObject(value) && hasExactKeys(value, ["pinned", "version"]) &&
    typeof value.pinned === "boolean" && isHexDigest(value.version);
}

const STASH_SEARCH_LIMITS: ReadonlySet<string> = new Set(["files", "bytes", "elapsed"]);

function isStashMatch(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.source === "title" || value.source === "source") return hasExactKeys(value, ["source"]);
  return (value.source === "summary" || value.source === "note") &&
    hasExactKeys(value, ["source", "snippet"]) && explorerText(value.snippet, 160, 1) &&
    !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value.snippet);
}

function isStashSearchProgress(value: unknown): value is { revision: string; limited_by?: string } {
  if (!isPlainObject(value)) return false;
  const limited = Object.hasOwn(value, "limited_by");
  const notes = Object.hasOwn(value, "notes_unavailable");
  const summaries = Object.hasOwn(value, "summaries_unavailable");
  return hasExactKeys(value, ["revision", ...(limited ? ["limited_by"] : []),
    ...(notes ? ["notes_unavailable"] : []), ...(summaries ? ["summaries_unavailable"] : [])]) &&
    isHexDigest(value.revision) && (!limited || isOneOf(value.limited_by, STASH_SEARCH_LIMITS)) &&
    (!notes || typeof value.notes_unavailable === "boolean") &&
    (!summaries || typeof value.summaries_unavailable === "boolean");
}

function isStashItem(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const hasIssue = Object.hasOwn(value, "summary_issue");
  const hasPin = Object.hasOwn(value, "pin");
  const hasReading = Object.hasOwn(value, "reading_version");
  const hasMatch = Object.hasOwn(value, "search_match");
  return hasExactKeys(value, [
    "id", "version", "title", "url", "saved_at", "done", "summary",
    ...(hasIssue ? ["summary_issue"] : []), ...(hasPin ? ["pin"] : []), ...(hasMatch ? ["search_match"] : []),
    ...(hasReading ? ["reading_version"] : []),
  ]) &&
    (!hasIssue || (value.summary === null && isOneOf(value.summary_issue, STASH_SUMMARY_ISSUES))) &&
    (!hasPin || isStashPin(value.pin)) &&
    (!hasReading || isHexDigest(value.reading_version)) &&
    (!hasMatch || isStashMatch(value.search_match)) &&
    isHexDigest(value.id) && isHexDigest(value.version) && explorerText(value.title, 300, 1) &&
    explorerWebUrl(value.url) && isBoundedString(value.saved_at, 64, 1) &&
    typeof value.done === "boolean" && (value.summary === null || isStashSummary(value.summary));
}

function isShortlistId(value: unknown): boolean {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function isShortlistEntry(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value) || !isShortlistId(value.id)) return false;
  if (value.state === "ready") {
    const keys = ["id", "state", "title", "kind"];
    if (value.document_key !== undefined) keys.push("document_key");
    if (value.location !== undefined) keys.push("location");
    return hasExactKeys(value, keys) && boundedScalars(value.title, 240, 1) &&
      (value.kind === "knowledge" || value.kind === "summary") &&
      (value.document_key === undefined || isHexDigest(value.document_key)) &&
      (value.location === undefined || boundedScalars(value.location, 1024, 1));
  }
  return (value.state === "changed" || value.state === "unavailable") && hasExactKeys(value, ["id", "state"]);
}

function isWorkspacePreview(value: Record<string, unknown>): boolean {
  return isBoundedString(value.body, 131072) &&
    (value.source_url === null || isBoundedString(value.source_url, 8192, 1)) && typeof value.truncated === "boolean";
}

function isWorkspaceHit(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = ["id", "kind", "title", "path", "snippet"];
  if (value.document_key !== undefined) keys.push("document_key");
  return hasExactKeys(value, keys) && isUnsignedInteger(value.id) && Number(value.id) < 1000 &&
    (value.kind === "knowledge" || value.kind === "summary" || value.kind === "capture") &&
    boundedScalars(value.title, 240, 1) && boundedScalars(value.path, 1024, 1) &&
    boundedScalars(value.snippet, 200) && (value.document_key === undefined || isHexDigest(value.document_key));
}

function isWorkspaceEditSaved(value: Record<string, unknown>): boolean {
  if (value.type !== "workspace_edit_saved" || value.protocol_version !== 8 ||
      !isBoundedString(value.request_id, 128, 1) || !isHexDigest(value.revision)) return false;
  const keys = [...MESSAGE_KEYS, "outcome", "revision"];
  if (value.outcome === "recovery_required") {
    if (value.recovery_path !== undefined) keys.push("recovery_path");
    return hasExactKeys(value, keys) &&
      (value.recovery_path === undefined || boundedScalars(value.recovery_path, 1024, 1));
  }
  if (value.outcome !== "saved" && value.outcome !== "unchanged") return false;
  if (value.title !== undefined) keys.push("title");
  if (value.body !== undefined) keys.push("body");
  if (value.truncated !== undefined) keys.push("truncated");
  if (value.document_key !== undefined) keys.push("document_key");
  if (value.pins_updated !== undefined) keys.push("pins_updated");
  return hasExactKeys(value, keys) &&
    (value.title === undefined || boundedScalars(value.title, 240, 1)) &&
    (value.body === undefined || isBoundedString(value.body, 131072)) &&
    (value.truncated === undefined || typeof value.truncated === "boolean") &&
    (value.document_key === undefined || isHexDigest(value.document_key)) &&
    (value.pins_updated === undefined || typeof value.pins_updated === "boolean");
}

function isWorkspaceEditStatus(value: Record<string, unknown>): boolean {
  const keys = [...MESSAGE_KEYS, "state"];
  switch (value.state) {
    case "unavailable":
      return hasExactKeys(value, keys);
    case "current":
    case "changed":
      if (value.revision !== undefined) keys.push("revision");
      if (value.text !== undefined) keys.push("text");
      return hasExactKeys(value, keys) &&
        (value.revision === undefined || isHexDigest(value.revision)) &&
        (value.text === undefined || isBoundedString(value.text, 262144));
    case "saved":
    case "recovery_required": {
      if (value.revision !== undefined) keys.push("revision");
      const result = value.result;
      return hasExactKeys(value, [...keys, "result"]) && isPlainObject(result) && isWorkspaceEditSaved(result) &&
        (value.revision === undefined || value.revision === result.revision) &&
        (value.state === "saved" ? result.outcome !== "recovery_required" : result.outcome === "recovery_required");
    }
    default:
      return false;
  }
}

export function isResponseShape(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case "error":
      return typeof value.code === "string" && ERROR_CODES.has(value.code) &&
        typeof value.message === "string";
    case "hello_result":
      return typeof value.host_version === "string" &&
        typeof value.configured === "boolean" && stringOrNull(value.config_issue);
    case "config_result":
      return typeof value.revision === "string" && isConfig(value.config) &&
        stringOrNull(value.config_issue) && isAgentStatus(value.agent_status) &&
        stringOrNull(value.adapter_issue) && Array.isArray(value.adapter_warnings) &&
        value.adapter_warnings.length <= 256 && value.adapter_warnings.every(isAdapterWarning) &&
        isAdoptedState(value.adopted_state);
    case "config_updated":
      return typeof value.revision === "string" && isConfig(value.config);
    case "adapter_repair_loaded":
      return isMessage(value, ["revision", "original_toml"]) &&
        isBoundedString(value.revision, 128, 1) && isBoundedString(value.original_toml, 262144);
    case "task_folders_listed":
      return isMessage(value, ["revision", "folders"]) && isBoundedString(value.revision, 128, 1) &&
        isBoundedList(value.folders, 16, (folder) => {
          if (typeof folder !== "object" || folder === null) return false;
          const entry = folder as Record<string, unknown>;
          return hasExactKeys(entry, ["id", "path"]) && isBoundedString(entry.id, 128, 1) &&
            isBoundedString(entry.path, 4096, 1);
        });
    case "folder_chosen":
      return typeof value.path === "string" && typeof value.picker_token === "string";
    case "outbound_links_staged":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "observation_id", "stage_token", "reason"]) &&
        isLinkObservationId(value.observation_id) &&
        (value.stage_token === null ? value.reason === "delivery_gap" :
          typeof value.stage_token === "string" && /^[0-9]{3}:[a-f0-9-]{36}$/.test(value.stage_token) &&
          value.reason === null);
    case "outbound_links_recorded":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "observation_id", "outcome", "reason", "relative_path"]) &&
        isLinkObservationId(value.observation_id) &&
        ["persisted", "suppressed", "rejected", "retryable"].includes(String(value.outcome)) &&
        stringOrNull(value.reason) && stringOrNull(value.relative_path);
    case "outbound_links_drained":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "observation_id", "policy_revision", "pending"]) &&
        typeof value.pending === "boolean" &&
        (value.observation_id === null ? value.policy_revision === null :
          isLinkObservationId(value.observation_id) && isBoundedString(value.policy_revision, 128, 1));
    case "visit_recorded":
    case "activity_recorded":
    case "why_recorded":
      return typeof value.event_id === "string" &&
        ["persisted", "suppressed", "rejected", "retryable"].includes(String(value.outcome)) &&
        stringOrNull(value.reason) && stringOrNull(value.relative_path);
    case "batch_recorded":
      return typeof value.batch_id === "string" && typeof value.overflow_recorded === "boolean" &&
        Array.isArray(value.results) && value.results.length <= 64 &&
        value.results.every((result) => typeof result === "object" && result !== null &&
          typeof (result as Record<string, unknown>).event_id === "string" &&
          ["persisted", "suppressed", "rejected", "retryable"]
            .includes(String((result as Record<string, unknown>).outcome)) &&
          stringOrNull((result as Record<string, unknown>).reason) &&
          stringOrNull((result as Record<string, unknown>).relative_path));
    case "preserved_notes_listed":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "notes"]) &&
        isBoundedList(value.notes, 24, isPreservedNote);
    case "note_loaded":
      return typeof value.exists === "boolean" && typeof value.revision === "string" &&
        typeof value.title === "string" && typeof value.body === "string" &&
        isRecordKey(value.key) && Array.isArray(value.older_notes) &&
        value.older_notes.length <= 24 && value.older_notes.every(isOlderNote);
    case "evidence_saved":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "relative_path", "key", "canonical_url", "captured_at", "selection_sha256", "already_saved", "warnings"]) &&
        typeof value.relative_path === "string" && /^notes\/evidence\/[a-f0-9]{64}\.md$/.test(value.relative_path) &&
        isRecordKey(value.key) && isBoundedString(value.canonical_url, 8192, 1) &&
        isBoundedString(value.captured_at, 64, 1) && typeof value.selection_sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(value.selection_sha256) && typeof value.already_saved === "boolean" &&
        isBoundedList(value.warnings, 2, (warning) => isBoundedString(warning, 256));
    case "note_saved":
      return ["created", "replaced", "created_with_warning", "replaced_with_warning"]
        .includes(String(value.outcome)) &&
        typeof value.revision === "string" && typeof value.relative_path === "string" &&
        isRecordKey(value.key);
    case "task_note_saved":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "run_id", "already_saved"]) &&
        typeof value.run_id === "string" && typeof value.already_saved === "boolean";
    case "note_conflict":
      return typeof value.exists === "boolean" && typeof value.revision === "string" &&
        typeof value.title === "string" && typeof value.body === "string" &&
        isRecordKey(value.key) && ["stale", "key_changed"].includes(String(value.reason));
    case "artifact_result":
      return typeof value.recognized === "boolean" &&
        (value.artifact === null || isArtifact(value.artifact)) && hasSummary(value) &&
        (!Object.hasOwn(value, "summary_unavailable") ||
          (typeof value.summary_unavailable === "boolean" && (!value.summary_unavailable || value.summary === null))) &&
        isOptionalLinkedFrom(value, value.recognized === true ? value.artifact : null);
    case "artifact_list_result":
      return (!Object.hasOwn(value, "page") || isRecentPage(value.page)) &&
        Array.isArray(value.items) && value.items.length <= 32 &&
        value.items.every(isArtifactListItem) && Array.isArray(value.artifact_types) &&
        value.artifact_types.length <= 64 && isStringArray(value.artifact_types) &&
        typeof value.truncated === "boolean";
    case "stash_page_result": {
      const hasIssue = Object.hasOwn(value, "summary_issue");
      return hasExactKeys(value, [
        "type", "protocol_version", "request_id", "already_saved", "needs_summary", ...(hasIssue ? ["summary_issue"] : []),
      ]) && typeof value.already_saved === "boolean" && typeof value.needs_summary === "boolean" &&
        (!hasIssue || (value.needs_summary === false && isOneOf(value.summary_issue, STASH_SUMMARY_ISSUES)));
    }
    case "stash_completed":
      return hasExactKeys(value, ["type", "protocol_version", "request_id"]);
    case "stash_pin_set":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "pin"]) && isStashPin(value.pin);
    case "stash_reading_set":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "done", "reading_version"]) &&
        typeof value.done === "boolean" && isHexDigest(value.reading_version);
    case "stash_listed": {
      const hasOrder = Object.hasOwn(value, "pin_order");
      const hasSearch = Object.hasOwn(value, "search_progress");
      const progress = value.search_progress;
      if (!hasExactKeys(value, ["type", "protocol_version", "request_id", "items", "next",
        ...(hasOrder ? ["pin_order"] : []), ...(hasSearch ? ["search_progress"] : [])]) ||
        (hasOrder && !isHexDigest(value.pin_order)) || (hasSearch && !isStashSearchProgress(progress)) ||
        !isBoundedList(value.items, 20, isStashItem)) return false;
      const items = value.items as Array<{ id: string }>;
      return items.every((item) => Object.hasOwn(item, "pin") === hasOrder &&
        (hasSearch || !Object.hasOwn(item, "search_match"))) &&
        new Set(items.map((item) => item.id)).size === items.length &&
        (value.next === null || (isStashSearchProgress(progress) && progress.limited_by !== undefined
          ? isHexDigest(value.next) : items.length === 20 && value.next === items.at(-1)?.id));
    }
    case "explore_artifacts_result": {
      if (!hasExactKeys(value, ["type", "protocol_version", "request_id", "items", "facets", "total", "library_total", "page"]) ||
        !isBoundedList(value.items, 8, isExplorerArtifact) || !isExplorerFacets(value.facets) ||
        !explorerCount(value.total) || !explorerCount(value.library_total) || value.total > value.library_total ||
        !isRecentPage(value.page)) return false;
      const items = value.items as Array<{ artifact_id: string }>;
      const page = value.page as { offset: number; next_offset: number | null };
      const end = page.offset + items.length;
      return new Set(items.map((item) => item.artifact_id)).size === items.length && end <= value.total &&
        (page.next_offset === null ? end === value.total : page.next_offset === end && end < value.total);
    }
    case "artifact_context_result": {
      const optional = ["linked_from", "arrived_via"].filter((key) => Object.hasOwn(value, key));
      if (!hasExactKeys(value, ["type", "protocol_version", "request_id", "item", "connections", "truncated", ...optional]) ||
        (value.item !== null && !isExplorerArtifact(value.item)) ||
        !isBoundedList(value.connections, 8, isExplorerConnection) || typeof value.truncated !== "boolean" ||
        !isOptionalLinkedFrom(value, value.item) ||
        (Object.hasOwn(value, "arrived_via") &&
          (value.item === null || !isBoundedList(value.arrived_via, 5, isIncomingTrail)))) return false;
      const item = value.item as { artifact_id: string } | null;
      const connections = value.connections as Array<{ artifact: { artifact_id: string } }>;
      return item === null ? connections.length === 0 && !value.truncated :
        new Set(connections.map((connection) => connection.artifact.artifact_id)).size === connections.length &&
        connections.every((connection) => connection.artifact.artifact_id !== item.artifact_id);
    }
    case "worklog_result":
      return typeof value.start_date === "string" && typeof value.end_date === "string" &&
        typeof value.text === "string" && isUnsignedInteger(value.artifact_count);
    case "worklog_choices_result":
      return (!Object.hasOwn(value, "page") || isWorklogChoicesPage(value.page)) &&
        typeof value.start_date === "string" && typeof value.end_date === "string" &&
        Array.isArray(value.choices) && value.choices.length <= 200 && value.choices.every(isWorklogChoice) &&
        typeof value.truncated === "boolean" && typeof value.gaps_truncated === "boolean" &&
        Array.isArray(value.gaps) && value.gaps.length <= 32 && value.gaps.every(isOverflowMarker);
    case "worklog_focus_choices_result":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "start_date", "end_date",
        "focus_session_id", "sessions", "sessions_truncated", "selected_session", "name_changed",
        "choices", "truncated", "gaps", "gaps_truncated", ...(Object.hasOwn(value, "sessions_page") ? ["sessions_page"] : [])]) &&
        (!Object.hasOwn(value, "sessions_page") || isWorklogChoicesPage(value.sessions_page)) &&
        typeof value.start_date === "string" && typeof value.end_date === "string" &&
        (value.focus_session_id === null || typeof value.focus_session_id === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.focus_session_id)) &&
        Array.isArray(value.sessions) && value.sessions.length <= 64 && value.sessions.every(isFocusSession) &&
        new Set(value.sessions.map((session) => session.id)).size === value.sessions.length &&
        typeof value.sessions_truncated === "boolean" && typeof value.name_changed === "boolean" &&
        (value.selected_session === null || isFocusSession(value.selected_session) &&
          value.selected_session.id === value.focus_session_id) &&
        Array.isArray(value.choices) && value.choices.length <= 200 && value.choices.every(isWorklogChoice) &&
        (value.selected_session !== null || value.choices.length === 0) &&
        typeof value.truncated === "boolean" && typeof value.gaps_truncated === "boolean" &&
        Array.isArray(value.gaps) && value.gaps.length <= 32 && value.gaps.every(isOverflowMarker);
    case "worklog_reported":
      return typeof value.start_date === "string" && typeof value.end_date === "string" &&
        typeof value.text === "string" && isUnsignedInteger(value.artifact_count) &&
        typeof value.gaps_truncated === "boolean" && Array.isArray(value.gaps) && value.gaps.length <= 32 &&
        value.gaps.every(isOverflowMarker);
    case "artifacts_refreshed":
      return isUnsignedInteger(value.written) && isUnsignedInteger(value.unchanged) &&
        isUnsignedInteger(value.conflicts) && Array.isArray(value.conflict_paths) &&
        value.conflict_paths.length <= 64 && isStringArray(value.conflict_paths);
    case "harnesses_discovered":
      return Array.isArray(value.harnesses) && value.harnesses.length <= 2 &&
        value.harnesses.every(isHarnessFound);
    case "task_commands_listed":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "revision", "commands", "issue"]) &&
        isBoundedString(value.revision, 128, 1) &&
        (value.issue === null || isBoundedString(value.issue, 1024)) &&
        Array.isArray(value.commands) && value.commands.length <= 32 &&
        value.commands.every((command: unknown) => {
          if (typeof command !== "object" || command === null || Array.isArray(command)) return false;
          const entry = command as Record<string, unknown>;
          return hasExactKeys(entry, ["name", "description"]) &&
            typeof entry.name === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(entry.name) &&
            typeof entry.description === "string" && entry.description.length > 0 &&
            Array.from(entry.description).length <= 256;
        }) && new Set(value.commands.map((command: { name: string }) => command.name)).size === value.commands.length;
    case "task_command_settings":
      return isMessage(value, ["revision", "original_toml", "commands", "issue"]) &&
        isBoundedString(value.revision, 128, 1) && isBoundedString(value.original_toml, 262144) &&
        (value.issue === null || isBoundedString(value.issue, 1024)) &&
        Array.isArray(value.commands) && value.commands.length <= 32 && value.commands.every((command: unknown) =>
          isPlainObject(command) && hasExactKeys(command, ["name", "description", "prompt"]) &&
          isBoundedString(command.name, 32) && typeof command.description === "string" &&
          Array.from(command.description).length <= 256 && typeof command.prompt === "string" &&
          Array.from(command.prompt).length <= 4096);
    case "run_started":
      return isRunView(value.run) && typeof value.existing === "boolean";
    case "auto_summary_skipped":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "reason"]) &&
        typeof value.reason === "string" &&
        ["disabled", "not_set_up", "not_an_artifact", "already_summarized"].includes(value.reason);
    case "run_fetched":
      return isRunView(value.run) && typeof value.stream_text === "string" &&
        isUnsignedInteger(value.next_offset) && typeof value.more === "boolean";
    case "runs_listed":
      return Array.isArray(value.runs) && value.runs.length <= 20 && value.runs.every(isRunView) &&
        (value.more === undefined || typeof value.more === "boolean");
    case "run_updated":
      return isRunView(value.run);
    case "path_opened":
      return true;
    case "summary_opened":
      return typeof value.relative_path === "string";
    case "knowledge_search_status": {
      const keys = ["type", "protocol_version", "request_id", "revision", "url"];
      if (value.sample_title !== undefined) keys.push("sample_title");
      return hasExactKeys(value, keys) && isBoundedString(value.revision, 64, 1) &&
        (value.url === null || isBoundedString(value.url, 2048, 1)) &&
        (value.sample_title === undefined || boundedScalars(value.sample_title, 240, 1));
    }
    case "knowledge_search_results": {
      const keys = ["type", "protocol_version", "request_id", "items", "limited"];
      const hasScan = value.scan_id !== undefined;
      if (hasScan) keys.push("scan_id");
      return hasExactKeys(value, keys) && (!hasScan || isBoundedString(value.scan_id, 36, 36)) &&
        typeof value.limited === "boolean" && isBoundedList(value.items, 50, (hit) => {
          if (!isPlainObject(hit)) return false;
          const hitKeys = ["title", "snippet", "url"];
          if (hit.id !== undefined) {
            if (!hasScan || !isUnsignedInteger(hit.id) || Number(hit.id) >= 50) return false;
            hitKeys.push("id");
          }
          return hasExactKeys(hit, hitKeys) && boundedScalars(hit.title, 240, 1) &&
            boundedScalars(hit.snippet, 800) && (hit.url === null || isBoundedString(hit.url, 2048, 1));
        });
    }
    case "document_workspace_batch": {
      const keys = ["type", "protocol_version", "request_id", "scan_id", "items", "checked", "skipped",
        "complete", "limited", "knowledge_unavailable", "summaries_unavailable"];
      if (value.captures_unavailable !== undefined) keys.push("captures_unavailable");
      return hasExactKeys(value, keys) &&
        isBoundedString(value.scan_id, 36, 36) && explorerCount(value.checked) && explorerCount(value.skipped) &&
        ["complete", "limited", "knowledge_unavailable", "summaries_unavailable"].every((key) => typeof value[key] === "boolean") &&
        (value.captures_unavailable === undefined || typeof value.captures_unavailable === "boolean") &&
        (!value.limited || value.complete === true) &&
        isBoundedList(value.items, 16, isWorkspaceHit);
    }
    case "workspace_document": {
      const keys = ["type", "protocol_version", "request_id", "body", "source_url", "truncated"];
      if (value.keep_token !== undefined) keys.push("keep_token");
      if (value.pin_token !== undefined) keys.push("pin_token");
      if (value.editable !== undefined) keys.push("editable");
      return hasExactKeys(value, keys) && isWorkspacePreview(value) &&
        (value.keep_token === undefined || isShortlistId(value.keep_token)) &&
        (value.pin_token === undefined || isShortlistId(value.pin_token)) &&
        (value.editable === undefined || typeof value.editable === "boolean");
    }
    case "workspace_shortlist":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "items"]) &&
        isBoundedList(value.items, 32, isShortlistEntry);
    case "workspace_shortlist_document":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "entry", "body", "source_url", "truncated"]) &&
        isShortlistEntry(value.entry) && (value.entry.state === "ready"
          ? isWorkspacePreview(value)
          : value.body === null && value.source_url === null && value.truncated === false);
    case "workspace_document_kept":
    case "workspace_shortlist_removed":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "id"]) && isShortlistId(value.id);
    case "workspace_view_pins_cleared":
      return hasExactKeys(value, [...MESSAGE_KEYS, "view_id"]) && isShortlistId(value.view_id);
    case "workspace_edit_canceled":
      return hasExactKeys(value, MESSAGE_KEYS);
    case "workspace_edit_opened":
      return hasExactKeys(value, [...MESSAGE_KEYS, "edit_token", "revision", "text"]) &&
        isShortlistId(value.edit_token) && isHexDigest(value.revision) && isBoundedString(value.text, 262144);
    case "workspace_edit_saved":
      return isWorkspaceEditSaved(value);
    case "workspace_edit_status":
      return isWorkspaceEditStatus(value);
    case "summary_read":
      return hasExactKeys(value, ["type", "protocol_version", "request_id", "source_url", "title", "body"]) &&
        isBoundedString(value.source_url, 8192, 1) &&
        typeof value.title === "string" && typeof value.body === "string";
    case "agent_env_listed":
      return Array.isArray(value.names) && value.names.length <= 64 &&
        isStringArray(value.names) && stringOrNull(value.problem);
    case "site_drafted":
      return isSiteDrafted(value);
    case "capture_site_checked":
      return isMessage(value, ["revision"]);
    case "site_restore_loaded":
      return isMessage(value, ["revision", "origin", "adapters"]) && isBoundedString(value.origin, 2048, 1) &&
        isAdapterDocument(value.adapters) &&
        (value.adapters as { format: number }).format === 1 &&
        (value.adapters as { artifacts: unknown[] }).artifacts.length <= 64;
    case "site_draft_checked":
      return isSiteDraftChecked(value);
    default:
      return false;
  }
}

function isRecentPage(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const page = value as Record<string, unknown>;
  const offset = (n: unknown): boolean => isUnsignedInteger(n) && (n as number) <= 0xffffffff;
  return hasExactKeys(page, ["snapshot", "offset", "next_offset"]) &&
    typeof page.snapshot === "string" && /^[a-f0-9]{64}$/.test(page.snapshot) && offset(page.offset) &&
    (page.next_offset === null || (offset(page.next_offset) && (page.next_offset as number) > 0));
}

function isWorklogChoicesPage(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const page = value as Record<string, unknown>;
  const offset = (value: unknown): boolean => isUnsignedInteger(value) && (value as number) <= 0xffffffff;
  return hasExactKeys(page, ["snapshot", "offset", "next_offset", "omitted"]) &&
    typeof page.snapshot === "string" && /^[a-f0-9]{64}$/.test(page.snapshot) && offset(page.offset) &&
    (page.next_offset === null || offset(page.next_offset) && (page.next_offset as number) > 0) &&
    typeof page.omitted === "boolean";
}

function isWorklogChoice(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return hasExactKeys(row, ["artifact_id", "local_date", "text", "url"]) &&
    typeof row.artifact_id === "string" && row.artifact_id.length > 0 && row.artifact_id.length <= 2048 &&
    typeof row.local_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.local_date) &&
    typeof row.text === "string" && row.text.length <= 8192 &&
    typeof row.url === "string" && row.url.length > 0 && row.url.length <= 8192;
}
