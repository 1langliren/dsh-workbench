/**
 * Super Kanban — shared knowledge base.
 *
 * Entries are plain Markdown files with a small YAML frontmatter, stored in two
 * places and never in state.json:
 *   <dshHome>/workbench/knowledge/      scope: global   — visible to every task
 *   <workspacePath>/.dsh/knowledge/     scope: project  — visible inside that workspace
 *                                       scope: cluster  — visible to the anchor task's
 *                                                         `related`/`parent` component
 *
 * Why files and not the board store: the agent and the user both write knowledge,
 * often from different sessions at the same time. One file per entry means two
 * concurrent writes touch different files instead of racing for one document, the
 * user can edit entries in any editor, and a workspace's knowledge travels with
 * its git repo. There is deliberately no index: scope lives in each file's
 * frontmatter, so the directory is the only source of truth.
 *
 * Boundary: this module owns frontmatter parsing, filesystem layout and scope
 * matching. It does not know about HTTP or the board state; callers pass the task
 * list in and get plain objects back, which is what makes it unit-testable.
 */

import fs from "node:fs";
import path from "node:path";
import { t } from "./i18n.mjs";
import { badRequest, notFound } from "./http.mjs";
import { todayKey } from "./store.mjs";

export const SCOPES = Object.freeze(["global", "project", "cluster"]);
export const STATUSES = Object.freeze(["active", "archived"]);
/** Relation types that make two tasks share cluster knowledge. */
export const CLUSTER_RELATIONS = Object.freeze(["related", "parent"]);

export const TITLE_LIMIT = 80;
export const BODY_LIMIT = 20_000;
export const TAG_COUNT_LIMIT = 6;
export const TAG_TEXT_LIMIT = 16;
export const CLUSTER_LABEL_LIMIT = 40;
/** Hard caps so a stray directory can never stall the board. */
export const ENTRY_COUNT_LIMIT = 2000;
export const FILE_BYTES_LIMIT = 256 * 1024;

const KNOWN_KEYS = Object.freeze([
  "scope", "cluster", "anchor", "title", "source_session",
  "created", "updated", "tags", "status",
]);

/* ------------------------------ frontmatter ------------------------------ */

/**
 * Split a knowledge file into its frontmatter block and body.
 * A file without frontmatter is still readable: everything becomes the body.
 *
 * @param {string} text raw file contents
 * @returns {{raw: Record<string,string>, body: string, hadFrontmatter: boolean}}
 */
export function splitFrontmatter(text) {
  const source = typeof text === "string" ? text.replace(/^﻿/, "") : "";
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { raw: {}, body: source.trim(), hadFrontmatter: false };
  const raw = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!KNOWN_KEYS.includes(key)) continue;
    raw[key] = line.slice(separator + 1).trim();
  }
  return { raw, body: source.slice(match[0].length).trim(), hadFrontmatter: true };
}

