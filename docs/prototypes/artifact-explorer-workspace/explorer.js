const get = (id) => document.getElementById(id);
const projectSelect = get("project");
const featureSelect = get("feature");
const queryInput = get("query");
const sourceSelect = get("source");
const associationSelect = get("association");
const sortSelect = get("sort");
const documentList = get("documents");
const preview = get("preview");
const previewTitle = get("preview-title");
const previewScroll = preview.querySelector(".preview-scroll");
const companion = get("companion");
const filterPopover = get("filters");
const desktop = matchMedia("(min-width: 1080px)");
const number = new Intl.NumberFormat(document.documentElement.lang);
const shortDate = new Intl.DateTimeFormat(document.documentElement.lang, { month: "short", day: "numeric", timeZone: "UTC" });
const fullDate = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: "long", timeZone: "UTC" });
const byTitle = new Intl.Collator(document.documentElement.lang, { sensitivity: "base", numeric: true });
const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
const sampleDate = Date.parse("2026-11-24");
const pinLimit = 3;
const coverageLabels = {
  whole: "Whole Artifact Read", partial: "Partial Capture", viewer: "Viewer Only", unknown: "Reading Coverage Unknown", none: "No Saved Summary"
};

let results = [];
let filterTimer;
let record = null;
let sequence = [];
let returnFocus;
let linkTrail = [];
let lastViewed = null;
let sampleSourceScroll = null;
let leanCompanion = false;
let sortPreference = "";
let tabOrigin = true;
let explicitPanelPreference = null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function optionList(select, options, desired) {
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  if (options.some(([value]) => value === desired)) select.value = desired;
}

function loadPins() {
  try {
    const saved = sessionStorage.getItem("brauser-sample-pins");
    if (saved !== null) {
      const ids = JSON.parse(saved);
      if (Array.isArray(ids)) return new Set(ids.filter((id) => artifactById.has(id)).slice(0, pinLimit));
    }
  } catch {
    // A file URL or browser preference can disable storage. Keep this session's state in memory.
  }
  return new Set(["NOTE-304", "NOTE-298"]);
}

const pins = loadPins();

function savePins() {
  try {
    sessionStorage.setItem("brauser-sample-pins", JSON.stringify([...pins]));
  } catch {
    // The sample works without browser storage.
  }
}

function selectedProject() {
  return projects.find((project) => project.id === projectSelect.value);
}

function changeFeatures(desired = "") {
  optionList(featureSelect, [["", "All Features"], ...(selectedProject()?.features ?? [])], desired);
  featureSelect.disabled = !selectedProject();
}

function setFromUrl() {
  const params = new URLSearchParams(location.search);
  const project = params.get("project") ?? "aurora";
  const feature = params.get("feature") ?? (project === "aurora" ? "offline" : "");
  optionList(projectSelect, [["", "All Projects"], ...projects.map(({ id, label }) => [id, label])], project);
  changeFeatures(feature);
  queryInput.value = (params.get("q") ?? "").slice(0, 160);
  optionList(sourceSelect, [["", "All Sources"], ...Object.entries(sources).map(([id, source]) => [id, source.label])], params.get("source"));
  associationSelect.value = ["confirmed", "inferred"].includes(params.get("association")) ? params.get("association") : "";
  sortPreference = ["recent", "title", "best"].includes(params.get("sort")) ? params.get("sort") : "";
  leanCompanion = params.get("companion") === "lean";
  const panel = params.get("panel");
  explicitPanelPreference = panel === null ? null : panel === "open";
  return params.get("preview");
}

function syncUrl() {
  const params = new URLSearchParams({ project: projectSelect.value, feature: featureSelect.value });
  if (queryInput.value.trim()) params.set("q", queryInput.value.trim());
  if (sourceSelect.value) params.set("source", sourceSelect.value);
  if (associationSelect.value) params.set("association", associationSelect.value);
  if (sortPreference) params.set("sort", sortPreference);
  if (leanCompanion) params.set("companion", "lean");
  if (explicitPanelPreference !== null) params.set("panel", explicitPanelPreference ? "open" : "closed");
  if (record) params.set("preview", record.id);
  try {
    history.replaceState(null, "", "?" + params.toString() + location.hash);
  } catch {
    // Some file URL policies disallow changing the query. Local interactions still work.
  }
}

function keywords() {
  return [...new Set(queryInput.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean))];
}

