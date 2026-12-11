/**
 * Super Kanban — task-brief import.
 *
 * Turns a written brief (Markdown, plain text, CSV/TSV or .docx) into a preview
 * of tasks and subtasks, which the user edits and confirms before anything is
 * written to the board. Nothing here mutates state: `parse` returns a preview,
 * and the caller commits the rows the user kept.
 *
 * Two deliberate choices:
 *   1. The structural parse is deterministic — headings, list items and table
 *      rows — so an import behaves the same way twice and is unit-testable. A
 *      model, when one is configured, only *enriches* rows (goal, acceptance,
 *      suggested dependencies); it never decides what the tasks are.
 *   2. Rows the parser is unsure about come back `suspicious` with a reason and
 *      are left unchecked in the UI, because a brief that silently turns half a
 *      sentence into a task card is worse than one that asks.
 *
 * No third-party dependencies: .docx is read with a minimal ZIP reader over
 * node:zlib, which is why .pdf is not supported (callers get a clear error
 * asking for .docx/.md or pasted text instead).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { t } from "./i18n.mjs";
import { badRequest, clipText } from "./http.mjs";

export const SUPPORTED_EXTENSIONS = Object.freeze([".md", ".markdown", ".txt", ".csv", ".tsv", ".docx"]);
export const BRIEF_BYTES_LIMIT = 4 * 1024 * 1024;
export const BRIEF_TEXT_LIMIT = 200_000;
export const ROW_LIMIT = 200;
export const TITLE_LIMIT = 80;

/* ------------------------------ .docx reading ------------------------------ */

/**
 * Locate one member of a ZIP archive and return its bytes.
 * Reads the central directory from the end of the file, as the format intends,
 * so a stray "PK" inside compressed data cannot be mistaken for a header.
 */
function readZipMember(buffer, wanted) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 66_000);
  for (let index = buffer.length - 22; index >= floor; index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw badRequest(t("文件不是有效的 docx"));
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (name === wanted) {
      if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
        throw badRequest(t("文件不是有效的 docx"));
      }
      const localName = buffer.readUInt16LE(localOffset + 26);
      const localExtra = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const slice = buffer.subarray(start, start + compressedSize);
      if (method === 0) return slice;
      if (method === 8) return zlib.inflateRawSync(slice);
      throw badRequest(t("docx 使用了不支持的压缩方式"));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw badRequest(t("docx 里找不到正文"));
}

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXmlText(value) {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (token, body) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : token;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : token;
    }
    return Object.hasOwn(XML_ENTITIES, body) ? XML_ENTITIES[body] : token;
  });
}

/**
 * Flatten WordprocessingML into text, keeping the structure the parser needs:
 * each paragraph becomes a line, and a Heading N style becomes Markdown "#"s so
 * the same outline parser handles Markdown and Word identically.
 */
export function docxToText(buffer) {
  const xml = readZipMember(buffer, "word/document.xml").toString("utf8");
  const paragraphs = xml.split(/<w:p[ >]/).slice(1);
  const lines = [];
  for (const chunk of paragraphs) {
    const paragraph = chunk.slice(0, chunk.indexOf("</w:p>") >= 0 ? chunk.indexOf("</w:p>") : undefined);
    const styleMatch = /<w:pStyle[^>]*w:val="([^"]*)"/.exec(paragraph);
    const style = styleMatch ? styleMatch[1] : "";
    const numbered = /<w:numPr[ >]/.test(paragraph);
    let text = "";
    for (const run of paragraph.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
      text += decodeXmlText(run[1]);
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const heading = /^Heading(\d)$/i.exec(style) || /^(\d)$/.exec(style.replace(/^heading/i, ""));
    if (heading) {
      lines.push(`${"#".repeat(Math.min(6, Number(heading[1]) || 1))} ${text}`);
    } else if (numbered) {
      lines.push(`- ${text}`);
    } else {
      lines.push(text);
    }
  }
  return lines.join("\n");
}

