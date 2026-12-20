// scripts/test-collapse.mjs — behaviour check for collapsible workspace groups
// in the settings page (lib/client.js).
//
// The client is a browser module; this harness supplies a minimal React
// (useState/useEffect/createElement), a fake localStorage and a fake fetch, so
// the real component code runs unmodified. Checks:
//   1. groups render expanded with their rows;
//   2. clicking a group head collapses it (rows gone, aria-expanded=false),
//      leaving the other groups alone, and persists the choice;
//   3. the persisted choice survives a fresh module load;
//   4. keyboard (Enter / Space) toggles the same way;
//   5. the unreadable group collapses too.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const clientPath = join(root, "lib", "client.js");

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

function walk(node, out) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) { for (const n of node) walk(n, out); return out; }
  if (typeof node !== "object") return out;
  out.push(node);
  if (node.props && Array.isArray(node.props.children)) walk(node.props.children, out);
  return out;
}
function textOf(node) {
  if (node === null || node === undefined) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node.props ? textOf(node.props.children) : "";
}
function byClass(tree, cls) {
  return walk(tree, []).filter((n) => typeof n.props?.className === "string" && n.props.className.split(/\s+/).includes(cls));
}

const LIST_PAYLOAD = {
  version: "0.6.12",
  backupDefaultDir: "C:\\test\\backups",
  archivedSessionIds: [],
  workspaces: [
    { id: "ws-a", title: "Alpha", path: "C:\\work\\alpha" },
    { id: "ws-b", title: "Beta", path: "C:\\work\\beta" }
  ],
  sessions: [
    { id: "s-a1", title: "Alpha one", sessionId: "s-a1", workspaceId: "ws-a", cwd: "C:\\work\\alpha", createdAt: 1, archived: false, running: false, live: false },
    { id: "s-b1", title: "Beta one", sessionId: "s-b1", workspaceId: "ws-b", cwd: "C:\\work\\beta", createdAt: 2, archived: false, running: false, live: false }
  ],
  unreadable: [{ id: "bad-1", dir: "bad-1", path: "C:\\sessions\\bad-1" }]
};

function makeStorage(seed) {
  const map = new Map(seed || []);
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => map
  };
}

async function loadClient(storage, fetchOverride) {
  let captured = null;
  const win = {
    localStorage: storage,
    __ModuleLoader__: { load(cfg) { captured = cfg; } }
  };
  const doc = {
    head: { appendChild() {} },
    getElementById() { return null; },
    createElement() { return {}; }
  };
  const fetchStub = fetchOverride || (() => Promise.resolve({
    json: () => Promise.resolve(JSON.parse(JSON.stringify(LIST_PAYLOAD)))
  }));
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.fetch = fetchStub;
  await import(pathToFileURL(clientPath).href + "?v=" + Math.random());
  assert.ok(captured, "client called window.__ModuleLoader__.load");

  // ---- minimal React ----
  const hooks = { list: [], idx: 0 };
  const react = {
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      return { type, props: { ...(props || {}), children: flat } };
    },
    useState(init) {
      const i = hooks.idx++;
      if (!(i in hooks.list)) hooks.list[i] = typeof init === "function" ? init() : init;
      const set = (v) => {
        hooks.list[i] = typeof v === "function" ? v(hooks.list[i]) : v;
      };
      return [hooks.list[i], set];
    },
    useEffect(fn, deps) {
      const i = hooks.idx++;
      const prev = hooks.list[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => d !== prev.deps[k]);
      if (changed) {
        if (prev && typeof prev.cleanup === "function") prev.cleanup();
        const cleanup = fn();
        hooks.list[i] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
    }
  };

  const exp = captured.factory((id) => {
    if (id === "react") return react;
    throw new Error("unexpected require: " + id);
  });

  const registered = {};
  const slots = {
    inject(name, cb) { registered[name] = cb(); },
    register(meta, comp) { return { meta, render: comp }; }
  };
  let localeSub = [];
  const localeSvc = {
    getLocale() { return { active: "zh" }; },
    subscribe(fn) { localeSub.push(fn); return () => { localeSub = localeSub.filter((f) => f !== fn); }; }
  };
  const ctx = {
    get(name) {
      if (name === "slots") return slots;
      if (name === "locale") return localeSvc;
      if (name === "workspaces" || name === "sessions") return { refresh() {} };
      return undefined;
    },
    effect(fn) { const c = fn(); return c; }
  };
  exp.apply(ctx);
  const section = registered["settings.section"];
  assert.ok(section && typeof section.render === "function", "settings.section registered");

  function render() {
    hooks.idx = 0;
    const element = section.render();
    // element.type is MovePage (a function component)
    return element.type(element.props || {});
  }
  return { render, hooks, registered };
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function heads(tree) {
  return byClass(tree, "dsm-group-toggle");
}
function groupRows(tree) {
  return byClass(tree, "dsm-row");
}

// ---- 1. expanded by default ------------------------------------------------
let storage = makeStorage();
let { render } = await loadClient(storage);
let tree = render();
await settle();
tree = render();
check("initial render lists rows from both workspace groups", groupRows(tree).length === 3, `${groupRows(tree).length} rows (2 sessions + 1 unreadable)`);
check("all group heads start expanded", heads(tree).every((h) => h.props["aria-expanded"] === true));
check("group heads carry role=button", heads(tree).every((h) => h.props.role === "button"));

// ---- 2. click collapses one group only, and persists -----------------------
const alphaHead = heads(tree).find((h) => textOf(h).includes("Alpha"));
check("Alpha group head found", !!alphaHead);
alphaHead.props.onClick();
tree = render();
check("Alpha collapsed hides only its row", groupRows(tree).length === 2 && !textOf(tree).includes("Alpha one"), `${groupRows(tree).length} rows`);
const alphaAfter = heads(tree).find((h) => textOf(h).includes("Alpha"));
check("Alpha head reports aria-expanded=false", alphaAfter.props["aria-expanded"] === false);
check("Beta stays expanded", heads(tree).find((h) => textOf(h).includes("Beta")).props["aria-expanded"] === true);
const saved = storage.getItem("dsh-session-mgr.collapsed");
let savedKeys = [];
try { savedKeys = JSON.parse(saved || "[]"); } catch { savedKeys = []; }
check("collapsed state persisted to localStorage", savedKeys.includes("ws-a") && !savedKeys.includes("ws-b"), saved);

// ---- 3. persists across a fresh module load --------------------------------
const reloaded = await loadClient(storage);
let tree2 = reloaded.render();
await settle();
tree2 = reloaded.render();
check("reload restores the collapsed group", heads(tree2).find((h) => textOf(h).includes("Alpha")).props["aria-expanded"] === false && !textOf(tree2).includes("Alpha one"));

// ---- 4. keyboard toggles ----------------------------------------------------
const betaHead = heads(tree2).find((h) => textOf(h).includes("Beta"));
let prevented = false;
betaHead.props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; } });
tree2 = reloaded.render();
check("Enter on a group head collapses it", prevented && heads(tree2).find((h) => textOf(h).includes("Beta")).props["aria-expanded"] === false);