function highlight(node, value, terms) {
  if (!terms.length) {
    node.textContent = value;
    return;
  }
  const spans = [];
  const matchingText = value.toLocaleLowerCase();
  for (const term of terms) {
    let start = matchingText.indexOf(term);
    while (start !== -1) {
      spans.push([start, start + term.length]);
      start = matchingText.indexOf(term, start + term.length);
    }
  }
  spans.sort(([a], [b]) => a - b);
  const merged = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let cursor = 0;
  for (const [start, end] of merged) {
    node.append(value.slice(cursor, start), element("mark", "", value.slice(start, end)));
    cursor = end;
  }
  node.append(value.slice(cursor));
}

function documentRow(artifact, terms) {
  const item = element("li", "document-row");
  const button = element("button", "doc-title row-opener");
  button.type = "button";
  button.dataset.record = artifact.id;
  button.setAttribute("aria-haspopup", "dialog");
  highlight(button, artifact.title, terms);

  const body = element("span", "doc-body");
  const excerpt = element("span", "doc-excerpt");
  const keyMatch = terms.find((term) => [artifact.qualified, artifact.key].some((key) => key?.toLocaleLowerCase().includes(term)));
  const shownKey = artifact.qualified?.toLocaleLowerCase() === keyMatch ? artifact.qualified : artifact.key;
  highlight(excerpt, (keyMatch ? shownKey + " · " : "") + artifact.excerpt, terms);
  body.append(button, excerpt);

  const icon = element("span", "file-icon " + sources[artifact.source].mark);
  icon.setAttribute("aria-hidden", "true");
  const label = element("span", "document-label");
  label.append(icon, body);

  const source = element("span", "doc-source");
  const sourceName = element("span", "", sources[artifact.source].label);
  const kind = element("span", "doc-kind" + (artifact.tenant ? " qualified-source" : ""),
    artifact.tenant ? artifact.tenant + " · " + artifact.kind : artifact.kind);
  source.append(sourceName, kind);

  const association = element("span", "association " + artifact.association);
  if (artifact.association === "confirmed") association.textContent = "Confirmed";
  else association.textContent = "Inferred";

  const status = element("span", "doc-status");
  status.append(association);
  if (["partial", "viewer", "none"].includes(artifact.coverage)) {
    status.append(element("span", "doc-coverage", coverageLabels[artifact.coverage]));
  }
  const date = element("time", "doc-date", shortDate.format(new Date(artifact.recorded)));
  date.dateTime = artifact.recorded;

  const openIcon = element("span", "open-icon", "›");
  openIcon.setAttribute("aria-hidden", "true");
  button.addEventListener("click", () => openPreview(artifact, button));
  item.append(label, source, status, date, openIcon, element("span", "visually-hidden",
    `${artifact.kind} from ${sources[artifact.source].label}${artifact.tenant ? ", " + artifact.tenant : ""}. ${artifact.association === "confirmed" ? "Confirmed" : "Inferred"} association. ${coverageLabels[artifact.coverage]}. ${artifact.excerpt} Last recorded ${fullDate.format(new Date(artifact.recorded))}.`
  ));
  item.lastElementChild.id = "description-" + artifact.id;
  button.setAttribute("aria-describedby", item.lastElementChild.id);
  return item;
}