/* ------------------------------ file reading ------------------------------ */

/**
 * Read a brief from disk and return plain text plus the detected format.
 * The plugin is owner-only, so the user's own absolute path is acceptable input;
 * size is capped and directories, unknown extensions and .pdf are refused with
 * an actionable message.
 */
export function readBriefFile(filePath, { limit = BRIEF_BYTES_LIMIT } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) throw badRequest(t("请提供任务书文件路径"));
  const target = path.resolve(filePath.trim());
  // What the path *is* comes before what its name suggests, so pointing at a
  // folder says "that is a folder" instead of "unsupported file type".
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw badRequest(t("找不到任务书文件：{0}", [target]));
  }
  if (stat.isDirectory()) throw badRequest(t("这是一个目录，请指向具体文件"));
  const extension = path.extname(target).toLowerCase();
  if (extension === ".pdf") throw badRequest(t("暂不支持 PDF，请导出为 docx 或 Markdown，或直接粘贴正文"));
  if (!SUPPORTED_EXTENSIONS.includes(extension)) {
    throw badRequest(t("不支持的文件类型 {0}，支持：{1}", [extension || "?", SUPPORTED_EXTENSIONS.join(" ")]));
  }
  if (stat.size > limit) throw badRequest(t("任务书文件过大（上限 {0} MB）", [Math.floor(limit / (1024 * 1024))]));
  const bytes = fs.readFileSync(target);
  if (extension === ".docx") return { text: docxToText(bytes), format: "docx", source: path.basename(target), path: target };
  const text = bytes.toString("utf8").replace(/^﻿/, "");
  const format = extension === ".csv" || extension === ".tsv" ? "table" : "outline";
  return { text, format, source: path.basename(target), path: target };
}

/* ------------------------------ outline parsing ------------------------------ */

const LIST_PATTERN = /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|[一二三四五六七八九十]+[、.]\s*)/;
const SENTENCE_SPLIT = /[。；;]\s*\S/;

function cleanTitle(raw) {
  return String(raw || "")
    .replace(LIST_PATTERN, "")
    .replace(/^#+\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Flag rows the parser is not confident about. The reason is shown next to the
 * row in the preview, and a flagged row starts unchecked.
 *
 * @returns {string} reason, or "" when the row looks clean
 */
export function suspicionOf(title, { hasChildren = false, level = 1 } = {}) {
  const text = String(title || "").trim();
  if (!text) return t("空标题");
  if (text.length < 4) return t("标题过短，可能是误识别");
  if (text.length > TITLE_LIMIT) return t("标题过长，已截断，请确认");
  if (SENTENCE_SPLIT.test(text)) return t("一行里似乎有多件事，建议拆开");
  if (/^(?:备注|说明|注意|背景|附录|参考)[:：]?$/.test(text)) return t("看起来是说明性段落，不是任务");
  if (level === 1 && !hasChildren) return t("没有解析出分任务，请确认这是一个完整任务");
  return "";
}

/**
 * Parse a heading/list outline into task rows.
 * Headings become tasks; deeper headings and list items become their subtasks.
 * Paragraphs that are neither become the preceding row's description.
 */
export function parseOutline(text, { limit = ROW_LIMIT } = {}) {
  const lines = String(text || "").split(/\r?\n/);
  const rows = [];
  let current = null;
  let lineNumber = 0;
  for (const line of lines) {
    lineNumber += 1;
    const trimmed = line.trim();
    if (!trimmed || /^[-=*_]{3,}$/.test(trimmed)) continue;
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    const isList = LIST_PATTERN.test(line);
    if (headingMatch) {
      const depth = headingMatch[1].length;
      const title = cleanTitle(headingMatch[2]);
      if (!title) continue;
      // The shallowest heading level seen so far defines "task"; anything
      // deeper is a subtask of the task above it.
      const topDepth = rows.length ? rows[0].depth : depth;
      if (depth <= topDepth || !current) {
        current = { kind: "task", depth, title, line: lineNumber, children: [], description: "" };
        rows.push(current);
      } else {
        current.children.push({ title, line: lineNumber });
      }
      continue;
    }
    if (isList && current) {
      const title = cleanTitle(line);
      if (title) current.children.push({ title, line: lineNumber });
      continue;
    }
    if (isList && !current) {
      current = { kind: "task", depth: 1, title: cleanTitle(line), line: lineNumber, children: [], description: "" };
      rows.push(current);
      continue;
    }
    if (current && !current.description) current.description = trimmed.slice(0, 400);
    if (rows.length >= limit) break;
  }
  return rows.slice(0, limit);
}

/* ------------------------------ table parsing ------------------------------ */

const COLUMN_ALIASES = Object.freeze({
  title: ["标题", "名称", "任务", "任务名", "事项", "title", "name", "task"],
  owner: ["负责", "负责人", "owner", "assignee"],
  depends: ["依赖", "前置", "前置任务", "depends", "dependency", "blocked by"],
  due: ["截止", "期限", "到期", "due", "deadline", "due date"],
  priority: ["优先级", "priority"],
  note: ["说明", "备注", "描述", "note", "notes", "description"],
});

function splitRow(line, delimiter) {
  if (delimiter !== ",") return line.split(delimiter);
  // Minimal RFC4180: quoted fields may contain the delimiter and "" escapes.
  const fields = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          field += '"';
          index += 1;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") {
      fields.push(field);
      field = "";
    } else field += char;
  }
  fields.push(field);
  return fields;
}

