import assert from "node:assert/strict";
import test from "node:test";
import { isResponseShape } from "../dist/protocol-shape.js";

const envelope = { protocol_version: 8, request_id: "shortlist-fixture" };
const id = "00000000-0000-4000-8000-000000000001";
const preview = { body: "# Fixture", source_url: null, truncated: false };
const ready = { id, state: "ready", title: "Fixture document", kind: "knowledge" };
const unavailable = { id, state: "unavailable" };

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