function renderResults() {
  clearTimeout(filterTimer);
  const terms = keywords();
  const scope = artifacts.filter((item) =>
    (!projectSelect.value || item.project === projectSelect.value) &&
    (!featureSelect.value || item.feature === featureSelect.value)
  );
  results = scope.filter((item) => {
    const searchable = [item.title, item.excerpt, item.key, item.qualified, item.kind, item.tenant, sources[item.source].label].join(" ").toLocaleLowerCase();
    return (!sourceSelect.value || item.source === sourceSelect.value) &&
      (!associationSelect.value || item.association === associationSelect.value) &&
      terms.every((term) => searchable.includes(term));
  });

  const query = terms.join(" ");
  const intent = query || featureSelect.selectedOptions[0]?.textContent.toLocaleLowerCase();
  const canRank = Boolean(query || featureSelect.value);
  get("best-sort").hidden = !canRank;
  const sort = canRank ? sortPreference || "best" : sortPreference === "title" ? "title" : "recent";
  sortSelect.value = sort;
  function relevance(artifact) {
    const title = artifact.title.toLocaleLowerCase();
    if (artifact.qualified?.toLocaleLowerCase() === query) return 110;
    if (artifact.key.toLocaleLowerCase() === query) return 100;
    if (title === intent) return 90;
    if (title.includes(intent)) return 45;
    return terms.filter((term) => title.includes(term)).length * 8;
  }
  results.sort((a, b) => {
    if (sort === "title") return byTitle.compare(a.title, b.title);
    if (sort === "best") {
      const difference = relevance(b) - relevance(a);
      if (difference) return difference;
    }
    return b.recorded.localeCompare(a.recorded) || byTitle.compare(a.title, b.title);
  });

  documentList.replaceChildren(...results.map((item) => documentRow(item, terms)));
  get("results-body").inert = false;
  get("results-body").setAttribute("aria-busy", "false");
  get("count").textContent = number.format(results.length) + (results.length === 1 ? " result" : " results");
  const keyResults = results.filter((item) => item.key.toLocaleLowerCase() === query);
  get("key-disambiguation").textContent = keyResults.length > 1
    ? "This key matches " + number.format(keyResults.length) + " sources. Choose the source below."
    : "";
  get("key-disambiguation").hidden = keyResults.length < 2;
  get("empty").hidden = results.length > 0;
  if (!results.length) {
    get("empty-heading").textContent = scope.length ? "No Matching Artifacts" : "No Captures in This Scope";
    get("empty-detail").textContent = scope.length
      ? "Clear filters or try a different search."
      : "Choose a different project or feature to browse the sample.";
    get("clear-query").hidden = !scope.length;
  }
  const count = Number(Boolean(sourceSelect.value)) + Number(Boolean(associationSelect.value));
  get("filter-count").hidden = count === 0;
  get("filter-count").textContent = count ? " (" + number.format(count) + ")" : "";
  get("reset-filters").disabled = count === 0;
  renderPanelContext();
  syncUrl();
}

function pendingSearch() {
  clearTimeout(filterTimer);
  get("results-body").inert = true;
  get("results-body").setAttribute("aria-busy", "true");
  // Retain the previous list during debounce so pending input does not announce an empty library.
  get("count").textContent = "Searching…";
  get("key-disambiguation").hidden = true;
  renderPanelSelection();
  filterTimer = setTimeout(renderResults, 180);
}

function resetFilters() {
  sourceSelect.value = "";
  associationSelect.value = "";
  renderResults();
}

function positionFilters() {
  const bounds = get("filter-button").getBoundingClientRect();
  const viewportWidth = document.body.clientWidth;
  const width = Math.min(260, viewportWidth - 16);
  const right = Math.max(8, Math.min(Math.round(viewportWidth - bounds.right), viewportWidth - width - 8));
  const above = Math.round(bounds.top - 12);
  const below = Math.round(window.innerHeight - bounds.bottom - 12);
  const opensBelow = below >= 248 || below >= above;
  filterPopover.style.setProperty("--filter-top", opensBelow ? Math.round(bounds.bottom + 6) + "px" : "auto");
  filterPopover.style.setProperty("--filter-bottom", opensBelow ? "auto" : Math.round(window.innerHeight - bounds.top + 6) + "px");
  filterPopover.style.setProperty("--filter-right", right + "px");
  filterPopover.style.setProperty("--filter-width", width + "px");
  filterPopover.style.setProperty("--filter-space", Math.max(32, opensBelow ? below : above) + "px");
}

function setPanel() {
  const enabled = explicitPanelPreference ?? desktop.matches;
  companion.hidden = !enabled;
  get("toggle-panel").setAttribute("aria-expanded", String(enabled));
  document.documentElement.classList.toggle("panel-open", enabled);
}

function togglePanel(open, moveFocus = true) {
  explicitPanelPreference = open;
  setPanel();
  syncUrl();
  if (!moveFocus) return;
  if (open && !desktop.matches) get("companion-heading").focus();
  if (!open) get("toggle-panel").focus();
}

function renderPanelSelection() {
  const selection = record ?? lastViewed;
  const activity = record ? (sampleSourceScroll === null ? "Reading" : "Sample Source") : "Last Viewed";
  const position = record ? get("preview-position").textContent : "";
  const pending = get("results-body").inert;
  get("panel-preview").disabled = pending;
  get("lean-preview").disabled = pending;
  get("pins").inert = pending;
  get("panel-selection").hidden = selection === null;
  if (selection) {
    const index = results.indexOf(selection);
    const lastPosition = index === -1
      ? "Outside Current Results"
      : number.format(index + 1) + " of " + number.format(results.length) + " Results";
    get("panel-position").textContent = activity + " · " + (position || lastPosition);
    get("panel-selected-title").textContent = selection.title;
  }
  get("lean-heading").textContent = activity;
  get("lean-title").textContent = selection?.title ?? "Choose an artifact in Explorer.";
  get("lean-position").hidden = !record;
  get("lean-position").textContent = position;
  get("lean-preview").hidden = selection === null;
}

