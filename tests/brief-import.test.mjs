/**
 * Hermetic tests for task-brief import (server/brief-import.mjs).
 *
 * The .docx cases build a real ZIP in a temp dir with node:zlib, so the minimal
 * archive reader is exercised end to end without a fixture binary in the repo.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  readBriefFile,
  docxToText,
  parseOutline,
  parseTable,
  matchColumn,
  suspicionOf,
  buildPreview,
  resolveDependencies,
  SUPPORTED_EXTENSIONS,
} from "../server/brief-import.mjs";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sk-brief-"));
}

/* ------------------------------ minimal docx writer ------------------------------ */

/** Build a one-member ZIP (deflated), which is all a .docx needs to be readable. */
function buildZip(name, contents) {
  const nameBytes = Buffer.from(name, "utf8");
  const raw = Buffer.from(contents, "utf8");
  const deflated = zlib.deflateRawSync(raw);
  const crc = zlib.crc32 ? zlib.crc32(raw) : crc32(raw);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(deflated.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(deflated.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);

  const centralOffset = local.length + nameBytes.length + deflated.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBytes.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  return Buffer.concat([local, nameBytes, deflated, central, nameBytes, eocd]);
}

/** CRC-32 fallback for Node builds without zlib.crc32. */
function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

const DOCX_XML = `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>官网配送改造 V2</w:t></w:r></w:p>
<w:p><w:r><w:t>本次改版覆盖运费与截单。</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>梳理现行运费规则</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>写 Delivery Policy </w:t></w:r><w:r><w:t>文案</w:t></w:r></w:p>
<w:p><w:r><w:t>Ben &amp; Jerry&apos;s</w:t></w:r></w:p>
</w:body></w:document>`;

/* ------------------------------ docx ------------------------------ */

test("docxToText turns headings into # and numbered paragraphs into list items", () => {
  const text = docxToText(buildZip("word/document.xml", DOCX_XML));
  const lines = text.split("\n");
  assert.equal(lines[0], "# 官网配送改造 V2");
  assert.equal(lines[1], "本次改版覆盖运费与截单。");
  assert.equal(lines[2], "- 梳理现行运费规则");
  assert.equal(lines[3], "- 写 Delivery Policy 文案", "runs inside one paragraph are joined");
  assert.equal(lines[4], "Ben & Jerry's", "xml entities are decoded");
});

test("docxToText refuses an archive that is not a docx", () => {
  assert.throws(() => docxToText(Buffer.from("not a zip at all")), /docx/);
  assert.throws(() => docxToText(buildZip("other.xml", "<a/>")), /正文/);
});

test("readBriefFile reads a docx from disk and reports its format", () => {
  const dir = tempDir();
  const file = path.join(dir, "任务书.docx");
  fs.writeFileSync(file, buildZip("word/document.xml", DOCX_XML));
  const brief = readBriefFile(file);
  assert.equal(brief.format, "docx");
  assert.equal(brief.source, "任务书.docx");
  assert.match(brief.text, /官网配送改造/);
});

test("readBriefFile gives actionable errors for pdf, unknown types and missing files", () => {
  const dir = tempDir();
  // The files must exist: a path that is simply absent is reported as missing,
  // which is the more accurate answer than a verdict on its extension.
  fs.writeFileSync(path.join(dir, "x.pdf"), "%PDF-1.4");
  fs.writeFileSync(path.join(dir, "x.pages"), "whatever");
  assert.throws(() => readBriefFile(path.join(dir, "x.pdf")), /PDF/);
  assert.throws(() => readBriefFile(path.join(dir, "x.pages")), /不支持的文件类型/);
  assert.throws(() => readBriefFile(path.join(dir, "missing.md")), /找不到/);
  assert.throws(() => readBriefFile(dir), /目录/);
  assert.throws(() => readBriefFile("  "), /路径/);
  assert.ok(SUPPORTED_EXTENSIONS.includes(".docx"));
});

test("readBriefFile refuses a file over the size cap", () => {
  const dir = tempDir();
  const file = path.join(dir, "big.md");
  fs.writeFileSync(file, "x".repeat(2048));
  assert.throws(() => readBriefFile(file, { limit: 1024 }), /过大/);
});

/* ------------------------------ outline ------------------------------ */

const OUTLINE = [
  "# 官网配送改造 V2",
  "本次改版覆盖运费与截单。",
  "## 梳理现行运费规则",
  "- 写 Delivery Policy 文案",
  "- [ ] 前端落地",
  "# DOA 页面文案",
  "1. 补 B2B 口径",
  "2. 补 B2C 口径",
].join("\n");

test("parseOutline makes top headings tasks and deeper lines subtasks", () => {
  const rows = parseOutline(OUTLINE);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, "官网配送改造 V2");
  assert.equal(rows[0].description, "本次改版覆盖运费与截单。");
  assert.deepEqual(rows[0].children.map((child) => child.title), ["梳理现行运费规则", "写 Delivery Policy 文案", "前端落地"]);
  assert.deepEqual(rows[1].children.map((child) => child.title), ["补 B2B 口径", "补 B2C 口径"]);
  assert.equal(rows[0].line, 1, "source line is kept for the original-text view");
});