/** Parse the frontmatter's `[a, b]` list form (bare scalars count as one item). */
function parseList(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return [];
  const inner = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function unquote(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.replace(/^["']|["']$/g, "");
}

function clip(value, max) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > max ? text.slice(0, max) : text;
}

/** ISO date (YYYY-MM-DD) for today, or "" when the value is unusable. */
function normalizeDate(value, fallback) {
  const text = unquote(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : fallback;
}

/**
 * Normalize a parsed frontmatter block into the entry shape the board uses.
 * Unknown or malformed values fall back to safe defaults rather than throwing:
 * a hand-edited file should never take the knowledge view down.
 */
export function normalizeMeta(raw, { fallbackTitle = "", now = Date.now() } = {}) {
  const scope = SCOPES.includes(unquote(raw?.scope)) ? unquote(raw.scope) : "project";
  const status = STATUSES.includes(unquote(raw?.status)) ? unquote(raw.status) : "active";
  const today = todayKey(now);
  const created = normalizeDate(raw?.created, today);
  return {
    scope,
    cluster: clip(unquote(raw?.cluster), CLUSTER_LABEL_LIMIT),
    anchor: clip(unquote(raw?.anchor), 200),
    title: clip(unquote(raw?.title), TITLE_LIMIT) || clip(fallbackTitle, TITLE_LIMIT),
    sourceSession: clip(unquote(raw?.source_session), 200),
    created,
    updated: normalizeDate(raw?.updated, created),
    tags: parseList(raw?.tags).slice(0, TAG_COUNT_LIMIT).map((tag) => clip(tag, TAG_TEXT_LIMIT)).filter(Boolean),
    status,
  };
}

/** Render an entry back to file text. Key order is stable so diffs stay small. */
export function serializeEntry(meta, body) {
  const lines = ["---"];
  lines.push(`scope: ${meta.scope}`);
  if (meta.cluster) lines.push(`cluster: ${meta.cluster}`);
  if (meta.anchor) lines.push(`anchor: ${meta.anchor}`);
  lines.push(`title: ${meta.title}`);
  if (meta.sourceSession) lines.push(`source_session: ${meta.sourceSession}`);
  lines.push(`created: ${meta.created}`);
  lines.push(`updated: ${meta.updated}`);
  lines.push(`tags: [${meta.tags.join(", ")}]`);
  lines.push(`status: ${meta.status}`);
  lines.push("---", "");
  return `${lines.join("\n")}${String(body || "").trim()}\n`;
}

/* ------------------------------ file naming ------------------------------ */

/**
 * Turn a title into a filename. CJK and letters are kept as typed; path
 * separators, control characters and Windows-reserved characters are dropped so
 * a title can never escape its directory or produce an unopenable file.
 */
export function safeFileName(title) {
  const base = String(title || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, " ")
    .split(/\s+/)
    // Drop dot-only words ("." / ".."): a title may legitimately contain dots
    // ("v2.0 规则"), but a bare dot run is only ever a path fragment.
    .filter((word) => word && !/^\.+$/.test(word))
    .join(" ")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 60)
    .trim();
  return base || "untitled";
}

/** Append -2, -3 … until the name is free (case-insensitive: Windows). */
function uniqueFileName(dir, base) {
  const taken = new Set();
  try {
    for (const name of fs.readdirSync(dir)) taken.add(name.toLowerCase());
  } catch {
    /* directory created on write */
  }
  if (!taken.has(`${base}.md`.toLowerCase())) return `${base}.md`;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}.md`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  throw badRequest(t("同名知识条目过多，请改个标题"));
}

/* ------------------------------ entry ids ------------------------------ */

/**
 * Entry ids are opaque: base64url of "<kind>|<dir>|<filename>". They contain no
 * "/" so they survive `decodeId`, and every id is re-validated against the
 * allowed directories on the way back in — an id can never name a path outside
 * the knowledge folders.
 */
export function encodeEntryId(kind, dir, file) {
  return Buffer.from(`${kind}|${dir}|${file}`, "utf8").toString("base64url");
}

export function decodeEntryId(id) {
  if (typeof id !== "string" || !id || id.length > 2000) return null;
  let decoded;
  try {
    decoded = Buffer.from(id, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const first = decoded.indexOf("|");
  const last = decoded.lastIndexOf("|");
  if (first <= 0 || last <= first) return null;
  const kind = decoded.slice(0, first);
  const dir = decoded.slice(first + 1, last);
  const file = decoded.slice(last + 1);
  if (kind !== "global" && kind !== "workspace") return null;
  if (!file.endsWith(".md") || file.includes("/") || file.includes("\\") || file.includes("\0")) return null;
  if (file.startsWith(".")) return null;
  return { kind, dir, file };
}

/* ------------------------------ cluster graph ------------------------------ */

/**
 * Every task reachable from `taskId` through `related`/`parent` links, the task
 * itself included. This is the "linked tasks share knowledge, unlinked ones do
 * not" rule: cluster knowledge is anchored to a task, and a second task sees it
 * only once the two are actually linked on the board.
 *
 * @param {Array<{id: string, relations?: Array<{type: string, taskId: string}>}>} tasks
 * @param {string} taskId
 * @returns {Set<string>}
 */
export function clusterMembers(tasks, taskId) {
  const members = new Set();
  if (typeof taskId !== "string" || !taskId) return members;
  const list = Array.isArray(tasks) ? tasks : [];
  const outgoing = new Map();
  for (const task of list) {
    if (!task?.id) continue;
    for (const link of Array.isArray(task.relations) ? task.relations : []) {
      if (!CLUSTER_RELATIONS.includes(link?.type) || typeof link?.taskId !== "string") continue;
      if (!outgoing.has(task.id)) outgoing.set(task.id, new Set());
      if (!outgoing.has(link.taskId)) outgoing.set(link.taskId, new Set());
      outgoing.get(task.id).add(link.taskId);
      outgoing.get(link.taskId).add(task.id);
    }
  }
  const pending = [taskId];
  while (pending.length) {
    const current = pending.pop();
    if (members.has(current)) continue;
    members.add(current);
    for (const next of outgoing.get(current) || []) {
      if (!members.has(next)) pending.push(next);
    }
  }
  return members;
}

/**
 * Filter entries down to the ones a task may see.
 *   global  → always
 *   project → the entry lives in this task's workspace folder
 *   cluster → the entry's anchor task is in this task's linked component
 * An archived entry is never injected; a cluster entry whose anchor no longer
 * exists is orphaned and shown only in the knowledge view, never injected.
 */
export function visibleFor(entries, { task, tasks } = {}) {
  if (!task?.id) return [];
  const workspace = task.workspacePath ? path.resolve(task.workspacePath) : "";
  const cluster = clusterMembers(tasks, task.id);
  const known = new Set((Array.isArray(tasks) ? tasks : []).map((item) => item?.id).filter(Boolean));
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (entry?.status !== "active") return false;
    if (entry.scope === "global") return true;
    if (!workspace || !entry.workspacePath || path.resolve(entry.workspacePath) !== workspace) return false;
    if (entry.scope === "project") return true;
    if (entry.scope !== "cluster") return false;
    if (!entry.anchor || !known.has(entry.anchor)) return false;
    return cluster.has(entry.anchor);
  });
}

/**
 * Entries that share a tag, grouped for human review. The board never decides
 * which of two statements is right: it only surfaces the pairs worth checking.
 */
export function findConflicts(entries) {
  const byTag = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.status !== "active") continue;
    for (const tag of entry.tags || []) {
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag).push({ id: entry.id, title: entry.title, scope: entry.scope, updated: entry.updated });
    }
  }
  const groups = [];
  for (const [tag, items] of byTag) {
    if (items.length < 2) continue;
    groups.push({ tag, entries: items.sort((a, b) => String(b.updated).localeCompare(String(a.updated))) });
  }
  return groups.sort((a, b) => b.entries.length - a.entries.length || a.tag.localeCompare(b.tag));
}

/* ------------------------------ store ------------------------------ */

/**
 * Filesystem-backed knowledge store.
 *
 * @param {{dshHome: string, logger?: {warn?: Function}}} options
 */
export function createKnowledgeStore({ dshHome, logger } = {}) {
  const globalDir = path.join(dshHome, "workbench", "knowledge");
  const logWarn = (message) => {
    try {
      logger?.warn?.(message);
    } catch {
      /* logging must never break a request */
    }
  };

  const workspaceDir = (workspacePath) =>
    workspacePath ? path.join(path.resolve(workspacePath), ".dsh", "knowledge") : "";

  /** Resolve a file inside an allowed directory, refusing anything that escapes it. */
  function resolveInside(dir, file) {
    const target = path.resolve(dir, file);
    const root = path.resolve(dir) + path.sep;
    if (!target.startsWith(root)) throw badRequest(t("无效的知识条目路径"));
    return target;
  }

  function readDir(dir, { kind, workspacePath = "" }) {
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") logWarn(`[super-kanban] knowledge read failed: ${error?.code || "unknown"}`);
      return [];
    }
    const entries = [];
    for (const dirent of names) {
      if (entries.length >= ENTRY_COUNT_LIMIT) break;
      if (!dirent.isFile()) continue;
      const file = dirent.name;
      if (!file.endsWith(".md") || file.startsWith(".") || file.startsWith("_")) continue;
      let text;
      try {
        const target = resolveInside(dir, file);
        if (fs.statSync(target).size > FILE_BYTES_LIMIT) {
          logWarn(`[super-kanban] knowledge entry too large, skipped: ${file}`);
          continue;
        }
        text = fs.readFileSync(target, "utf8");
      } catch (error) {
        logWarn(`[super-kanban] knowledge entry unreadable (${error?.code || "unknown"}): ${file}`);
        continue;
      }
      const { raw, body } = splitFrontmatter(text);
      const meta = normalizeMeta(raw, { fallbackTitle: file.replace(/\.md$/, "") });
      // A global-folder entry is global whatever its frontmatter claims, and a
      // workspace entry can never promote itself to global.
      const scope = kind === "global" ? "global" : meta.scope === "global" ? "project" : meta.scope;
      entries.push({
        ...meta,
        scope,
        id: encodeEntryId(kind, dir, file),
        file,
        kind,
        workspacePath: kind === "global" ? "" : path.resolve(workspacePath),
        body: body.length > BODY_LIMIT ? body.slice(0, BODY_LIMIT) : body,
      });
    }
    return entries;
  }

  /**
   * All entries visible to the board: the global folder plus every workspace
   * folder passed in. Duplicate workspace paths are read once.
   */
  function list({ workspacePaths = [] } = {}) {
    const entries = readDir(globalDir, { kind: "global" });
    const seen = new Set();
    for (const workspacePath of workspacePaths) {
      if (!workspacePath) continue;
      const resolved = path.resolve(workspacePath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      entries.push(...readDir(workspaceDir(resolved), { kind: "workspace", workspacePath: resolved }));
    }
    return entries;
  }

  function find(id, { workspacePaths = [] } = {}) {
    const decoded = decodeEntryId(id);
    if (!decoded) throw badRequest(t("无效的知识条目"));
    const allowed = new Set([path.resolve(globalDir)]);
    for (const workspacePath of workspacePaths) {
      if (workspacePath) allowed.add(path.resolve(workspaceDir(workspacePath)));
    }
    if (!allowed.has(path.resolve(decoded.dir))) throw notFound(t("知识条目不存在"));
    const target = resolveInside(decoded.dir, decoded.file);
    let text;
    try {
      text = fs.readFileSync(target, "utf8");
    } catch {
      throw notFound(t("知识条目不存在"));
    }
    const { raw, body } = splitFrontmatter(text);
    const meta = normalizeMeta(raw, { fallbackTitle: decoded.file.replace(/\.md$/, "") });
    return {
      ...meta,
      scope: decoded.kind === "global" ? "global" : meta.scope === "global" ? "project" : meta.scope,
      id,
      file: decoded.file,
      kind: decoded.kind,
      dir: decoded.dir,
      target,
      workspacePath: decoded.kind === "global" ? "" : path.resolve(decoded.dir, "..", ".."),
      body,
    };
  }

  /**
   * Write a new entry. Always a new file — never an append to an existing one —
   * so two sessions saving knowledge at the same time cannot overwrite each other.
   */
  function create({ scope, cluster, anchor, title, body, tags, sourceSession, workspacePath, now = Date.now() } = {}) {
    const wanted = SCOPES.includes(scope) ? scope : "project";
    if (wanted !== "global" && !workspacePath) throw badRequest(t("该作用域需要指定工作区"));
    if (wanted === "cluster" && !anchor) throw badRequest(t("簇级知识需要指定锚点任务"));
    const cleanTitle = clip(title, TITLE_LIMIT);
    if (!cleanTitle) throw badRequest(t("知识条目需要标题"));
    const text = String(body || "").trim();
    if (!text) throw badRequest(t("知识条目需要正文"));
    if (text.length > BODY_LIMIT) throw badRequest(t("知识条目正文过长"));

    const dir = wanted === "global" ? globalDir : workspaceDir(workspacePath);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw badRequest(t("无法创建知识库目录：{0}", [String(error?.code || error)]));
    }
    const today = todayKey(now);
    const meta = {
      scope: wanted,
      cluster: clip(cluster, CLUSTER_LABEL_LIMIT),
      anchor: wanted === "cluster" ? clip(anchor, 200) : "",
      title: cleanTitle,
      sourceSession: clip(sourceSession, 200),
      created: today,
      updated: today,
      tags: (Array.isArray(tags) ? tags : []).slice(0, TAG_COUNT_LIMIT).map((tag) => clip(tag, TAG_TEXT_LIMIT)).filter(Boolean),
      status: "active",
    };
    const file = uniqueFileName(dir, safeFileName(cleanTitle));
    const target = resolveInside(dir, file);
    // wx: refuse to clobber a file that appeared between the scan and the write.
    fs.writeFileSync(target, serializeEntry(meta, text), { encoding: "utf8", mode: 0o600, flag: "wx" });
    const kind = wanted === "global" ? "global" : "workspace";
    return {
      ...meta,
      id: encodeEntryId(kind, dir, file),
      file,
      kind,
      workspacePath: wanted === "global" ? "" : path.resolve(workspacePath),
      body: text,
    };
  }

  /**
   * Edit one entry in place. The caller must name the entry; nothing here ever
   * guesses which of several similar entries was meant.
   */
  function update(id, patch = {}, { workspacePaths = [], now = Date.now() } = {}) {
    const entry = find(id, { workspacePaths });
    const meta = {
      scope: entry.scope,
      cluster: Object.hasOwn(patch, "cluster") ? clip(patch.cluster, CLUSTER_LABEL_LIMIT) : entry.cluster,
      anchor: Object.hasOwn(patch, "anchor") ? clip(patch.anchor, 200) : entry.anchor,
      title: Object.hasOwn(patch, "title") ? clip(patch.title, TITLE_LIMIT) || entry.title : entry.title,
      sourceSession: entry.sourceSession,
      created: entry.created,
      updated: todayKey(now),
      tags: Object.hasOwn(patch, "tags")
        ? (Array.isArray(patch.tags) ? patch.tags : []).slice(0, TAG_COUNT_LIMIT).map((tag) => clip(tag, TAG_TEXT_LIMIT)).filter(Boolean)
        : entry.tags,
      status: STATUSES.includes(patch.status) ? patch.status : entry.status,
    };
    if (Object.hasOwn(patch, "scope") && SCOPES.includes(patch.scope)) {
      if (entry.kind === "global" && patch.scope !== "global") throw badRequest(t("全局条目需先移动到工作区"));
      if (entry.kind === "workspace" && patch.scope === "global") throw badRequest(t("工作区条目不能直接设为全局"));
      meta.scope = patch.scope;
    }
    if (meta.scope === "cluster" && !meta.anchor) throw badRequest(t("簇级知识需要指定锚点任务"));
    const body = Object.hasOwn(patch, "body") ? String(patch.body || "").trim() : entry.body;
    if (!body) throw badRequest(t("知识条目需要正文"));
    if (body.length > BODY_LIMIT) throw badRequest(t("知识条目正文过长"));
    fs.writeFileSync(entry.target, serializeEntry(meta, body), { encoding: "utf8", mode: 0o600 });
    return { ...entry, ...meta, body };
  }

  /** Archive or un-archive an entry. Archiving never deletes the file. */
  function archive(id, archived, options = {}) {
    return update(id, { status: archived === false ? "active" : "archived" }, options);
  }

  return { globalDir, workspaceDir, list, find, create, update, archive };
}