function renderPanelContext() {
  const project = selectedProject()?.label ?? "All Projects";
  const feature = featureSelect.value ? featureSelect.selectedOptions[0].textContent : "";
  get("panel-scope").textContent = feature ? project + " / " + feature : project;
  const sourceMix = new Set(results.map((item) => sources[item.source].label));
  get("panel-sources").textContent = sourceMix.size ? [...sourceMix].sort(byTitle.compare).join(" · ") : "No Matching Sources";
  get("sample-source-context").hidden = tabOrigin;
  get("reading-tray").hidden = leanCompanion || !tabOrigin;
  get("lean-companion").hidden = !leanCompanion || !tabOrigin;
  get("research-context").hidden = leanCompanion || !tabOrigin;
  renderPanelSelection();
  get("source-action-text").textContent = tabOrigin ? "Return to Source Tab" : "Return to Explorer";
  const tabStatus = tabOrigin ? "Explorer Tab Active" : "Source Tab Active";
  if (get("panel-status").textContent !== tabStatus) get("panel-status").textContent = tabStatus;
  get("origin-heading").textContent = tabOrigin ? "Opened From" : "Current Sample Tab";
}

function renderPins() {
  const list = get("pins");
  const existing = new Set();
  for (const item of [...list.children]) {
    const id = item.firstElementChild.dataset.pin;
    if (pins.has(id)) existing.add(id);
    else item.remove();
  }
  for (const id of pins) {
    if (existing.has(id)) continue;
    const artifact = artifactById.get(id);
    const item = element("li", "pin-entry");
    const button = element("button", "pin-title row-opener", artifact.title);
    button.type = "button";
    button.dataset.pin = artifact.id;
    button.setAttribute("aria-haspopup", "dialog");
    const source = element("span", "secondary", sources[artifact.source].label);
    const arrow = element("span", "pin-arrow", "›");
    arrow.setAttribute("aria-hidden", "true");
    button.addEventListener("click", () => openPreview(artifact, button, "pin"));
    item.append(button, source, arrow);
    list.append(item);
  }
  get("compare-pins").hidden = pins.size < 2;
  get("pin-count").textContent = number.format(pins.size) + " of " + number.format(pinLimit);
  get("pin-empty").hidden = pins.size > 0;
}

function updatePinControl() {
  const pinned = pins.has(record.id);
  const full = !pinned && pins.size >= pinLimit;
  const button = get("pin-toggle");
  button.setAttribute("aria-pressed", String(pinned));
  button.setAttribute("aria-disabled", String(full));
  if (full) button.setAttribute("aria-describedby", "pin-limit");
  else button.removeAttribute("aria-describedby");
  get("pin-limit").hidden = leanCompanion || !full;
}

function detailSection(title) {
  const section = element("section", "preview-section");
  section.append(element("h3", "", title));
  return section;
}

