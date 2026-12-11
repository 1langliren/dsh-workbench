/**
 * End-to-end tests for the workbench ops added to the kanban service:
 * knowledge.* and brief.*.
 *
 * These go through `service.handle` over a mock request/response pair, so they
 * prove the ops are actually reachable on POST /command — the module-level
 * tests in knowledge.test.mjs and brief-import.test.mjs cover the logic itself.
 * Each test gets a throwaway $DSH_HOME.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { createKanbanService } from "../server/service.mjs";

/* ------------------------------ harness ------------------------------ */

function mockReq() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.headers = {};
  req.destroy = () => {
    req.destroyed = true;
  };
  return req;
}

class MockResponse extends EventEmitter {
  constructor() {
    super();
    this.status = null;
    this.body = "";
    this.headersSent = false;
    this.writableEnded = false;
  }

  writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
  }

  write(chunk) {
    this.body += String(chunk);
    return true;
  }

  end(chunk) {
    if (chunk !== undefined && chunk !== "") this.body += String(chunk);
    this.writableEnded = true;
  }

  flushHeaders() {}
}

async function command(service, op, payload = {}) {
  const req = mockReq();
  const res = new MockResponse();
  const route = "/command";
  const url = new URL(`http://plugin.local${route}`);
  const pending = service.handle(req, res, { route, url, method: "POST" });
  req.emit("data", Buffer.from(JSON.stringify({ op, payload })));
  req.emit("end");
  await pending;
  return { status: res.status, json: JSON.parse(res.body) };
}

async function getState(service) {
  const req = mockReq();
  const res = new MockResponse();
  const route = "/state";
  const url = new URL(`http://plugin.local${route}`);
  await service.handle(req, res, { route, url, method: "GET" });
  return JSON.parse(res.body);
}

