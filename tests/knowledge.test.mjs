/**
 * Hermetic tests for the shared knowledge base (server/knowledge.mjs).
 *
 * Every case gets its own temp `$DSH_HOME` and temp workspace, so these tests
 * never read the developer's real knowledge folders.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createKnowledgeStore,
  clusterMembers,
  visibleFor,
  findConflicts,
  splitFrontmatter,
  serializeEntry,
  normalizeMeta,
  safeFileName,
  encodeEntryId,
  decodeEntryId,
  BODY_LIMIT,
} from "../server/knowledge.mjs";

function tempHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sk-knowledge-"));
  const dshHome = path.join(root, "dsh");
  const workspace = path.join(root, "work", "digi4u");
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { root, dshHome, workspace };
}

/* ------------------------------ frontmatter ------------------------------ */

test("splitFrontmatter reads known keys and leaves the body intact", () => {
  const text = [
    "---",
    "scope: cluster",
    "cluster: 配送",
    "anchor: t_123",
    "title: 免邮门槛",
    "tags: [配送, 运费]",
    "status: active",
    "unknown_key: ignored",
    "---",
    "",
    "本土订单满额免邮。",
  ].join("\n");
  const { raw, body, hadFrontmatter } = splitFrontmatter(text);
  assert.equal(hadFrontmatter, true);
  assert.equal(raw.scope, "cluster");
  assert.equal(raw.anchor, "t_123");
  assert.equal(raw.unknown_key, undefined);
  assert.equal(body, "本土订单满额免邮。");
});

test("splitFrontmatter treats a file without frontmatter as pure body", () => {
  const { raw, body, hadFrontmatter } = splitFrontmatter("just a note\n");
  assert.equal(hadFrontmatter, false);
  assert.deepEqual(raw, {});
  assert.equal(body, "just a note");
});

test("normalizeMeta falls back to safe defaults for a hand-edited file", () => {
  const meta = normalizeMeta({ scope: "nonsense", status: "weird", created: "not-a-date" }, {
    fallbackTitle: "从文件名来的标题",
    now: Date.parse("2026-12-08T00:00:00Z"),
  });
  assert.equal(meta.scope, "project");
  assert.equal(meta.status, "active");
  assert.equal(meta.title, "从文件名来的标题");
  assert.match(meta.created, /^\d{4}-\d{2}-\d{2}$/);
});

test("serializeEntry round-trips through splitFrontmatter", () => {
  const meta = normalizeMeta({
    scope: "project", title: "截单时间", tags: "[配送]", created: "2026-12-01", updated: "2026-12-02",
  });
  const text = serializeEntry(meta, "下午四点截单。");
  const again = normalizeMeta(splitFrontmatter(text).raw);
  assert.equal(again.title, "截单时间");
  assert.deepEqual(again.tags, ["配送"]);
  assert.equal(again.created, "2026-12-01");
  assert.equal(splitFrontmatter(text).body, "下午四点截单。");
});

/* ------------------------------ file naming ------------------------------ */

test("safeFileName keeps CJK but strips separators and leading dots", () => {
  assert.equal(safeFileName("免邮门槛与地区规则"), "免邮门槛与地区规则");
  assert.equal(safeFileName("../../etc/passwd"), "etc passwd");
  assert.equal(safeFileName("..hidden"), "hidden");
  assert.equal(safeFileName('a:b*c?d"e<f>g|h'), "a b c d e f g h");
  assert.equal(safeFileName("   "), "untitled");
});

test("entry ids round-trip and reject smuggled paths", () => {
  const id = encodeEntryId("global", "/tmp/k", "a.md");
  assert.deepEqual(decodeEntryId(id), { kind: "global", dir: "/tmp/k", file: "a.md" });
  assert.equal(decodeEntryId(encodeEntryId("global", "/tmp/k", "../a.md")), null);
  assert.equal(decodeEntryId(encodeEntryId("other", "/tmp/k", "a.md")), null);
  assert.equal(decodeEntryId(encodeEntryId("global", "/tmp/k", "a.txt")), null);
  assert.equal(decodeEntryId("not base64 |"), null);
});

/* ------------------------------ cluster graph ------------------------------ */