/**
 * Map a header cell to a known column, or "" when it is unrecognized.
 *
 * Exact matches win outright, and substring matches are tried longest alias
 * first: "前置任务" must resolve to `depends`, not to `title` just because
 * "任务" is also a title alias.
 */
export function matchColumn(header) {
  const text = String(header || "").trim().toLowerCase().replace(/[()（）\s]/g, "");
  if (!text) return "";
  const pairs = [];
  for (const [column, aliases] of Object.entries(COLUMN_ALIASES)) {
    for (const alias of aliases) {
      if (text === alias) return column;
      pairs.push({ column, alias });
    }
  }
  pairs.sort((a, b) => b.alias.length - a.alias.length);
  for (const { column, alias } of pairs) {
    if (text.includes(alias)) return column;
  }
  return "";
}

/**
 * Parse a delimited table into task rows: one row per line, with unrecognized
 * header names reported rather than dropped.
 */
export function parseTable(text, { limit = ROW_LIMIT } = {}) {
  const lines = String(text || "").split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return { rows: [], unmapped: [] };
  const delimiter = lines[0].includes("\t") ? "\t" : lines[0].includes("|") && !lines[0].includes(",") ? "|" : ",";
  const headers = splitRow(lines[0], delimiter).map((cell) => cell.trim().replace(/^\||\|$/g, "").trim());
  const columns = headers.map(matchColumn);
  const unmapped = headers.filter((header, index) => header && !columns[index]);
  if (!columns.includes("title")) {
    // No recognizable title column: treat the first column as the title so the
    // import still works, and say so through `unmapped`.
    columns[0] = "title";
  }
  const rows = [];
  for (let index = 1; index < lines.length && rows.length < limit; index += 1) {
    const line = lines[index];
    if (/^[\s|:-]+$/.test(line)) continue; // Markdown table separator
    const cells = splitRow(line, delimiter).map((cell) => cell.trim().replace(/^\||\|$/g, "").trim());
    const record = {};
    columns.forEach((column, position) => {
      if (column && cells[position]) record[column] = cells[position];
    });
    const title = cleanTitle(record.title);
    if (!title) continue;
    rows.push({
      kind: "task",
      depth: 1,
      title,
      line: index + 1,
      children: [],
      description: record.note || "",
      owner: record.owner || "",
      dueDate: normalizeDue(record.due),
      priority: normalizePriority(record.priority),
      dependsOnTitle: record.depends || "",
    });
  }
  return { rows, unmapped };
}

