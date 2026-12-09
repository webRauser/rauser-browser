import assert from "node:assert/strict";
import test from "node:test";
import { isResponseShape } from "../dist/protocol-shape.js";

const envelope = { protocol_version: 8, request_id: "shortlist-fixture" };
const id = "00000000-0000-4000-8000-000000000001";
const preview = { body: "# Fixture", source_url: null, truncated: false };
const ready = { id, state: "ready", title: "Fixture document", kind: "knowledge" };
const unavailable = { id, state: "unavailable" };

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
});

test("Shortlist rows disclose details only for ready references", () => {
  const list = (items) => ({ ...envelope, type: "workspace_shortlist", items });
  assert.equal(isResponseShape(list([ready, { ...unavailable, state: "changed" }])), true);
  assert.equal(isResponseShape(list([{ ...unavailable, title: "Stale fixture title" }])), false);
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