test("clusterMembers walks related and parent links in both directions", () => {
  const tasks = [
    { id: "a", relations: [{ type: "related", taskId: "b" }] },
    { id: "b", relations: [{ type: "parent", taskId: "c" }] },
    { id: "c", relations: [] },
    { id: "z", relations: [{ type: "depends_on", taskId: "a" }] },
  ];
  assert.deepEqual([...clusterMembers(tasks, "a")].sort(), ["a", "b", "c"]);
  // depends_on is scheduling, not knowledge sharing: z stays outside.
  assert.deepEqual([...clusterMembers(tasks, "z")], ["z"]);
  assert.deepEqual([...clusterMembers(tasks, "missing")], ["missing"]);
});

test("clusterMembers terminates on a cycle", () => {
  const tasks = [
    { id: "a", relations: [{ type: "related", taskId: "b" }] },
    { id: "b", relations: [{ type: "related", taskId: "a" }] },
  ];
  assert.deepEqual([...clusterMembers(tasks, "a")].sort(), ["a", "b"]);
});

/* ------------------------------ scope matching ------------------------------ */

test("visibleFor applies the three scopes and hides unlinked clusters", () => {
  const workspace = path.resolve("/work/digi4u");
  const other = path.resolve("/work/other");
  const tasks = [
    { id: "a", workspacePath: workspace, relations: [{ type: "related", taskId: "b" }] },
    { id: "b", workspacePath: workspace, relations: [] },
    { id: "solo", workspacePath: workspace, relations: [] },
  ];
  const entries = [
    { id: "1", scope: "global", status: "active", workspacePath: "" },
    { id: "2", scope: "project", status: "active", workspacePath: workspace },
    { id: "3", scope: "project", status: "active", workspacePath: other },
    { id: "4", scope: "cluster", status: "active", workspacePath: workspace, anchor: "a" },
    { id: "5", scope: "cluster", status: "active", workspacePath: workspace, anchor: "gone" },
    { id: "6", scope: "global", status: "archived", workspacePath: "" },
  ];
  const forB = visibleFor(entries, { task: tasks[1], tasks }).map((entry) => entry.id);
  assert.deepEqual(forB, ["1", "2", "4"], "linked task sees the cluster entry");
  const forSolo = visibleFor(entries, { task: tasks[2], tasks }).map((entry) => entry.id);
  assert.deepEqual(forSolo, ["1", "2"], "unlinked task sees no cluster entry");
  assert.deepEqual(visibleFor(entries, { task: null, tasks }), []);
});

test("findConflicts only reports tags shared by two or more live entries", () => {
  const groups = findConflicts([
    { id: "1", title: "旧运费表", tags: ["运费"], status: "active", updated: "2026-11-01" },
    { id: "2", title: "新运费表", tags: ["运费"], status: "active", updated: "2026-12-01" },
    { id: "3", title: "只此一条", tags: ["截单"], status: "active", updated: "2026-12-01" },
    { id: "4", title: "归档的", tags: ["运费"], status: "archived", updated: "2026-12-02" },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].tag, "运费");
  assert.deepEqual(groups[0].entries.map((entry) => entry.id), ["2", "1"]);
});

/* ------------------------------ store ------------------------------ */

test("create writes a file in the right folder and list reads it back", () => {
  const { dshHome, workspace } = tempHome();
  const store = createKnowledgeStore({ dshHome });

  const global = store.create({ scope: "global", title: "官网 tab 结构约定", body: "五个 tab。" });
  assert.equal(global.scope, "global");
  assert.ok(fs.existsSync(path.join(dshHome, "workbench", "knowledge", "官网 tab 结构约定.md")));

  const project = store.create({ scope: "project", title: "免邮门槛", body: "满额免邮。", workspacePath: workspace, tags: ["配送"] });
  assert.equal(project.scope, "project");
  assert.ok(fs.existsSync(path.join(workspace, ".dsh", "knowledge", "免邮门槛.md")));

  const entries = store.list({ workspacePaths: [workspace] });
  assert.deepEqual(entries.map((entry) => entry.title).sort(), ["免邮门槛", "官网 tab 结构约定"]);
  assert.deepEqual(entries.find((entry) => entry.title === "免邮门槛").tags, ["配送"]);
});