function normalizeDue(value) {
  const text = String(value || "").trim().replace(/[/.]/g, "-");
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (!match) return "";
  const [, year, month, day] = match;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizePriority(value) {
  const text = String(value || "").trim().toUpperCase();
  if (/^P[0-3]$/.test(text)) return text;
  if (/^(高|HIGH)$/.test(text)) return "P1";
  if (/^(中|MEDIUM|MED)$/.test(text)) return "P2";
  if (/^(低|LOW)$/.test(text)) return "P3";
  if (/^(紧急|URGENT|CRITICAL)$/.test(text)) return "P0";
  return "";
}

/* ------------------------------ preview ------------------------------ */

/**
 * Build the preview the UI shows. Every row carries its source line, a checked
 * flag and, when the parser is unsure, the reason it is unchecked.
 *
 * @param {{text: string, format?: string, source?: string, path?: string}} brief
 * @returns {{source: string, format: string, rows: Array<object>, unmapped: string[], stats: object}}
 */
export function buildPreview(brief, { limit = ROW_LIMIT } = {}) {
  const text = String(brief?.text || "");
  if (!text.trim()) throw badRequest(t("任务书内容为空"));
  if (text.length > BRIEF_TEXT_LIMIT) throw badRequest(t("任务书内容过长，请拆分后再导入"));
  const format = brief?.format === "table" ? "table" : "outline";
  const parsed = format === "table" ? parseTable(text, { limit }) : { rows: parseOutline(text, { limit }), unmapped: [] };
  const rows = parsed.rows.map((row, index) => {
    const suspicion = suspicionOf(row.title, { hasChildren: row.children.length > 0, level: 1 });
    return {
      key: `r${index + 1}`,
      kind: "task",
      title: clipText(row.title, TITLE_LIMIT),
      description: row.description || "",
      owner: row.owner || "",
      dueDate: row.dueDate || "",
      priority: row.priority || "",
      dependsOnTitle: row.dependsOnTitle || "",
      line: row.line,
      subtasks: row.children.slice(0, 100).map((child, childIndex) => ({
        key: `r${index + 1}s${childIndex + 1}`,
        title: clipText(child.title, TITLE_LIMIT),
        line: child.line,
        suspicion: suspicionOf(child.title, { hasChildren: true, level: 2 }),
      })),
      suspicion,
      checked: !suspicion,
    };
  });
  return {
    source: brief?.source || t("粘贴的文本"),
    path: brief?.path || "",
    format,
    rows,
    unmapped: parsed.unmapped || [],
    stats: {
      tasks: rows.length,
      subtasks: rows.reduce((total, row) => total + row.subtasks.length, 0),
      flagged: rows.filter((row) => row.suspicion).length,
      truncated: parsed.rows.length >= limit,
    },
  };
}

/**
 * Resolve each row's `dependsOnTitle` against the other rows in the same
 * preview, so a table that says "依赖: 梳理现行运费规则" becomes a real link
 * after the cards exist. Unresolved names are reported, never guessed.
 */
export function resolveDependencies(rows) {
  const byTitle = new Map();
  for (const row of rows) byTitle.set(row.title.trim(), row.key);
  const unresolved = [];
  for (const row of rows) {
    row.dependsOnKeys = [];
    for (const name of String(row.dependsOnTitle || "").split(/[,，;；]/)) {
      const wanted = name.trim();
      if (!wanted) continue;
      const key = byTitle.get(wanted);
      if (key && key !== row.key) row.dependsOnKeys.push(key);
      else unresolved.push({ row: row.key, name: wanted });
    }
  }
  return unresolved;
}