test("parseOutline handles a brief that is only a list", () => {
  const rows = parseOutline("- 第一件事情\n- 第二件事情");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "第一件事情");
  assert.deepEqual(rows[0].children.map((child) => child.title), ["第二件事情"]);
});

test("parseOutline honours the row limit", () => {
  const many = Array.from({ length: 50 }, (unused, index) => `# 任务编号 ${index}`).join("\n");
  assert.equal(parseOutline(many, { limit: 10 }).length, 10);
});

/* ------------------------------ tables ------------------------------ */

test("matchColumn maps Chinese and English headers, and reports unknown ones", () => {
  assert.equal(matchColumn("任务名"), "title");
  assert.equal(matchColumn("负责人"), "owner");
  assert.equal(matchColumn("前置任务"), "depends");
  assert.equal(matchColumn("Due Date"), "due");
  assert.equal(matchColumn("优先级"), "priority");
  assert.equal(matchColumn("随便写的列"), "");
});

test("parseTable reads csv rows with quotes and normalizes due date and priority", () => {
  const csv = [
    "标题,负责人,截止,优先级,前置任务,奇怪的列",
    '"写 Delivery Policy 文案",蒙涛,2026/12/15,高,梳理现行运费规则,x',
    "梳理现行运费规则,蒙涛,2026-12-12,中,,y",
  ].join("\n");
  const { rows, unmapped } = parseTable(csv);
  assert.deepEqual(unmapped, ["奇怪的列"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, "写 Delivery Policy 文案");
  assert.equal(rows[0].dueDate, "2026-12-15");
  assert.equal(rows[0].priority, "P1");
  assert.equal(rows[0].dependsOnTitle, "梳理现行运费规则");
  assert.equal(rows[1].priority, "P2");
});

test("parseTable skips a markdown separator row and falls back to the first column", () => {
  const md = ["| 事项 | 备注 |", "| --- | --- |", "| 补 B2B 口径 | 先做 |"].join("\n");
  const { rows } = parseTable(md);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "补 B2B 口径");
  assert.equal(rows[0].description, "先做");
});

/* ------------------------------ suspicion + preview ------------------------------ */

test("suspicionOf flags short, over-long, multi-sentence and explanatory lines", () => {
  assert.equal(suspicionOf("写 Delivery Policy 文案", { hasChildren: true }), "");
  assert.match(suspicionOf("改", { hasChildren: true }), /过短/);
  assert.match(suspicionOf("x".repeat(90), { hasChildren: true }), /过长/);
  assert.match(suspicionOf("先改运费表；再改文案", { hasChildren: true }), /多件事/);
  assert.match(suspicionOf("备注：", { hasChildren: true }), /过短|说明性/);
  assert.match(suspicionOf("一个没有分任务的任务标题", { hasChildren: false, level: 1 }), /没有解析出分任务/);
});

test("buildPreview leaves flagged rows unchecked and counts everything", () => {
  const preview = buildPreview({ text: `${OUTLINE}\n# 改`, format: "outline", source: "任务书.md" });
  assert.equal(preview.source, "任务书.md");
  assert.equal(preview.stats.tasks, 3);
  assert.equal(preview.stats.subtasks, 5);
  assert.equal(preview.stats.flagged, 1);
  const flagged = preview.rows.find((row) => row.suspicion);
  assert.equal(flagged.title, "改");
  assert.equal(flagged.checked, false, "a flagged row must start unchecked");
  assert.ok(preview.rows.filter((row) => row.checked).length === 2);
});

test("buildPreview refuses empty and over-long briefs", () => {
  assert.throws(() => buildPreview({ text: "   " }), /为空/);
  assert.throws(() => buildPreview({ text: "x".repeat(200_001) }), /过长/);
});

test("resolveDependencies links rows by title and reports unresolved names", () => {
  const preview = buildPreview({
    text: ["标题,前置任务", "甲任务事项,乙任务事项", "乙任务事项,", "丙任务事项,不存在的任务"].join("\n"),
    format: "table",
  });
  const unresolved = resolveDependencies(preview.rows);
  const first = preview.rows.find((row) => row.title === "甲任务事项");
  const second = preview.rows.find((row) => row.title === "乙任务事项");
  assert.deepEqual(first.dependsOnKeys, [second.key]);
  assert.deepEqual(unresolved, [{ row: preview.rows[2].key, name: "不存在的任务" }]);
});