// expand Alpha again with Space
const alphaHead2 = heads(tree2).find((h) => textOf(h).includes("Alpha"));
alphaHead2.props.onKeyDown({ key: " ", preventDefault() {} });
tree2 = reloaded.render();
check("Space on a collapsed group expands it", heads(tree2).find((h) => textOf(h).includes("Alpha")).props["aria-expanded"] === true && textOf(tree2).includes("Alpha one"));

// ---- 5. unreadable group collapses -----------------------------------------
const unreadableHead = heads(tree2).find((h) => /unreadable|无法读取|無法讀取/i.test(textOf(h)));
check("unreadable group head found", !!unreadableHead);
check("unreadable head shows its count once", byClass(unreadableHead, "dsm-group-count").length === 0, textOf(unreadableHead));
unreadableHead.props.onClick();
tree2 = reloaded.render();
const unreadableRows = groupRows(tree2).filter((r) => textOf(r).includes("bad-1"));
check("unreadable rows hidden after collapsing its group", unreadableRows.length === 0);
check("unreadable collapsed state persisted", JSON.parse(storage.getItem("dsh-session-mgr.collapsed") || "[]").includes("__unreadable__"));

// ---- 6. header action surfaces a failed workspace list ----------------------
const failing = await loadClient(makeStorage(), () => Promise.resolve({
  json: () => Promise.resolve({ error: { code: "internal", message: "boom" } })
}));
const headerSlot = failing.registered["conversation.session.header.actions"];
check("header action registered", !!(headerSlot && typeof headerSlot.render === "function"));
function renderHeader() {
  failing.hooks.idx = 0;
  return headerSlot.render({ sessionId: "s-a1" });
}
let headerTree = renderHeader();
const moveBtn = walk(headerTree, []).find((n) => typeof n.props?.onClick === "function" && n.props?.className === "dsm-header-btn");
check("header move button found", !!moveBtn);
moveBtn.props.onClick();
await settle();
headerTree = renderHeader();
check(
  "header action shows the error when the workspace list fails",
  byClass(headerTree, "dsm-header-error").length === 1 && textOf(headerTree).includes("boom"),
  textOf(headerTree)
);

console.log(failures === 0 ? "\nCOLLAPSE SELF-CHECK PASSED" : `\nCOLLAPSE SELF-CHECK FAILED (${failures} check(s))`);
process.exit(failures === 0 ? 0 : 1);
