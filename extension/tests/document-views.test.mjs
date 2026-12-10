import assert from "node:assert/strict";
import test from "node:test";
import {
  changedDocumentViews, createDocumentView, documentSearchPhrase, documentViewName, listDocumentViews, removeDocumentView,
  saveDocumentView, updateDocumentView, withExistingDocumentView,
} from "../dist/document-views.js";

const legacyId = "00000000-0000-4000-8000-000000000001";
const earlyId = "00000000-0000-4000-8000-000000000002";
const storageKey = (id) => `document-view:${id}`;
const metadataKey = (id) => `document-view-metadata:${id}`;

// The previous reader discovers Views only through string values at its original prefix.
function legacyPhrases(entries) {
  return Object.fromEntries(Object.entries(entries)
    .filter(([key, value]) => /^document-view:[a-f0-9-]{36}$/.test(key) && typeof value === "string")
    .map(([key, value]) => [key.slice("document-view:".length), value.trim()]));
}

function storage(t, initial = {}) {
  const entries = { ...initial };
  globalThis.chrome = { storage: { local: {
    async get(keys) {
      if (keys === null) return structuredClone(entries);
      const requested = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(requested.filter((key) => Object.hasOwn(entries, key))
        .map((key) => [key, structuredClone(entries[key])]));
    },
    async set(values) { Object.assign(entries, structuredClone(values)); },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete entries[key];
    },
  } } };
  t.after(() => { delete globalThis.chrome; });
  return entries;
}

test("a legacy View keeps its ID and exact phrase when named or sorted", async (t) => {
  const phrase = '"Fixture relay" status';
  const entries = storage(t, { [storageKey(legacyId)]: `  ${phrase}  `, [storageKey("invalid-id")]: "Ignore me" });
  assert.deepEqual(await listDocumentViews(), [{ id: legacyId, query: phrase, sort: "source" }]);
  assert.equal(documentSearchPhrase(`  ${phrase}  `), phrase);
  assert.throws(() => documentSearchPhrase("fixture\u2028relay"), /search phrase/);
  assert.throws(() => documentSearchPhrase("🛰".repeat(257)), /search phrase/);

  const named = await updateDocumentView(legacyId, { label: "  Pilot status  ", sort: "title-desc" });
  assert.equal(named.duplicate, false);
  assert.equal(documentViewName(named.view), "Pilot status");
  assert.deepEqual(legacyPhrases(entries), { [legacyId]: phrase });
  assert.deepEqual(entries[metadataKey(legacyId)], { label: "Pilot status", sort: "title-desc" });
  const edited = await updateDocumentView(legacyId, { query: '"Fixture relay" decisions' });
  assert.deepEqual(edited.view, { ...named.view, query: '"Fixture relay" decisions' });
  assert.deepEqual(legacyPhrases(entries), { [legacyId]: edited.view.query });
  const unnamed = await updateDocumentView(legacyId, { label: " " });
  assert.equal(documentViewName(unnamed.view), unnamed.view.query);
  assert.equal("label" in unnamed.view, false);
  assert.deepEqual(await listDocumentViews(), [unnamed.view]);
});

test("early combined records stay visible and are rewritten as a phrase and metadata on update", async (t) => {
  const early = { query: "Fixture overview", label: "Alpha view", sort: "title-asc" };
  const legacy = { query: "Fixture notes", label: "Beta view", sort: "title-desc" };
  const { query, ...metadata } = legacy;
  const entries = storage(t, {
    [storageKey(earlyId)]: early,
    [storageKey(legacyId)]: query,
    [metadataKey(legacyId)]: metadata,
  });
  assert.deepEqual(await listDocumentViews(), [{ id: earlyId, ...early }, { id: legacyId, ...legacy }]);

  await updateDocumentView(earlyId, { label: "Gamma view" });
  assert.deepEqual(legacyPhrases(entries), { [earlyId]: early.query, [legacyId]: legacy.query });
  assert.deepEqual(await listDocumentViews(), [
    { id: legacyId, ...legacy }, { id: earlyId, ...early, label: "Gamma view" },
  ]);
  assert.equal(changedDocumentViews({ [metadataKey(earlyId)]: {} }, "local"), true);
  assert.equal(changedDocumentViews({ [metadataKey(earlyId)]: {} }, "session"), false);
});

test("duplicate create and phrase edit offer the saved View without modifying either definition", async (t) => {
  const entries = storage(t);
  const [first, second] = await Promise.all([
    createDocumentView("Fixture relay", "Pilot"),
    createDocumentView("  FIXTURE RELAY ", "Another label"),
  ]);
  assert.equal(first.duplicate, false);
  assert.deepEqual(second, { view: first.view, duplicate: true });
  assert.deepEqual(await saveDocumentView("fixture relay"), first.view);
  assert.deepEqual(legacyPhrases(entries), { [first.view.id]: "Fixture relay" });

  const agenda = await createDocumentView("Fixture agenda");
  const before = structuredClone(entries);
  const attempt = await updateDocumentView(agenda.view.id, { query: "fixture RELAY", label: "Agenda" });
  assert.deepEqual(attempt, { view: first.view, duplicate: true });
  assert.deepEqual(entries, before);
});

test("deletion waits for checked pin cleanup and fences later mutations of that View", async (t) => {
  const initial = { [storageKey(legacyId)]: "Fixture relay", [metadataKey(legacyId)]: { label: "Relay", sort: "title-asc" } };
  const entries = storage(t, initial);
  await assert.rejects(removeDocumentView(legacyId, async () => { throw new Error("Cleanup unavailable"); }), /Cleanup unavailable/);
  assert.deepEqual(entries, initial);

  const started = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const removal = removeDocumentView(legacyId, async () => {
    started.resolve();
    await cleaned.promise;
  });
  await started.promise;
  const pin = assert.rejects(withExistingDocumentView(legacyId, async () => assert.fail("View was removed")), /View isn’t available/);
  cleaned.resolve();
  await removal;
  await pin;
  assert.deepEqual(entries, {});
  assert.deepEqual(await listDocumentViews(), []);
});
