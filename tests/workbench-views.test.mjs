/**
 * Render tests for the two workbench views in client.js: KnowledgeView and
 * ImportView.
 *
 * client.js is a hand-written bundle with no build step, so it is loaded into a
 * VM with a minimal React stand-in — the same approach as client.test.mjs. Here
 * `useState` can be scripted, which lets each populated state (loaded library,
 * parsed preview, committed batch) be rendered and inspected without a DOM.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");

/**
 * @param {unknown[]} [states] values handed to useState calls in order; once
 *   exhausted, useState falls back to each call's own initial value.
 */
function loadViews({ states = [] } = {}) {
  const queue = [...states];
  const setterCalls = [];
  const React = {
    Component: class {},
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      if (["LocaleBoundary", "HeaderEntry"].includes(type?.name)) return type(props);
      return { type, props, children };
    },
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useState(initial) {
      const value = queue.length ? queue.shift() : typeof initial === "function" ? initial() : initial;
      return [value, (next) => setterCalls.push(next)];
    },
    useRef: (current) => ({ current }),
    useId: () => "id",
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (calculate) => calculate(),
    useCallback: (callback) => callback,
  };
  let plugin;
  const context = {
    window: { __ModuleLoader__: { load({ factory }) { plugin = factory(() => React); } } },
    localStorage: { getItem: () => null },
    navigator: {},
    document: { baseURI: "http://plugin.local/" },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, data: {} }) }),
    URL,
    AbortSignal,
    setTimeout,
  };
  const script = source.replace(
    "return { apply, inject:",
    "return { apply, KnowledgeView, KnowledgeEditor, ImportView, inject:",
  );
  vm.runInNewContext(script, context, { filename: "client.js" });
  plugin.apply({
    get: (name) => (name === "locale" ? { getSnapshot: () => ({ active: "zh" }) } : {}),
    effect() {},
    sidebarRightTabs: { register() {} },
    slots: {
      inject(_name, register) {
        const result = register();
        if (result?.next) Array.from(result);
      },
      register() {},
    },
  });
  return { plugin, setterCalls };
}

function* elements(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node && typeof node === "object") {
    yield node;
    yield* elements(node.children);
  }
}

function renderedText(node) {
  if (Array.isArray(node)) return node.map(renderedText).join("");
  return typeof node === "object" && node ? renderedText(node.children) : String(node ?? "");
}

const WORKSPACES = [{ id: "ws1", title: "digi4u", path: "/work/digi4u" }];
const TASKS = [
  { id: "t1", title: "官网配送改造 V2", relations: [], archived: false },
  { id: "t2", title: "DOA 页面文案", relations: [], archived: false },
];

/* ------------------------------ KnowledgeView ------------------------------ */

test("KnowledgeView shows a loading state before the library arrives", () => {
  const { plugin } = loadViews();
  const view = plugin.KnowledgeView({ tasks: TASKS, workspaces: WORKSPACES, pushToast() {} });
  assert.match(renderedText(view), /正在读取知识库/);
});

test("KnowledgeView groups entries by scope and flags cluster and archived ones", () => {
  const data = {
    globalDir: "<dsh-home>/workbench/knowledge",
    conflicts: [{ tag: "运费", entries: [{ id: "1", title: "旧运费表" }, { id: "2", title: "新运费表" }] }],
    entries: [
      { id: "g1", scope: "global", title: "官网 tab 结构约定", excerpt: "五个 tab", status: "active", tags: [], workspacePath: "" },
      { id: "p1", scope: "project", title: "免邮门槛", excerpt: "满额免邮", status: "active", tags: ["配送"], workspacePath: "/work/digi4u" },
      { id: "c1", scope: "cluster", title: "B2B 文案口径", excerpt: "批发口径", status: "active", tags: [], workspacePath: "/work/digi4u" },
      { id: "a1", scope: "project", title: "旧截单时间", excerpt: "四点", status: "archived", tags: [], workspacePath: "/work/digi4u" },
    ],
  };
  // states: data, error, selected, editing, busy, filter
  const { plugin } = loadViews({ states: [data, "", null, null, false, ""] });
  const view = plugin.KnowledgeView({ tasks: TASKS, workspaces: WORKSPACES, pushToast() {} });
  const text = renderedText(view);

  assert.match(text, /官网 tab 结构约定/);
  assert.match(text, /免邮门槛/);
  assert.match(text, /digi4u/, "the workspace group is labelled");
  assert.match(text, /已归档/, "an archived entry is marked");
  assert.match(text, /簇/, "a cluster entry is marked");
  assert.match(text, /同标签条目/, "the conflict banner is shown");
  assert.match(text, /新运费表/);
  assert.match(text, /全局目录/);

  // Match the class exactly: "sk-wb-item-title" also contains "sk-wb-item".
  const items = [...elements(view)].filter((node) =>
    node.type === "button" && String(node.props?.className || "").split(" ").includes("sk-wb-item"));
  assert.equal(items.length, 4, "every entry is listed");
});