async function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sk-workbench-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const service = createKanbanService({ ctx: { logger: { info() {}, warn() {} } } });
  await command(service, "settings.update", { patch: { autoScan: false } });
  t.after(() => {
    try {
      service.stop();
    } catch {
      /* already stopped */
    }
    fs.rmSync(home, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  return { home, service };
}

/* ------------------------------ knowledge ops ------------------------------ */

test("knowledge.create writes a global entry that knowledge.list returns", async (t) => {
  const { home, service } = await setup(t);
  const created = await command(service, "knowledge.create", {
    scope: "global", title: "官网 tab 结构约定", body: "五个 tab：描述、规格、视频、FAQ、评价。", tags: ["官网"],
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.data.entry.scope, "global");
  assert.ok(fs.existsSync(path.join(home, "workbench", "knowledge", "官网 tab 结构约定.md")));

  const listed = await command(service, "knowledge.list");
  assert.equal(listed.status, 200);
  assert.equal(listed.json.data.entries.length, 1);
  const [entry] = listed.json.data.entries;
  assert.equal(entry.title, "官网 tab 结构约定");
  assert.equal(entry.body, undefined, "the list carries an excerpt, not the body");
  assert.match(entry.excerpt, /五个 tab/);
  assert.ok(listed.json.data.globalDir.endsWith(path.join("workbench", "knowledge")));
});

test("knowledge.read returns the full body and knowledge.update edits it", async (t) => {
  const { service } = await setup(t);
  const created = await command(service, "knowledge.create", { scope: "global", title: "截单时间", body: "下午四点截单。" });
  const id = created.json.data.entry.id;

  const read = await command(service, "knowledge.read", { id });
  assert.equal(read.json.data.entry.body, "下午四点截单。");

  const updated = await command(service, "knowledge.update", { id, patch: { body: "改为下午五点截单。", tags: ["配送"] } });
  assert.equal(updated.json.data.entry.body, "改为下午五点截单。");
  assert.deepEqual(updated.json.data.entry.tags, ["配送"]);

  const archived = await command(service, "knowledge.archive", { id, archived: true });
  assert.equal(archived.json.data.entry.status, "archived");
});

test("knowledge.create refuses a cluster entry without an anchor task", async (t) => {
  const { service } = await setup(t);
  const result = await command(service, "knowledge.create", { scope: "cluster", title: "需要锚点", body: "正文" });
  assert.equal(result.status, 400);
  assert.equal(result.json.ok, false);
});

test("knowledge.visible shows cluster knowledge only to linked tasks", async (t) => {
  const { service } = await setup(t);
  const anchor = (await command(service, "task.create", { title: "官网配送改造 V2" })).json.data;
  const linked = (await command(service, "task.create", { title: "DOA 页面文案" })).json.data;
  const solo = (await command(service, "task.create", { title: "屏幕参数核对" })).json.data;

  // Manual cards have no workspace, so cluster/project knowledge needs one:
  // the anchor's path is empty here, which the op reports as an error.
  const refused = await command(service, "knowledge.create", {
    scope: "cluster", title: "B2B 文案口径", body: "批发客户用 B2B 口径。", anchor: anchor.id,
  });
  assert.equal(refused.status, 400, "a cluster entry needs a workspace folder to live in");

  const global = await command(service, "knowledge.create", { scope: "global", title: "通用文案口径", body: "统一用英式拼写。" });
  assert.equal(global.status, 200);

  await command(service, "task.relate", { id: anchor.id, type: "related", taskId: linked.id });

  for (const task of [anchor, linked, solo]) {
    const visible = await command(service, "knowledge.visible", { id: task.id });
    assert.equal(visible.status, 200);
    assert.deepEqual(visible.json.data.entries.map((entry) => entry.title), ["通用文案口径"]);
  }

  const missing = await command(service, "knowledge.visible", { id: "no-such-task" });
  assert.equal(missing.status, 404);
});

test("an unknown op is still rejected after the new ops are registered", async (t) => {
  const { service } = await setup(t);
  const result = await command(service, "knowledge.destroyEverything", {});
  assert.equal(result.status, 400);
  assert.equal(result.json.error, "unknown-op");
  const inherited = await command(service, "constructor", {});
  assert.equal(inherited.json.error, "unknown-op");
});

/* ------------------------------ brief import ------------------------------ */

const BRIEF = [
  "# 官网配送改造 V2",
  "本次改版覆盖运费与截单。",
  "- 梳理现行运费规则",
  "- 写 Delivery Policy 文案",
  "# DOA 页面文案",
  "- 补 B2B 口径",
].join("\n");

test("brief.parse previews pasted text without creating anything", async (t) => {
  const { service } = await setup(t);
  const parsed = await command(service, "brief.parse", { text: BRIEF });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.json.data.stats.tasks, 2);
  assert.equal(parsed.json.data.stats.subtasks, 3);
  assert.ok(parsed.json.data.rows.every((row) => row.checked));

  const state = await getState(service);
  assert.equal(state.tasks.length, 0, "parsing must not have created any task");
});

test("brief.parse reads a markdown file from disk", async (t) => {
  const { home, service } = await setup(t);
  const file = path.join(home, "任务书.md");
  fs.writeFileSync(file, BRIEF, "utf8");
  const parsed = await command(service, "brief.parse", { path: file });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.json.data.source, "任务书.md");
  assert.equal(parsed.json.data.stats.tasks, 2);
});

test("brief.parse reports a bad path instead of throwing", async (t) => {
  const { service } = await setup(t);
  const result = await command(service, "brief.parse", { path: "/definitely/not/here.md" });
  assert.equal(result.status, 400);
  assert.match(result.json.message, /找不到/);
});

test("brief.commit creates the checked rows with subtasks and a source trace", async (t) => {
  const { service } = await setup(t);
  const parsed = await command(service, "brief.parse", { text: BRIEF });
  const rows = parsed.json.data.rows;
  const committed = await command(service, "brief.commit", { rows, source: "任务书.md" });
  assert.equal(committed.status, 200);
  assert.equal(committed.json.data.created.length, 2);

  const state = await getState(service);
  assert.equal(state.tasks.length, 2, "both imported cards exist");
  const imported = state.tasks.find((task) => task.title === "官网配送改造 V2");
  assert.match(imported.notes, /来源：任务书\.md/);
  assert.match(imported.notes, /本次改版覆盖运费与截单/, "the brief's paragraph becomes the card description");
  assert.deepEqual(imported.subtasks.map((item) => item.text), ["梳理现行运费规则", "写 Delivery Policy 文案"]);
});

test("brief.commit skips rows with no title and refuses an empty selection", async (t) => {
  const { service } = await setup(t);
  const empty = await command(service, "brief.commit", { rows: [] });
  assert.equal(empty.status, 400);
  const blank = await command(service, "brief.commit", { rows: [{ key: "r1", title: "   " }] });
  assert.equal(blank.status, 400);
  assert.match(blank.json.message, /标题/);
});

test("brief.commit links in-batch dependencies after every card exists", async (t) => {
  const { service } = await setup(t);
  const rows = [
    { key: "r1", title: "写 Delivery Policy 文案", dependsOnKeys: ["r2"], subtasks: [] },
    { key: "r2", title: "梳理现行运费规则", dependsOnKeys: [], subtasks: [] },
  ];
  const committed = await command(service, "brief.commit", { rows, source: "任务书.csv" });
  assert.equal(committed.status, 200);
  const [policy, rules] = committed.json.data.created;
  const refreshed = await command(service, "task.update", { id: policy.id, patch: {} });
  const task = refreshed.json.data.task ?? refreshed.json.data;
  assert.deepEqual(task.relations, [{ type: "depends_on", taskId: rules.id }]);
});

test("brief.undo removes untouched imported cards and keeps edited ones", async (t) => {
  const { service } = await setup(t);
  const parsed = await command(service, "brief.parse", { text: BRIEF });
  const committed = await command(service, "brief.commit", { rows: parsed.json.data.rows, source: "任务书.md" });
  const ids = committed.json.data.created.map((task) => task.id);

  // Move one card on, so undo has something it must refuse to delete.
  await command(service, "task.move", { id: ids[0], status: "in_progress" });

  const undone = await command(service, "brief.undo", { ids });
  assert.equal(undone.status, 200);
  assert.deepEqual(undone.json.data.removed, [ids[1]]);
  assert.deepEqual(undone.json.data.kept.map((task) => task.id), [ids[0]]);

  const gone = await command(service, "task.update", { id: ids[1], patch: {} });
  assert.equal(gone.status, 404, "the undone card is really gone");
  const kept = await command(service, "task.update", { id: ids[0], patch: {} });
  assert.equal(kept.status, 200, "the edited card survived");
});

test("brief.undo validates its input", async (t) => {
  const { service } = await setup(t);
  assert.equal((await command(service, "brief.undo", { ids: [] })).status, 400);
  assert.equal((await command(service, "brief.undo", { ids: "nope" })).status, 400);
});