function renderPreview(artifact, announce = false) {
  record = artifact;
  const index = sequence.indexOf(record);
  const comparing = returnFocus.mode === "compare";
  get("preview-position").textContent = index === -1
    ? comparing ? "Outside Pinned Set" : "Outside Current Results"
    : number.format(index + 1) + " of " + number.format(sequence.length) + (comparing ? " Pins" : " Results");

  get("previous").setAttribute("aria-disabled", String(index <= 0));
  get("next").setAttribute("aria-disabled", String(index === -1 || index >= sequence.length - 1));
  previewTitle.textContent = record.title;
  get("preview-source").textContent = [sources[record.source].label, record.tenant, record.kind, record.key].filter(Boolean).join(" · ");
  get("preview-coverage").textContent = coverageLabels[record.coverage];
  get("preview-coverage").dataset.coverage = record.coverage;
  const older = record.saved && sampleDate - Date.parse(record.saved) > 45 * 24 * 60 * 60 * 1000;
  get("preview-saved").hidden = !record.saved;
  if (record.saved) get("preview-saved").textContent = "Saved " + fullDate.format(new Date(record.saved)) + (older ? " · Older Summary" : "");

  const summary = detailSection("Saved Summary");
  summary.append(element("p", "", record.overview || "This sample contains the title and source metadata only."));
  const sections = [summary];
  if (record.pointsUnavailable) {
    const points = detailSection("Main Points Unavailable");
    points.append(element("p", "secondary", "The sample’s saved points could not be verified. The indexed overview is available above."));
    sections.push(points);
  } else if (record.points.length) {
    const points = detailSection("Main Points");
    const list = element("ul", "main-points");
    list.append(...record.points.map((point) => element("li", "", point)));
    points.append(list);
    sections.push(points);
  }
  const scope = detailSection(record.association === "confirmed" ? "Confirmed Association" : "Inferred Association");
  const project = projects.find(({ id }) => id === record.project);
  const feature = project.features.find(([id]) => id === record.feature)[1];
  scope.append(element("p", "scope-trail", project.label + " / " + feature), element("p", "", record.reason));
  const facts = element("dl", "facts");
  const time = element("time", "", fullDate.format(new Date(record.recorded)));
  time.dateTime = record.recorded;
  const date = element("dd");
  date.append(time);
  facts.append(element("dt", "", "Last recorded"), date);
  sections.push(scope, facts);
  if (Object.hasOwn(relationships, record.id)) {
    const link = relationships[record.id];
    const destination = artifactById.get(link.to);
    const disclosure = element("details", "evidence-link");
    const button = element("button", "text-button", destination.title);
    button.type = "button";
    button.addEventListener("click", () => {
      linkTrail.push({ artifact: record, scrollTop: previewScroll.scrollTop });
      renderPreview(destination, true);
      previewTitle.focus({ preventScroll: true });
    });
    disclosure.append(
      element("summary", "", "Recorded Relationship"),
      element("p", "secondary", link.direction + " · Observed " + fullDate.format(new Date(link.observed))),
      button
    );
    sections.push(disclosure);
  }
  get("preview-content").replaceChildren(...sections);
  get("back-preview").hidden = linkTrail.length === 0;
  get("pin-toggle").hidden = leanCompanion;
  updatePinControl();
  previewScroll.scrollTop = 0;
  get("preview-announcement").textContent = announce
    ? record.title + ". " + get("preview-position").textContent + ". " + coverageLabels[record.coverage] + "."
    : "";
  renderPanelSelection();
  syncUrl();
}

function openPreview(artifact, opener, mode = "results") {
  if (preview.open) return;
  const pinId = opener?.dataset.pin;
  returnFocus = { opener, mode, pinId, pinIndex: [...pins].indexOf(pinId), pageY: window.scrollY, panelY: get("panel-body").scrollTop };
  sequence = mode === "compare" ? [...pins].map((id) => artifactById.get(id)) : get("results-body").inert ? [] : [...results];
  get("back-results").textContent = mode === "results" ? "Back to Results" : mode === "selection" ? "Back to Side Panel" : "Back to Reading List";
  renderPreview(artifact);
  preview.showModal();
  previewScroll.scrollTop = 0;
  previewTitle.focus({ preventScroll: true });
}

function stepPreview(direction) {
  if (!record || !preview.open) return;
  const index = sequence.indexOf(record);
  const target = sequence[index + direction];
  if (index !== -1 && target) renderPreview(target, true);
}

function showSampleSource(show) {
  preview.dataset.view = show ? "source" : "reader";
  get("preview-label").textContent = show ? "Simulated Source" : "Quick Look";
  get("sample-source-description").hidden = !show;
  get("back-sample-source").hidden = !show;
  get("close-preview").setAttribute("aria-label", show ? "Close Simulated Source" : "Close Quick Look");
  renderPanelSelection();
}

function openSampleSource() {
  if (!record || sampleSourceScroll !== null) return;
  sampleSourceScroll = previewScroll.scrollTop;
  showSampleSource(true);
  previewScroll.scrollTop = 0;
  previewTitle.focus({ preventScroll: true });
  get("preview-announcement").textContent = "Simulated source for " + record.title + ".";
}

function backToQuickLook() {
  const scrollTop = sampleSourceScroll;
  if (scrollTop === null) return;
  sampleSourceScroll = null;
  showSampleSource(false);
  previewScroll.scrollTop = scrollTop;
  get("open-sample-source").focus({ preventScroll: true });
  get("preview-announcement").textContent = "Quick Look. " + record.title + ".";
}