test("KnowledgeView renders a selected entry with its body and actions", () => {
  const data = { entries: [], conflicts: [], globalDir: "/g" };
  const selected = {
    id: "c1", scope: "cluster", title: "B2B 文案口径", body: "批发客户用 B2B 口径。",
    tags: ["文案"], anchor: "t1", updated: "2026-12-08", file: "B2B 文案口径.md", status: "active",
  };
  const { plugin } = loadViews({ states: [data, "", selected, null, false, ""] });
  const view = plugin.KnowledgeView({ tasks: TASKS, workspaces: WORKSPACES, pushToast() {} });
  const text = renderedText(view);
  assert.match(text, /批发客户用 B2B 口径。/);
  assert.match(text, /锚点：官网配送改造 V2/, "the anchor task is shown by title, not id");
  assert.match(text, /更新于 2026-12-08/);
  assert.match(text, /编辑/);
  assert.match(text, /归档/);
});

test("KnowledgeView mounts the editor when a new entry is started", () => {
  const data = { entries: [], conflicts: [], globalDir: "/g" };
  const editing = { scope: "cluster" };
  // states: data, error, selected, editing, busy, filter
  const { plugin } = loadViews({ states: [data, "", null, editing, false, ""] });
  const view = plugin.KnowledgeView({ tasks: TASKS, workspaces: WORKSPACES, pushToast() {} });
  // The React stand-in does not invoke child components, so assert on the
  // mounted element and its props; the editor's own output is tested below.
  const mounted = [...elements(view)].find((node) => node.type === plugin.KnowledgeEditor);
  assert.ok(mounted, "the editor is mounted");
  assert.equal(mounted.props.entry, editing);
  assert.deepEqual(mounted.props.workspaces, WORKSPACES);
});

test("KnowledgeEditor asks for a workspace and an anchor for cluster scope", () => {
  const { plugin } = loadViews({
    states: [{ scope: "cluster", title: "", body: "", tags: "", anchor: "", workspaceId: "ws1" }],
  });
  const view = plugin.KnowledgeEditor({
    entry: { scope: "cluster" }, tasks: TASKS, workspaces: WORKSPACES,
    onSave() {}, onCancel() {}, busy: false,
  });
  const text = renderedText(view);
  assert.match(text, /新建知识条目/);
  assert.match(text, /工作区/);
  assert.match(text, /锚点任务/);
  assert.match(text, /只有与锚点任务相互链接/, "the visibility rule is spelled out");
  const options = [...elements(view)].filter((node) => node.type === "option").map(renderedText);
  assert.ok(options.includes("digi4u"), "the workspace is offered");
  assert.ok(options.includes("官网配送改造 V2"), "live tasks are offered as anchors");
});

test("KnowledgeEditor keeps an existing entry's scope fixed and disables save until filled", () => {
  const { plugin } = loadViews({
    states: [{ scope: "project", title: "", body: "", tags: "", anchor: "", workspaceId: "ws1" }],
  });
  const view = plugin.KnowledgeEditor({
    entry: { id: "p1", scope: "project", title: "免邮门槛", body: "满额免邮", tags: [], file: "免邮门槛.md" },
    tasks: TASKS, workspaces: WORKSPACES, onSave() {}, onCancel() {}, busy: false,
  });
  const text = renderedText(view);
  assert.match(text, /编辑知识条目/);
  assert.match(text, /免邮门槛\.md/, "the backing file is shown");
  const save = [...elements(view)].find((node) => node.type === "button" && renderedText(node) === "保存");
  assert.equal(save.props.disabled, true, "an empty draft cannot be saved");
});

test("KnowledgeView surfaces a read failure with a retry", () => {
  const { plugin } = loadViews({ states: [null, "读取失败：EACCES", null, null, false, ""] });
  const view = plugin.KnowledgeView({ tasks: TASKS, workspaces: WORKSPACES, pushToast() {} });
  const text = renderedText(view);
  assert.match(text, /读取失败：EACCES/);
  assert.match(text, /重试/);
});

/* ------------------------------ ImportView ------------------------------ */

const PREVIEW = {
  source: "任务书.docx",
  format: "outline",
  stats: { tasks: 2, subtasks: 2, flagged: 1, truncated: false },
  unmapped: ["奇怪的列"],
  unresolvedDependencies: [{ row: "r2", name: "不存在的任务" }],
  rows: [],
};

