import assert from "node:assert/strict";
import test from "node:test";
import {
  createDocumentView, documentSearchPhrase, documentViewName, listDocumentViews, removeDocumentView,
  saveDocumentView, updateDocumentView, withExistingDocumentView,
} from "../dist/document-views.js";

const legacyId = "00000000-0000-4000-8000-000000000001";
const storageKey = (id) => `document-view:${id}`;

function storage(t, initial = {}) {
  const entries = { ...initial };
  globalThis.chrome = { storage: { local: {
    async get(key) {
      return structuredClone(key === null ? entries : key in entries ? { [key]: entries[key] } : {});
    },
    async set(values) { Object.assign(entries, structuredClone(values)); },
    async remove(key) { delete entries[key]; },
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
  assert.deepEqual(entries[storageKey(legacyId)], { query: phrase, label: "Pilot status", sort: "title-desc" });
  const edited = await updateDocumentView(legacyId, { query: '"Fixture relay" decisions' });
  assert.deepEqual(edited.view, { ...named.view, query: '"Fixture relay" decisions' });
  const unnamed = await updateDocumentView(legacyId, { label: " " });
  assert.equal(documentViewName(unnamed.view), unnamed.view.query);
  assert.equal("label" in unnamed.view, false);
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

  const agenda = await createDocumentView("Fixture agenda");
  const before = structuredClone(entries);
  const attempt = await updateDocumentView(agenda.view.id, { query: "fixture RELAY", label: "Agenda" });
  assert.deepEqual(attempt, { view: first.view, duplicate: true });
  assert.deepEqual(entries, before);
});

test("deletion waits for checked pin cleanup and fences later mutations of that View", async (t) => {
  const entries = storage(t, { [storageKey(legacyId)]: "Fixture relay" });
  await assert.rejects(removeDocumentView(legacyId, async () => { throw new Error("Cleanup unavailable"); }), /Cleanup unavailable/);
  assert.equal(entries[storageKey(legacyId)], "Fixture relay");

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
  assert.deepEqual(await listDocumentViews(), []);
});