test("create never overwrites: a second entry with the same title gets -2", () => {
  const { dshHome } = tempHome();
  const store = createKnowledgeStore({ dshHome });
  const first = store.create({ scope: "global", title: "重名", body: "一" });
  const second = store.create({ scope: "global", title: "重名", body: "二" });
  assert.notEqual(first.file, second.file);
  assert.equal(second.file, "重名-2.md");
  assert.equal(store.list().length, 2);
});

test("create refuses a cluster entry with no anchor, and a scope with no workspace", () => {
  const { dshHome, workspace } = tempHome();
  const store = createKnowledgeStore({ dshHome });
  assert.throws(() => store.create({ scope: "cluster", title: "x", body: "y", workspacePath: workspace }), /锚点/);
  assert.throws(() => store.create({ scope: "project", title: "x", body: "y" }), /工作区/);
  assert.throws(() => store.create({ scope: "global", title: "", body: "y" }), /标题/);
  assert.throws(() => store.create({ scope: "global", title: "x", body: "  " }), /正文/);
  assert.throws(() => store.create({ scope: "global", title: "x", body: "y".repeat(BODY_LIMIT + 1) }), /过长/);
});

test("update edits in place, bumps updated, and archive keeps the file", () => {
  const { dshHome, workspace } = tempHome();
  const store = createKnowledgeStore({ dshHome });
  const entry = store.create({
    scope: "project", title: "截单时间", body: "四点。", workspacePath: workspace,
    now: Date.parse("2026-12-01T10:00:00"),
  });
  const edited = store.update(entry.id, { body: "改为五点。", tags: ["配送"] }, {
    workspacePaths: [workspace], now: Date.parse("2026-12-08T10:00:00"),
  });
  assert.equal(edited.body, "改为五点。");
  assert.equal(edited.created, "2026-12-01");
  assert.equal(edited.updated, "2026-12-08");

  const archived = store.archive(entry.id, true, { workspacePaths: [workspace] });
  assert.equal(archived.status, "archived");
  assert.ok(fs.existsSync(path.join(workspace, ".dsh", "knowledge", entry.file)), "archive must not delete");
  assert.equal(store.list({ workspacePaths: [workspace] })[0].status, "archived");
});

test("find refuses an id pointing outside the allowed folders", () => {
  const { dshHome, workspace, root } = tempHome();
  const store = createKnowledgeStore({ dshHome });
  const outside = path.join(root, "elsewhere");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.md"), "---\ntitle: s\n---\nsecret");
  const forged = encodeEntryId("workspace", outside, "secret.md");
  assert.throws(() => store.find(forged, { workspacePaths: [workspace] }), /不存在/);
  assert.throws(() => store.find("garbage", { workspacePaths: [workspace] }), /无效/);
});

test("a workspace file claiming scope global is demoted to project", () => {
  const { dshHome, workspace } = tempHome();
  const dir = path.join(workspace, ".dsh", "knowledge");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "冒充全局.md"), "---\nscope: global\ntitle: 冒充全局\n---\n正文");
  const store = createKnowledgeStore({ dshHome });
  const entry = store.list({ workspacePaths: [workspace] })[0];
  assert.equal(entry.scope, "project");
});

test("list skips templates, dotfiles, non-markdown and oversized files", () => {
  const { dshHome } = tempHome();
  const dir = path.join(dshHome, "workbench", "knowledge");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "_TEMPLATE.md"), "---\ntitle: t\n---\n模板");
  fs.writeFileSync(path.join(dir, ".hidden.md"), "---\ntitle: h\n---\n隐藏");
  fs.writeFileSync(path.join(dir, "notes.txt"), "纯文本");
  fs.writeFileSync(path.join(dir, "huge.md"), "x".repeat(300 * 1024));
  fs.writeFileSync(path.join(dir, "keep.md"), "---\ntitle: 留下\n---\n正文");
  const store = createKnowledgeStore({ dshHome });
  assert.deepEqual(store.list().map((entry) => entry.title), ["留下"]);
});

test("list on a missing knowledge folder returns nothing instead of throwing", () => {
  const { dshHome, workspace } = tempHome();
  const store = createKnowledgeStore({ dshHome });
  assert.deepEqual(store.list({ workspacePaths: [workspace, "", workspace] }), []);
});