const ROWS = [
  {
    key: "r1", title: "官网配送改造 V2", line: 1, checked: true, suspicion: "",
    dueDate: "2026-12-20", priority: "P1",
    subtasks: [{ key: "r1s1", title: "梳理现行运费规则", line: 3, suspicion: "" }],
  },
  {
    key: "r2", title: "改", line: 9, checked: false, suspicion: "标题过短，可能是误识别",
    dueDate: "", priority: "P2", subtasks: [],
  },
];

test("ImportView starts on the file-path form", () => {
  const { plugin } = loadViews();
  const view = plugin.ImportView({ workspaces: WORKSPACES, projects: [], pushToast() {} });
  const text = renderedText(view);
  assert.match(text, /导入任务书/);
  assert.match(text, /文件路径/);
  assert.match(text, /解析/);
  assert.doesNotMatch(text, /确认建卡/, "nothing to commit before a parse");
});

test("ImportView preview leaves a flagged row unchecked and shows its reason", () => {
  // states: source, filePath, pasted, tableMode, preview, rows, busy, workspaceId, projectId, committed
  const { plugin } = loadViews({
    states: ["path", "C:\\\\任务书.docx", "", false, PREVIEW, ROWS, false, "", "", null],
  });
  const view = plugin.ImportView({
    workspaces: WORKSPACES,
    projects: [{ id: "p1", name: "Digi4u 官网", archived: false }],
    pushToast() {},
  });
  const text = renderedText(view);

  assert.match(text, /识别 2 任务 \/ 2 分任务/);
  assert.match(text, /1 行待你确认/);
  assert.match(text, /已勾选 1 行/);
  assert.match(text, /标题过短，可能是误识别/, "the reason a row is unchecked is visible");
  assert.match(text, /梳理现行运费规则/, "subtasks are listed under their task");
  assert.match(text, /奇怪的列/, "unrecognized columns are reported");
  assert.match(text, /不存在的任务/, "unresolved dependencies are reported");
  assert.match(text, /确认建卡（1）/, "the button counts only checked rows");

  const checkboxes = [...elements(view)].filter((node) => node.props?.type === "checkbox");
  assert.deepEqual(checkboxes.map((node) => node.props.checked), [true, false]);

  const options = [...elements(view)].filter((node) => node.type === "option").map(renderedText);
  assert.ok(options.includes("Digi4u 官网"), "the project picker is offered");
  assert.ok(options.includes("digi4u"), "the workspace picker is offered");
});

test("ImportView row edits go through the row patcher", () => {
  const { plugin, setterCalls } = loadViews({
    states: ["path", "x.md", "", false, PREVIEW, ROWS, false, "", "", null],
  });
  const view = plugin.ImportView({ workspaces: WORKSPACES, projects: [], pushToast() {} });
  const titleInputs = [...elements(view)].filter((node) => node.props?.className?.includes?.("sk-wb-title-input"));
  assert.equal(titleInputs.length, 2);
  titleInputs[1].props.onChange({ target: { value: "改文案口径" } });
  assert.equal(setterCalls.length, 1, "editing a title updates the row state");
  const updater = setterCalls[0];
  assert.deepEqual(updater(ROWS).map((row) => row.title), ["官网配送改造 V2", "改文案口径"]);
});

test("ImportView shows the committed batch with an undo", () => {
  const committed = {
    source: "任务书.docx",
    created: [{ id: "t9", title: "官网配送改造 V2" }, { id: "t10", title: "DOA 页面文案" }],
  };
  const { plugin } = loadViews({
    states: ["path", "x.md", "", false, null, [], false, "", "", committed],
  });
  const view = plugin.ImportView({ workspaces: WORKSPACES, projects: [], pushToast() {} });
  const text = renderedText(view);
  assert.match(text, /已从「任务书.docx」建卡 2 张/);
  assert.match(text, /撤销这批（2 张）/);
  assert.match(text, /DOA 页面文案/);
});

test("ImportView refuses to commit when nothing is checked", () => {
  const toasts = [];
  const { plugin } = loadViews({
    states: ["path", "x.md", "", false, PREVIEW, [{ ...ROWS[1] }], false, "", "", null],
  });
  const view = plugin.ImportView({ workspaces: WORKSPACES, projects: [], pushToast: (message) => toasts.push(message) });
  const commit = [...elements(view)].find((node) => node.type === "button" && renderedText(node).startsWith("确认建卡"));
  assert.equal(commit.props.disabled, true, "the commit button is disabled with no checked rows");
});

test("ImportView table mode is offered on the paste form", () => {
  const { plugin } = loadViews({ states: ["text", "", "标题,负责人", false, null, [], false, "", "", null] });
  const view = plugin.ImportView({ workspaces: WORKSPACES, projects: [], pushToast() {} });
  const text = renderedText(view);
  assert.match(text, /任务书正文/);
  assert.match(text, /按表格解析/);
});
