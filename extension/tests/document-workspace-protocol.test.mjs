import assert from "node:assert/strict";
import test from "node:test";
import { isResponseShape } from "../dist/protocol-shape.js";

const envelope = { protocol_version: 8, request_id: "shortlist-fixture" };
const id = "00000000-0000-4000-8000-000000000001";
const preview = { body: "# Fixture", source_url: null, truncated: false };
const ready = { id, state: "ready", title: "Fixture document", kind: "knowledge" };
const unavailable = { id, state: "unavailable" };
const revision = "a".repeat(64);
const documentKey = "b".repeat(64);

test("API search results accept scoped IDs and exclude filesystem paths", () => {
  const hit = { title: "Fixture note", snippet: "An excerpt.", url: null };
  const results = { ...envelope, type: "knowledge_search_results", limited: false, items: [hit] };
  const withId = { ...results, scan_id: id, items: [{ ...hit, id: 0 }] };
  assert.equal(isResponseShape(results), true);
  assert.equal(isResponseShape(withId), true);
  assert.equal(isResponseShape({ ...results, items: withId.items }), false);
  assert.equal(isResponseShape({ ...withId, items: [{ ...hit, id: 50 }] }), false);
  assert.equal(isResponseShape({ ...withId, items: [{ ...withId.items[0], path: "fixture.md" }] }), false);
});

test("ordinary Workspace previews still allow an omitted Keep proof", () => {
  const document = { ...envelope, type: "workspace_document", ...preview };
  assert.equal(isResponseShape(document), true);
  assert.equal(isResponseShape({ ...document, keep_token: id }), true);
  assert.equal(isResponseShape({ ...document, keep_token: null }), false);
  assert.equal(isResponseShape({ ...document, keep_token: id, pin_token: id, editable: true }), true);
  assert.equal(isResponseShape({ ...document, pin_token: "persistent-locator" }), false);
  assert.equal(isResponseShape({ ...document, editable: "true" }), false);
});

test("Shortlist rows disclose details only for ready references", () => {
  const list = (items) => ({ ...envelope, type: "workspace_shortlist", items });
  assert.equal(isResponseShape(list([ready, { ...unavailable, state: "changed" }])), true);
  assert.equal(isResponseShape(list([{ ...unavailable, title: "Stale fixture title" }])), false);
  assert.equal(isResponseShape(list([{ ...ready, document_key: documentKey, location: "fixture.md" }])), true);
  assert.equal(isResponseShape(list([{ ...unavailable, document_key: documentKey, location: "fixture.md" }])), false);
  assert.equal(isResponseShape(list([{ ...ready, kind: undefined }])), false);
  assert.equal(isResponseShape(list(Array(33).fill(ready))), false);
});

test("Shortlist reopening withholds previews for unavailable references", () => {
  const document = { ...envelope, type: "workspace_shortlist_document", entry: unavailable, body: null, source_url: null, truncated: false };
  assert.equal(isResponseShape(document), true);
  assert.equal(isResponseShape({ ...document, body: "# Stale contents" }), false);
  assert.equal(isResponseShape({ ...document, source_url: "https://docs.example.test/fixture" }), false);
  assert.equal(isResponseShape({ ...document, entry: ready, ...preview }), true);
});

test("loaded Workspace rows carry optional checked keys and View pin clearing names its View", () => {
  const batch = {
    ...envelope, type: "document_workspace_batch", scan_id: id, checked: 1, skipped: 0,
    complete: true, limited: false, knowledge_unavailable: false, summaries_unavailable: false,
  };
  const hit = { id: 0, kind: "knowledge", title: "Fixture", path: "fixture.md", snippet: "" };
  assert.equal(isResponseShape({ ...batch, items: [hit] }), true);
  assert.equal(isResponseShape({ ...batch, items: [{ ...hit, document_key: documentKey }] }), true);
  assert.equal(isResponseShape({ ...batch, items: [{ ...hit, document_key: "fixture.md" }] }), false);
  const capture = { ...hit, kind: "capture" };
  assert.equal(isResponseShape({ ...batch, captures_unavailable: false, items: [capture] }), true);
  assert.equal(isResponseShape({ ...batch, captures_unavailable: "false", items: [] }), false);
  assert.equal(isResponseShape({ ...envelope, type: "workspace_shortlist", items: [{ ...ready, kind: "capture" }] }), false);
  const cleared = { ...envelope, type: "workspace_view_pins_cleared", view_id: id };
  assert.equal(isResponseShape(cleared), true);
  assert.equal(isResponseShape({ ...cleared, view_id: "not-a-view" }), false);
});

test("the editor accepts the bounded full source and checks successful and recovery receipts", () => {
  const opened = { ...envelope, type: "workspace_edit_opened", edit_token: id, revision, text: "# Raw source\r\n" };
  const saved = {
    ...envelope, type: "workspace_edit_saved", outcome: "saved", revision, title: "Fixture", body: "# Edited",
    truncated: false, document_key: documentKey, pins_updated: true,
  };
  const recovery = {
    ...envelope, type: "workspace_edit_saved", outcome: "recovery_required", revision,
    recovery_path: "fixtures/.brauser-recovery-example",
  };
  const status = { ...envelope, type: "workspace_edit_status" };
  assert.equal(isResponseShape(opened), true);
  assert.equal(isResponseShape({ ...opened, text: "a".repeat(262145) }), false);
  assert.equal(isResponseShape({ ...opened, revision: "not-a-revision" }), false);
  assert.equal(isResponseShape(saved), true);
  assert.equal(isResponseShape({ ...saved, text: "Unexpected complete source" }), false);
  assert.equal(isResponseShape(recovery), true);
  assert.equal(isResponseShape({ ...recovery, body: "Unexpected reader body" }), false);
  assert.equal(isResponseShape({ ...status, state: "saved", revision, result: saved }), true);
  assert.equal(isResponseShape({ ...status, state: "saved", revision: documentKey, result: saved }), false);
  assert.equal(isResponseShape({ ...status, state: "saved", result: recovery }), false);
  assert.equal(isResponseShape({ ...status, state: "recovery_required", result: recovery }), true);
  assert.equal(isResponseShape({ ...status, state: "recovery_required" }), false);
  assert.equal(isResponseShape({ ...status, state: "changed", revision, text: "Checked source" }), true);
  assert.equal(isResponseShape({ ...status, state: "unavailable" }), true);
  assert.equal(isResponseShape({ ...status, state: "unavailable", revision, text: "Revoked source" }), false);
  assert.equal(isResponseShape({ ...envelope, type: "workspace_edit_canceled" }), true);
});