function restoreAfterPreview() {
  const previous = returnFocus;
  lastViewed = record;
  record = null;
  returnFocus = null;
  sequence = [];
  linkTrail = [];
  syncUrl();
  if (!previous) return;
  renderPanelSelection();
  let target = previous.opener;
  if (previous.pinId) {
    const opener = get("pins").querySelector(`[data-pin="${previous.pinId}"]`);
    const tail = get("pins").children[Math.min(previous.pinIndex, pins.size - 1)];
    target = opener ?? tail?.firstElementChild ?? get("reading-list-heading");
  } else if (previous.mode === "compare" && target.hidden) {
    target = get("pins").querySelector("button") ?? get("reading-list-heading");
  }
  if (!target?.isConnected || target.closest("[hidden]")) target = get("results-heading");
  const panelBody = get("panel-body");
  window.scrollTo({ top: previous.pageY });
  panelBody.scrollTop = previous.panelY;
  target.focus({ preventScroll: true });
  const targetBounds = target.getBoundingClientRect();
  const visible = panelBody.contains(target) ? panelBody.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  if (targetBounds.top < Math.max(0, visible.top) || targetBounds.bottom > Math.min(window.innerHeight, visible.bottom)) {
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

const startPreview = setFromUrl();
setPanel();
renderResults();
renderPins();
desktop.addEventListener("change", () => {
  const askForFocus = companion.contains(document.activeElement);
  setPanel();
  if (askForFocus && companion.hidden) get("toggle-panel").focus();
});

projectSelect.addEventListener("change", () => {
  changeFeatures();
  renderResults();
});
[featureSelect, sourceSelect, associationSelect].forEach((input) => input.addEventListener("change", renderResults));
sortSelect.addEventListener("change", () => {
  sortPreference = sortSelect.value;
  renderResults();
});
queryInput.addEventListener("input", pendingSearch);
get("filter-button").addEventListener("click", () => {
  if (filterPopover.matches(":popover-open")) return;
  positionFilters();
});
window.addEventListener("resize", () => {
  if (filterPopover.matches(":popover-open")) positionFilters();
});
get("reset-filters").addEventListener("click", () => {
  resetFilters();
  sourceSelect.focus();
});
get("clear-query").addEventListener("click", () => {
  queryInput.value = "";
  resetFilters();
  queryInput.focus();
});
get("toggle-panel").addEventListener("click", () => togglePanel(companion.hidden));
get("hide-panel").addEventListener("click", () => togglePanel(false));
get("source-return").addEventListener("click", () => {
  tabOrigin = !tabOrigin;
  renderPanelContext();
  if (tabOrigin) get("results-heading").focus();
});
get("previous").addEventListener("click", () => stepPreview(-1));
get("next").addEventListener("click", () => stepPreview(1));
get("open-sample-source").addEventListener("click", openSampleSource);
get("back-sample-source").addEventListener("click", backToQuickLook);
get("close-preview").addEventListener("click", () => {
  if (sampleSourceScroll === null) preview.close();
  else backToQuickLook();
});
get("back-results").addEventListener("click", () => preview.close());
get("back-preview").addEventListener("click", () => {
  if (!linkTrail.length) return;
  const previous = linkTrail.pop();
  renderPreview(previous.artifact, true);
  const disclosure = preview.querySelector(".evidence-link");
  disclosure.open = true;
  previewScroll.scrollTop = previous.scrollTop;
  disclosure.querySelector("button").focus({ preventScroll: true });
});
get("lean-preview").addEventListener("click", (event) => {
  if (lastViewed) openPreview(lastViewed, event.currentTarget, "selection");
});
get("panel-preview").addEventListener("click", (event) => {
  if (lastViewed) openPreview(lastViewed, event.currentTarget, "selection");
});
get("compare-pins").addEventListener("click", (event) => {
  const first = pins.values().next().value;
  if (first) openPreview(artifactById.get(first), event.currentTarget, "compare");
});
preview.addEventListener("cancel", (event) => {
  if (sampleSourceScroll === null) return;
  event.preventDefault();
  backToQuickLook();
});
preview.addEventListener("close", restoreAfterPreview);
get("pin-toggle").addEventListener("click", () => {
  if (pins.has(record.id)) pins.delete(record.id);
  else if (pins.size < pinLimit) pins.add(record.id);
  else return;
  savePins();
  updatePinControl();
  renderPins();
  get("preview-announcement").textContent = pins.has(record.id) ? "Added to Reading List." : "Removed from Reading List.";
});

if (artifactById.has(startPreview)) {
  const initialRow = documentList.querySelector(`[data-record="${startPreview}"]`);
  openPreview(artifactById.get(startPreview), initialRow);
}
