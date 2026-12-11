import messages from "../locales/en.mjs";
import { createTranslator, currentLanguage, t, runWithLanguage } from "./i18n.mjs";
import { localeFromRequest, localeFromSnapshot, profileNameFromContext, readStoredLocale } from "./locale.mjs";
import { createTextProjection } from "./text-projection.mjs";

const scanTranslators = {
  zh: createTranslator(messages, "zh"),
  en: createTranslator(messages, "en"),
};
/**
 * Super Kanban — host service.
 *
 * Orchestrates the whole host half:
 *   - session discovery + rules/LLM analysis on an automatic scan schedule
 *   - merge policy (stable session↔task binding, locked fields, history)
 *   - persistence (state.json / sessions-cache.json)
 *   - the HTTP surface consumed by client.js (contract: docs/CONTRACT.md)
 *
 * Module boundaries: sessions.mjs = read-only session parsing; analyzer-*.mjs =
 * the two analysis engines; store.mjs = persistence + migrations; http.mjs =
 * protocol/payload helpers; auth.mjs = owner admission; titles.mjs = merge
 * scoring. This file owns board state + orchestration only.
 *
 * Public surface (also the contract with index.mjs):
 *   createKanbanService({ ctx }) -> { handle(req,res,{route,url,method}), start(), stop() }
 */
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { homedir } from "node:os";

import { createSessionSource, extractToolCallDetail, RECENT_WRITE_MS } from "./sessions.mjs";
import { analyzeSessionRules, isCasualConversation, normalizeAnalysis, STALE_SESSION_DAYS } from "./analyzer-rules.mjs";
import { createLlmAnalyzer } from "./analyzer-llm.mjs";
import { llmOf } from "./native-llm.mjs";
import { badRequest, classifyError, clipText, conflict, decodeId, isStringArray, json, notFound, readBody } from "./http.mjs";
import { titleMergeScore } from "./titles.mjs";
import { editRelation, issueKey } from "./task-relations.mjs";
import { dateOnly, notesText, NOTES_LIMIT, PROJECT_NAME_LIMIT } from "./projects.mjs";
import { createQuickChat } from "./quick-chat.mjs";
import { createKnowledgeStore, findConflicts, visibleFor } from "./knowledge.mjs";
import { buildPreview, readBriefFile, resolveDependencies } from "./brief-import.mjs";
import {
  ACCEPTANCE_TEXT_LIMIT,
  AI_CALLS_PER_SCAN_MAX,
  AI_CALLS_PER_SCAN_MIN,
  ARTIFACT_LIMIT,
  createEmptyCache,
  createStore,
  DEFAULT_SETTINGS,
  EVIDENCE_LIMIT,
  emptyScanState,
  GOAL_TEXT_LIMIT,
  ISSUE_LIMIT,
  ISSUE_TEXT_LIMIT,
  KEYFACT_LIMIT,
  KEYFACT_TEXT_LIMIT,
  MILESTONE_LIMIT,
  MANUAL_SUBTASK_LIMIT,
  newManualTaskId,
  NEXTSTEP_LIMIT,
  NEXTSTEP_TEXT_LIMIT,
  normalizeAiRoutePair,
  normalizeSettingsPatch,
  positiveSeqOrNull,
  pushHistory,
  REVIEW_KINDS,
  REVIEW_SEEN_LIMIT,
  rolloverUsage,
  shortId,
  stableTaskId,
  SUBTASK_LIMIT,
  SUBTASK_TEXT_LIMIT,
  TAG_LIMIT,
  TAG_TEXT_LIMIT,
  TITLE_TEXT_LIMIT,
  truncateTask,
} from "./store.mjs";

const DAY = 86_400_000;
const MAX_AI_CONCURRENCY = 2;
const MAX_SESSIONS_PER_TASK = 12;
const MIN_AI_INTERVAL_MS = 180_000; // v2: same-session re-analysis cooldown
/** v3 AI-phase guards (code constants, not user settings). */
const AI_SCAN_MAX_MS = 600_000; // 10 min wall clock for the whole AI stage
const AI_ERROR_COOLDOWN_MS = 300_000; // 5 min cooldown for sessions whose analysis failed
const AI_CATALOG_TTL_MS = 30_000; // GET /ai/models cache
const AI_CATALOG_TIMEOUT_MS = 12_000; // GET /ai/models and fallback-catalog timeout
const FIELD_NAMES = ["title", "goal", "status", "progress", "priority", "tags", "issues", "nextSteps", "milestones"];
const LOCKABLE_FIELDS = [...FIELD_NAMES, "keyFacts", "subtasks", "artifacts", "goalObject"];
const STATUSES = ["backlog", "in_progress", "blocked", "done"];
/** Chinese labels for generated prompt text (users read the prompt, not the raw key). */
const STATUS_LABELS = {
  get backlog() { return t("待办"); },
  get in_progress() { return t("进行中"); },
  get blocked() { return t("受阻"); },
  get done() { return t("已完成"); },
};
const PRIORITIES = ["P0", "P1", "P2", "P3"];
const SSE_HEARTBEAT_MS = 15_000;
const SSE_MAX_CLIENTS = 32;
/** Drop an SSE client whose unread socket buffer exceeds this (backpressure). */
const SSE_MAX_BUFFER_BYTES = 1024 * 1024;
const TURN_SETTLE_MS = 2000;
const TURN_SCAN_MAX_WAIT_MS = 10_000;
const TURN_SCAN_MIN_INTERVAL_MS = 15_000;
// A finished turn first seen within this window counts as "just ended", so a
// fresh install surfaces today's work without pinning every historical turn.
const REVIEW_FRESH_MS = 10 * 60_000;
const SCAN_SLICE_MS = 25;
/** Bounded in-memory LRU for live tool/call events powering in-board approval details. */
const RECENT_TOOL_CALLS_LIMIT = 200;

function indexSessionChildren(pairs) {
  const children = new Map();
  for (const [childId, parentId] of pairs) {
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(childId);
  }
  return children;
}

/* ------------------------------------------------------------------ */
/* Service                                                             */
/* ------------------------------------------------------------------ */

export function createKanbanService({ ctx, aiScanMaxMs, aiCatalogTimeoutMs } = {}) {
  const logger = ctx?.logger;
  const KNOWLEDGE_EXCERPT_LIMIT = 200;
  const BRIEF_ROW_LIMIT = 200;
  const dshHome = process.env.DSH_HOME || path.join(homedir(), ".dsh");
  const textProjection = createTextProjection(dshHome, logger);
  const source = createSessionSource({ dshHome, logger });
  // The analyzer resolves the DSH native llm service lazily from `ctx`; a host
  // composition without one degrades AI analysis to the rules engine.
  const analyzer = createLlmAnalyzer({ ctx, logger, reserveUnit: reserveAiUnit });
  const quickChat = createQuickChat({ llmService, resolveAiRoute });
  const store = createStore({ dshHome, logger });
  // Knowledge lives in Markdown folders, not in the board store: see
  // server/knowledge.mjs for why files beat one shared document here.
  const knowledge = createKnowledgeStore({ dshHome, logger });
  let reportedLanguage = null;
  function resolveBoardLanguage() {
    if (reportedLanguage) return reportedLanguage;
    return localeFromSnapshot(ctx) || readStoredLocale(dshHome, profileNameFromContext(ctx)) || "zh";
  }
  /**
   * Test seams only (production uses the module constants): the AI-phase wall
   * clock and the model-catalog timeout.
   */
  const aiScanMaxMsValue = Number.isFinite(aiScanMaxMs) && aiScanMaxMs >= 0 ? aiScanMaxMs : AI_SCAN_MAX_MS;
  const aiCatalogTimeoutMsValue =
    Number.isFinite(aiCatalogTimeoutMs) && aiCatalogTimeoutMs > 0 ? aiCatalogTimeoutMs : AI_CATALOG_TIMEOUT_MS;

  const loaded = runWithLanguage(resolveBoardLanguage(), () => store.load());
  let state = loaded.state;
  let cache = loaded.cache;
  let stopped = false;
  state.usage = rolloverUsage(state.usage);
  // Additive fields: hand-edited or older state files may not carry the ledgers.
  if (!state.reviewSeen || typeof state.reviewSeen !== "object") state.reviewSeen = {};
  if (!state.reviewDeferred || typeof state.reviewDeferred !== "object") state.reviewDeferred = {};

  /** id -> SessionMeta (compact, includes workspace + last todo counts). */
  let sessionsById = new Map();
  /** parent session id -> child (subagent) session ids. */
  let parentToChildren = indexSessionChildren(Object.entries(cache.sessions).flatMap(([id, entry]) => {
    const meta = entry?.meta;
    return meta?.parentSession && !meta.parseError ? [[id, meta.parentSession]] : [];
  }));
  /** `${sessionId}\0${callId}` -> live tool/call payload for instant approval previews. */
  const recentToolCalls = new Map();
  /** sessionId -> latest live working directory observed on session/event. */
  const liveSessionCwd = new Map();

  function rememberBounded(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function rememberLiveCwd(sessionId, cwd) {
    if (!sessionId || typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
    rememberBounded(liveSessionCwd, sessionId, cwd, RECENT_TOOL_CALLS_LIMIT);
  }

  function rememberLiveToolCall(sessionId, call) {
    if (!sessionId || !call?.callId || !call?.name) return;
    // Normalize & clip before caching so large file writes never bloat memory.
    const detail = extractToolCallDetail(call);
    if (!detail) return;
    rememberBounded(recentToolCalls, `${sessionId}\0${detail.callId || call.callId}`, detail, RECENT_TOOL_CALLS_LIMIT);
  }

  let scanPromise = null;
  let scanMessages = null;
  let scanHasConclusion = false;
  let scanCancel = false;
  let scanAbort = null;
  /**
   * Single in-process AI mutex. `task.analyze` / `task.polishPrompt` and scans
   * share ONE analyzer instance (budget, transport, retries), so overlapping them
   * would let the two flows reset each other's budget and corrupt usage/session
   * accounting. Explicit AI commands own this flag; scans are refused while it is
   * set (and auto scans silently retry on their next tick).
   */
  let aiBusy = false;
  let explicitAiAbort = null;
  let lastAiBusySkipLoggedAt = 0;
  let startupTimer = null;
  let autoTimer = null;
  let turnScanSettledAt = 0;
  let turnScanDeadline = 0;
  let lastScanStartedAt = 0;
  let offSessionEvents = null;
  let saveTimer = null;
  const sseClients = new Set();
  let lastScanBroadcast = 0;
  let scanBroadcastTimer = null;
  let storageFailed = loaded.stateWriteBlocked;
  let scanDigestBytes = []; // digest byte sizes of the current scan (usage.lastScan.digestBytesAvg)
  let scanRetiredMaintenanceCards = 0;

  /** Host loggers are external code: a broken logger must never break the board. */
  function logInfo(message) {
    try {
      logger?.info?.(message);
    } catch {
      /* ignore logger failures */
    }
  }
  function logWarn(message) {
    try {
      logger?.warn?.(message);
    } catch {
      /* ignore logger failures */
    }
  }

  /* --------------------- AI: route + catalog helpers ------------------ */

  /** Adapter error messages can contain URLs, headers or response bodies. */
  function catalogErrorLabel(error) {
    return error?.code === "timeout" ? t("读取模型目录超时") : t("读取模型目录失败");
  }

  /** Reject with `code:"timeout"` after `timeoutMs`; the timer is always cleared. */
  async function withTimeout(promise, timeoutMs, label = "timeout") {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(label), { code: "timeout" })), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function llmService() {
    return llmOf(ctx);
  }

  /** Registered providers as `{id,name}` records; external host code is never trusted. */
  function providerRoutes(llm) {
    try {
      const routes = llm.listProviders();
      if (!Array.isArray(routes)) return [];
      return routes
        .filter((route) => route && typeof route.id === "string" && route.id)
        .map((route) => ({ id: route.id, name: typeof route.name === "string" && route.name ? route.name : route.id }));
    } catch {
      logWarn("[super-kanban] model providers unavailable");
      return [];
    }
  }

  /** The DSH default model selection (live reference), or null when unreadable. */
  function defaultModelSelection() {
    try {
      if (typeof ctx?.get !== "function") return null;
      const selection = ctx.get("agentDefaultModel")?.currentSelection?.();
      if (
        selection &&
        typeof selection.provider === "string" &&
        selection.provider &&
        typeof selection.model === "string" &&
        selection.model
      ) {
        return { provider: selection.provider, model: selection.model };
      }
    } catch {
      /* optional service: absent in minimal hosts, may also throw */
    }
    return null;
  }

  /**
   * Sync route check (no catalog I/O — the scan hot path stays fast):
   * explicit provider+model wins, otherwise the live DSH default is followed.
   * Provider availability is a registry check only; a model id missing from the
   * catalog is not a hard error because the core route may still accept it.
   */
  function aiSelection(llm) {
    if (!llm) return { ok: false, reason: "llm-unavailable" };
    const explicitProvider = typeof state.settings.aiProvider === "string" ? state.settings.aiProvider.trim() : "";
    const explicitModel = typeof state.settings.aiModel === "string" ? state.settings.aiModel.trim() : "";
    const routes = providerRoutes(llm);
    const registered = (id) => routes.some((route) => route.id === id);
    if (explicitProvider && explicitModel) {
      if (!registered(explicitProvider)) {
        return { ok: false, reason: "provider-unavailable", source: "settings", provider: explicitProvider, model: explicitModel };
      }
      return { ok: true, source: "settings", provider: explicitProvider, model: explicitModel };
    }
    const fallback = defaultModelSelection();
    if (fallback) {
      if (!registered(fallback.provider)) {
        return { ok: false, reason: "provider-unavailable", source: "default", provider: fallback.provider, model: fallback.model };
      }
      return { ok: true, source: "default", provider: fallback.provider, model: fallback.model };
    }
    return { ok: false, reason: "no-default-model" };
  }

  /** Explain why the selected route cannot be used. */
  function aiRouteFailureMessage(selection, translate = t) {
    switch (selection.reason) {
      case "llm-unavailable":
        return translate("当前 DSH 未提供 AI 模型服务，请检查 DSH 版本和模型配置");
      case "provider-unavailable":
        return selection.source === "default"
          ? translate("DSH 默认模型提供方 {0} 不可用，请在 DSH 设置 → 模型 中配置", [selection.provider])
          : translate("所选模型提供方 {0} 已不可用，请在看板中重新选择模型", [selection.provider]);
      case "no-default-model":
        return translate("DSH 尚未设置默认模型，请在看板中选择模型，或在 DSH 设置 → 模型中配置默认模型");
      default:
        return translate("AI 模型不可用");
    }
  }

  /** Resolve once per operation; follow-default never selects another provider. */
  function resolveAiRoute(llm = llmService()) {
    const selection = aiSelection(llm);
    return selection.ok ? selection : { ...selection, message: aiRouteFailureMessage(selection) };
  }

  /** Whether AI analysis can run at all (presence of the native llm service). */
  function analyzerHasService() {
    try {
      return Boolean(analyzer.hasService());
    } catch {
      return Boolean(llmService());
    }
  }

  /** Snapshot of the analyzer budget (call/attempt accounting; never throws). */
  function readAnalyzerBudget() {
    try {
      const budget = typeof analyzer.getBudget === "function" ? analyzer.getBudget() : null;
      return {
        calls: Math.max(0, Number(budget?.calls) || 0),
        attempts: Math.max(0, Number(budget?.attempts) || 0),
        tokens: Math.max(0, Number(budget?.tokens) || 0),
      };
    } catch {
      return { calls: 0, attempts: 0, tokens: 0 };
    }
  }

  /** Record a failed analysis so the session cools down before the next try. */
  function markAiError(meta) {
    const entry = cache.sessions[meta.id] || { sigKey: meta.sigKey, meta };
    entry.meta = {
      ...(entry.meta || meta),
      llmError: "llm-failed",
      aiErrorAt: new Date().toISOString(),
    };
    cache.sessions[meta.id] = entry;
    sessionsById.set(meta.id, entry.meta);
  }

  /**
   * Per-scan AI budget limit: "auto" is unbounded here (the daily remaining caps
   * it), "fixed" is the sanitized `maxAiCallsPerScan`.
   */
  function perScanAiLimit() {
    if (state.settings.aiBudgetMode !== "fixed") return Number.POSITIVE_INFINITY;
    const value = Number(state.settings.maxAiCallsPerScan);
    if (!Number.isFinite(value)) return DEFAULT_SETTINGS.maxAiCallsPerScan;
    return Math.min(AI_CALLS_PER_SCAN_MAX, Math.max(AI_CALLS_PER_SCAN_MIN, Math.round(value)));
  }

  /** Deterministic AI order: never-analyzed debt > changed > recent activity > id. */
  function compareAiJobs(a, b) {
    if (Boolean(a.firstAnalysis) !== Boolean(b.firstAnalysis)) return a.firstAnalysis ? -1 : 1;
    if (Boolean(a.changed) !== Boolean(b.changed)) return a.changed ? -1 : 1;
    const byActivity = (b.meta.lastActivityAt || 0) - (a.meta.lastActivityAt || 0);
    if (byActivity !== 0) return byActivity;
    return String(a.meta.id).localeCompare(String(b.meta.id));
  }

  /**
   * Claim the shared AI mutex for one explicit command.
   * Throws before any budget/usage bookkeeping starts; the caller must release
   * it in a `finally` so every return/throw path frees it. `stopped` maps to 503
   * through the shared http.classifyError.
   */
  function acquireAiTask() {
    if (stopped) throw Object.assign(new Error(t("服务已停止")), { code: "stopped" });
    if (loaded.stateWriteBlocked) throw Object.assign(new Error(t("无法读取看板存储，请检查后重启 DSH")), { code: "storage-unavailable" });
    if (scanPromise) throw conflict(t("扫描进行中，请稍后再试"));
    if (aiBusy) throw conflict(t("其他 AI 任务进行中，请稍后再试"));
    aiBusy = true;
    explicitAiAbort = new AbortController();
    return explicitAiAbort.signal;
  }

  function releaseAiTask() {
    aiBusy = false;
    explicitAiAbort = null;
  }

  /** Keep the display text available to both languages without relabeling the scan's generated data. */
  function setScanMessage(render) {
    const localized = { zh: render(scanTranslators.zh), en: render(scanTranslators.en) };
    state.scan.message = localized[currentLanguage()];
    scanMessages = { startedAt: state.scan.startedAt, original: state.scan.message, localized };
  }

  /** Compose the human-readable scan conclusion (the host owns scan.message). */
  function buildScanMessage(t, {
    lowValueSkipped = 0,
    unavailableRoute = null,
    aiDeferredReason = null,
    aiBudget = 0,
    aiPending = 0,
    aiFailureCount = 0,
  } = {}) {
    const parts = [t("扫描完成：{0}/{1} 个会话", [state.scan.processed, state.scan.total])];
    const usedAfter = state.usage.budgetUsed;
    const dailyLimit = Number(state.settings.dailyAiCallLimit) || DEFAULT_SETTINGS.dailyAiCallLimit;
    const pending = Math.max(0, Math.round(Number(aiPending) || 0));
    if (state.scan.aiCalls > 0) parts.push(t("AI {0} 次/{1} tokens", [state.scan.aiCalls, state.scan.tokens]));
    else if (state.settings.aiEnabled && !state.scan.aiBudgetUsed) parts.push(t("本次无 AI 调用"));
    if (lowValueSkipped > 0) parts.push(t("低价值跳过 {0}", [lowValueSkipped]));
    if (state.scan.conversationSkipped > 0) parts.push(t("跳过 {0} 个闲聊会话", [state.scan.conversationSkipped]));
    if (unavailableRoute) parts.push(aiRouteFailureMessage(unavailableRoute, t));
    if (aiDeferredReason === "daily") {
      parts.push(t("今日 AI 预算已用完（{0}/{1}）", [usedAfter, dailyLimit]));
      if (pending > 0) parts.push(t("剩余 {0} 个会话明日继续（本次其余仅规则）", [pending]));
    } else if (aiDeferredReason === "time") {
      parts.push(t("本次 AI 阶段已达 10 分钟上限"));
      if (pending > 0) parts.push(t("剩余 {0} 个会话下次扫描继续", [pending]));
    } else if (aiDeferredReason === "budget") {
      parts.push(t("本次 AI 预算已用完（{0} 次）其余仅规则", [Math.max(0, Math.round(Number(aiBudget) || 0))]));
      if (pending > 0) parts.push(t("剩余 {0} 个会话下次扫描继续", [pending]));
    } else if (pending > 0) {
      parts.push(t("剩余 {0} 个会话下次扫描继续", [pending]));
    }
    if (aiFailureCount > 0) parts.push(t("{0} 个会话研判失败{1}", [aiFailureCount, aiDeferredReason === "daily" ? "" : t("，5 分钟后重试")]));
    const summary = parts.join(" · ");
    return state.scan.historicalSkipped ? summary + t(" · 跳过 {0} 个历史会话", [state.scan.historicalSkipped]) : summary;
  }

  /* ------------------------- AI model catalog ----------------------- */

  /** 30s catalog cache + in-flight dedupe; invalidated by DSH model events. */
  let aiCatalogCache = { at: 0, data: null };
  let aiCatalogPromise = null;
  let aiCatalogGeneration = 0;
  const aiCatalogOffs = [];

  function invalidateAiCatalog() {
    aiCatalogGeneration += 1;
    aiCatalogCache = { at: 0, data: null };
    aiCatalogPromise = null;
  }

  /** Build the flat `GET /ai/models` payload (one provider failure never hides the rest). */
  async function buildAiCatalog() {
    const llm = llmService();
    const fetchedAt = new Date().toISOString();
    if (!llm) {
      return { catalogAvailable: false, providers: [], models: [], failures: [], fetchedAt };
    }
    const routes = providerRoutes(llm);
    const perProvider = await Promise.all(
      routes.map(async (route) => {
        try {
          const models = await withTimeout(llm.listModels(route.id), aiCatalogTimeoutMsValue, "catalog-timeout");
          const list = (Array.isArray(models) ? models : [])
            .filter((model) => model && typeof model.id === "string" && model.id)
            .map((model) => ({
              provider: route.id,
              id: model.id,
              name: typeof model.name === "string" && model.name ? model.name : model.id,
            }));
          return { id: route.id, name: route.name, models: list, failure: null };
        } catch (error) {
          const label = catalogErrorLabel(error);
          logWarn(`[super-kanban] ${label}`);
          return { id: route.id, name: route.name, models: [], failure: label };
        }
      }),
    );
    return {
      catalogAvailable: true,
      providers: perProvider.map((provider) => ({ id: provider.id, name: provider.name, modelCount: provider.models.length })),
      models: perProvider.flatMap((provider) => provider.models),
      failures: perProvider
        .filter((provider) => provider.failure)
        .map((provider) => ({ provider: provider.id, name: provider.name, message: provider.failure })),
      fetchedAt,
    };
  }

  async function getAiCatalog(refresh) {
    const ttl = refresh ? 2000 : AI_CATALOG_TTL_MS;
    if (aiCatalogCache.data && Date.now() - aiCatalogCache.at < ttl) return aiCatalogCache.data;
    if (aiCatalogPromise) return aiCatalogPromise;
    const generation = aiCatalogGeneration;
    const promise = buildAiCatalog();
    aiCatalogPromise = promise;
    try {
      const data = await promise;
      // Do not repopulate a cache that an event invalidated while we were listing.
      if (generation === aiCatalogGeneration) aiCatalogCache = { at: Date.now(), data };
      return data;
    } catch (error) {
      // The endpoint must degrade instead of 500: report it through `failures[]`.
      const label = catalogErrorLabel(error);
      logWarn(`[super-kanban] ${label}`);
      return {
        catalogAvailable: Boolean(llmService()),
        providers: [],
        models: [],
        failures: [{ provider: "", name: "", message: label }],
        fetchedAt: new Date().toISOString(),
      };
    } finally {
      if (aiCatalogPromise === promise) aiCatalogPromise = null;
    }
  }

  /** Subscribe to DSH catalog events when the host event bus exists. */
  function subscribeAiCatalogEvents() {
    if (typeof ctx?.on !== "function") return;
    const invalidate = () => invalidateAiCatalog();
    for (const event of ["llm/adapters-updated", "llm/models-updated"]) {
      try {
        const off = ctx.on(event, invalidate);
        if (typeof off === "function") aiCatalogOffs.push(off);
      } catch {
        /* absent event: the 30s TTL still bounds staleness */
      }
    }
  }

  for (const diagnostic of loaded.diagnostics) {
    logWarn(`[super-kanban] store: ${diagnostic.kind}: ${diagnostic.message}`);
  }
  logInfo(
    `[super-kanban] host ready · tasks=${state.tasks.length} · sessions cached=${Object.keys(cache.sessions).length}`,
  );

  /* ------------------------------ broadcast ------------------------ */

  function broadcast(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...sseClients]) {
      // A client that half-closed without firing 'close' yet is dropped instead
      // of accumulating buffered payloads in memory.
      if (client.res.writableEnded || client.res.destroyed) {
        removeSseClient(client);
        continue;
      }
      // Backpressure: a tab that stopped reading but kept the socket open would
      // make Node buffer event payloads without bound. Drop it when >1MB is
      // already queued (a write that reports back-pressure on an unread socket
      // is also dropped); EventSource reconnects automatically.
      if ((Number(client.res.writableLength) || 0) > SSE_MAX_BUFFER_BYTES) {
        removeSseClient(client);
        continue;
      }
      try {
        const accepted = client.res.write(payload);
        if (accepted === false || (Number(client.res.writableLength) || 0) > SSE_MAX_BUFFER_BYTES) {
          removeSseClient(client);
        }
      } catch {
        removeSseClient(client);
      }
    }
  }

  function removeSseClient(client) {
    if (!sseClients.has(client)) return;
    sseClients.delete(client);
    clearInterval(client.heartbeat);
    try {
      client.res.end();
    } catch {
      /* response already closed */
    }
  }

  function emitChanged(reason, tasksChanged = 0) {
    broadcast("changed", { reason, tasksChanged });
  }

  function broadcastScan(force = false) {
    if (sseClients.size === 0) return;
    const now = Date.now();
    const send = () => {
      lastScanBroadcast = Date.now();
      broadcast("scan", state.scan);
    };
    if (force || now - lastScanBroadcast > 450) {
      if (scanBroadcastTimer) {
        clearTimeout(scanBroadcastTimer);
        scanBroadcastTimer = null;
      }
      send();
      return;
    }
    if (!scanBroadcastTimer) {
      scanBroadcastTimer = setTimeout(() => {
        scanBroadcastTimer = null;
        send();
      }, Math.max(50, 450 - (now - lastScanBroadcast)));
    }
  }

  /* ------------------------------ persistence ---------------------- */

  function persistState() {
    try {
      store.saveState(state);
      storageFailed = false;
      return true;
    } catch (error) {
      storageFailed = true;
      logWarn(`[super-kanban] state write failed (${error?.code || "unknown"})`);
      return false;
    }
  }

  /** Synchronous commit boundary: publish changes only after the atomic write. */
  function commitState(change, reason = "task") {
    if (loaded.stateWriteBlocked) throw Object.assign(new Error(t("无法读取看板存储，请检查后重启 DSH")), { code: "storage-unavailable" });
    const previous = state;
    state = structuredClone(previous);
    try {
      const result = change();
      if (!persistState()) {
        throw Object.assign(new Error(t("无法保存看板，请检查存储后重试")), { code: "storage-unavailable" });
      }
      emitChanged(reason, reason === "task" ? 1 : 0);
      return result;
    } catch (error) {
      state = previous;
      throw error;
    }
  }

  function decodeBackup(payload) {
    try {
      return store.readBackup(payload.backup?.state);
    } catch (error) {
      throw badRequest(error.message);
    }
  }

  function backupHash(payload) {
    return createHash("sha256").update(JSON.stringify(payload.backup.state)).digest("hex");
  }

  function touchTask(task, after = 0) {
    task.updatedAt = new Date(Math.max(Date.now(), (Date.parse(task.updatedAt) || 0) + 1, after + 1)).toISOString();
  }

  function touchRecoveredTask(task, recovery, after) {
    const previous = task.updatedAt;
    touchTask(task, after);
    if (typeof previous !== "string" || !previous) return;
    for (const entry of recovery) {
      if (entry.kind === "merge" && entry.beforeTarget?.id === task.id && entry.targetUpdatedAt === previous) {
        entry.targetUpdatedAt = task.updatedAt;
      }
    }
  }

  function persistCache() {
    try {
      store.saveCache(cache);
    } catch (error) {
      logWarn(`[super-kanban] failed to save session cache: ${String(error?.message || error)}`);
    }
  }

  /** Persist state at most every few seconds during a long scan. */
  function schedulePersist() {
    if (saveTimer || stopped) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (persistState()) persistCache();
    }, 2000);
  }

  /* ------------------------------ derived state -------------------- */

  function workspaceById(id) {
    return state.workspaces.find((workspace) => workspace.id === id) || null;
  }

  /** Every workspace folder the board knows, for knowledge lookups. */
  function knowledgeWorkspacePaths() {
    return boardWorkspaces().map((workspace) => workspace.path).filter(Boolean);
  }

  function knowledgeEntries() {
    return knowledge.list({ workspacePaths: knowledgeWorkspacePaths() });
  }

  /** List shape: metadata plus a short excerpt, so a long library stays cheap. */
  function knowledgeSummary(entry) {
    const { body, ...meta } = entry;
    return { ...meta, excerpt: clipText(String(body || "").replace(/\s+/g, " ").trim(), KNOWLEDGE_EXCERPT_LIMIT) };
  }

  function boardWorkspaces() {
    const registry = source.readWorkspaceRegistry();
    if (registry.diagnostics.length) return state.workspaces;
    const cached = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
    const excluded = new Set(state.settings.excludeWorkspaces);
    const current = registry.workspaces.map((workspace) => ({
      id: workspace.id, title: workspace.title, path: workspace.path, source: workspace.source,
      sessionCount: cached.get(workspace.id)?.sessionCount ?? workspace.sessionIds.length,
      lastActivityAt: cached.get(workspace.id)?.lastActivityAt ?? 0,
      included: !excluded.has(workspace.id),
    }));
    const registered = new Set(current.map((workspace) => workspace.id));
    return [...current, ...state.workspaces.filter((workspace) => workspace.source === "discovered" && !registered.has(workspace.id))];
  }

  function computeStats() {
    const active = state.tasks.filter((task) => !task.archived);
    const byStatus = { backlog: 0, in_progress: 0, blocked: 0, done: 0 };
    let progressSum = 0;
    let progressCount = 0;
    let issues = 0;
    let aiAnalyzed = 0;
    for (const task of active) {
      if (byStatus[task.status] !== undefined) byStatus[task.status] += 1;
      if (Number.isFinite(task.progress)) {
        progressSum += task.progress;
        progressCount += 1;
      }
      issues += Array.isArray(task.issues) ? task.issues.length : 0;
      if (task.ai && task.ai.analyzedAt) aiAnalyzed += 1;
    }
    const total = state.tasks.length;
    const archived = total - active.length;
    const now = Date.now();
    let activeSessions = 0;
    for (const entry of Object.values(cache.sessions)) {
      if (entry?.meta?.lastActivityAt && now - entry.meta.lastActivityAt < DAY) activeSessions += 1;
    }
    return {
      total,
      archived,
      byStatus,
      doneRate: active.length > 0 ? Math.round((byStatus.done / active.length) * 100) / 100 : 0,
      activeSessions,
      avgProgress: progressCount > 0 ? Math.round(progressSum / progressCount) : 0,
      aiAnalyzed,
      issues,
    };
  }

  function computeActivity(days = 14) {
    const counts = new Map();
    const now = Date.now();
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      counts.set(new Date(now - offset * DAY).toISOString().slice(0, 10), 0);
    }
    for (const entry of Object.values(cache.sessions)) {
      const activity = entry?.meta?.activity;
      if (!activity) continue;
      for (const [day, count] of Object.entries(activity)) {
        if (counts.has(day)) counts.set(day, counts.get(day) + count);
      }
    }
    return [...counts.entries()].map(([day, count]) => ({ day, count }));
  }

  function computeWorkspaces(discoveryWorkspaces = null, sessions = null) {
    const metas = sessions || [...sessionsById.values()];
    const lastActivity = new Map();
    const mainSessionCounts = new Map();
    for (const meta of metas) {
      if (!meta.workspaceId) continue;
      const previous = lastActivity.get(meta.workspaceId) || 0;
      lastActivity.set(meta.workspaceId, Math.max(previous, meta.lastActivityAt || 0));
      if (meta.origin === "main") mainSessionCounts.set(meta.workspaceId, (mainSessionCounts.get(meta.workspaceId) || 0) + 1);
    }
    const base = discoveryWorkspaces || state.workspaces;
    const excluded = new Set(state.settings.excludeWorkspaces || []);
    return base.map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessionCount:
        discoveryWorkspaces && sessions
          ? mainSessionCounts.get(workspace.id) || 0
          : workspace.sessionCount || 0,
      included: !excluded.has(workspace.id),
      lastActivityAt: lastActivity.get(workspace.id) || workspace.lastActivityAt || 0,
      source: workspace.source || "registry",
    }));
  }

  function fileWriteOverlaps() {
    const now = Date.now();
    const cutoff = now - RECENT_WRITE_MS;
    const ids = new Set();
    for (const task of state.tasks) {
      if (task.archived) continue;
      if (task.primarySessionId) ids.add(task.primarySessionId);
      for (const session of task.sessions || []) if (session?.id) ids.add(session.id);
    }
    const groups = new Map();
    for (const id of ids) {
      const meta = cache.sessions[id]?.meta;
      if (meta?.parseError || !meta?.hasOpenTurn || !Array.isArray(meta.recentWrites)) continue;
      for (const write of meta.recentWrites) {
        if (!write?.key || !write.path || !Number.isFinite(write.at) || write.at < cutoff || write.at > now) continue;
        if (!groups.has(write.key)) groups.set(write.key, { path: write.path, sessions: [] });
        groups.get(write.key).sessions.push({ id, at: write.at, seq: write.seq });
      }
    }
    return [...groups.values()].filter((group) => group.sessions.length > 1).slice(0, 100);
  }

  function buildStatePayload() {
    const scan = state.scan;
    const hasCurrentScanText = scanMessages && scanMessages.startedAt === scan.startedAt && scanMessages.original === scan.message;
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      tasks: textProjection.tasks(state.tasks).map((task) => task.origin === "auto" && task.sessions?.length &&
        task.sessions.every(({ id }) => isCasualSession(cache.sessions[id]?.meta)) ? { ...task, casualConversation: true } : task),
      projects: state.projects,
      writeOverlaps: fileWriteOverlaps(),
      storage: { writable: !storageFailed, savedAt: state.savedAt, requiresRestart: loaded.stateWriteBlocked },
      maintenance: {
        recovery: state.recovery.map((entry) => ({ id: entry.task.id, title: textProjection.text(entry.task.title), at: entry.at, kind: entry.kind })),
        ignoredSessions: state.ignoredSessions.map((id) => ({ id, title: metaForSessionId(id)?.title || id })),
        parseFailures: Object.values(cache.sessions).filter((entry) => entry?.meta?.parseError).length,
      },
      stats: computeStats(),
      activity: state.activity,
      workspaces: boardWorkspaces(),
      scan: {
        ...scan,
        message: scan.state === "idle" && !scan.startedAt ? t("等待首次扫描")
          : hasCurrentScanText ? scanMessages.localized[currentLanguage()] : textProjection.text(scan.message),
      },
      settings: state.settings,
      aiRoute: resolveAiRoute(),
      usage: state.usage,
    };
  }

  /* --------------------------- v2 helpers -------------------------- */

  function mapTurnEndKind(kind) {
    if (kind === "completed" || kind === "error") return kind;
    if (kind === "aborted" || kind === "interrupted") return "interrupted";
    return null;
  }

  function sessionContextFromMeta(meta, parsed = null) {
    if (!meta) return null;
    const todos = parsed ? source.latestTodos(parsed) : { todoTotal: 0, todoDone: 0 };
    const lastTodo = parsed?.todoSnapshots?.[parsed.todoSnapshots.length - 1];
    const parsedCounts = lastTodo
      ? (() => {
          const total = lastTodo.todos.length;
          const done = lastTodo.todos.filter((todo) => todo.status === "completed").length;
          return { todoTotal: total, todoDone: done };
        })()
      : null;
    const todoCounts = meta.todoCounts || { total: 0, completed: 0 };
    return {
      sessionId: meta.id,
      title: (parsed && parsed.title) || meta.title || "",
      isLive: parsed ? Boolean(parsed.isLive) : Boolean(meta.isLive),
      turnCount: parsed ? parsed.turnCount : meta.turnCount || 0,
      lastTurnEnd: mapTurnEndKind(parsed ? parsed.lastTurnEnd?.kind : meta.lastTurnEnd?.kind),
      lastActivityAt: parsed ? parsed.lastActivityAt : meta.lastActivityAt || 0,
      lastEventSeq: parsed ? parsed.lastEvent?.seq || 0 : meta.lastEventSeq || 0,
      todoTotal: parsedCounts ? parsedCounts.todoTotal : todoCounts.total || 0,
      todoDone: parsedCounts ? parsedCounts.todoDone : todoCounts.completed || 0,
    };
  }

  /** Deterministic v2 task context for one session (no LLM tokens). */
  function buildV2Context(parsed, meta, workspaceTitle) {
    return {
      sessionId: parsed.id,
      sessionTitle: parsed.title,
      timeBySeq: parsed.timeBySeq,
      workspaceId: meta?.workspaceId || null,
      workspaceTitle: workspaceTitle || meta?.workspaceTitle || null,
      workspacePath: meta?.workspacePath || null,
      artifacts: source.extractArtifacts(parsed, { workspacePath: meta?.workspacePath }),
      subtasks: source.extractSubtasks(parsed),
      sessionContext: sessionContextFromMeta(meta, parsed),
      sessionGoal: parsed.goal?.text
        ? { text: parsed.goal.text, status: parsed.goal.status || "active" }
        : meta?.goalText
          ? { text: meta.goalText, status: meta.goalStatus || "active" }
          : null,
    };
  }

  function mergeKeyFacts(primary = [], secondary = []) {
    const merged = dedupeByText([...(primary || []), ...(secondary || [])], KEYFACT_LIMIT);
    return merged.map((fact, index) => {
      // Never invent seq 0: unresolved citations stay null (UI hides them).
      const seq = positiveSeqOrNull(fact.seq);
      return {
        id: fact.id || shortId("k", `${fact.sessionId || ""}:${seq ?? "na"}:${fact.text}:${index}`),
        text: clipText(fact.text, KEYFACT_TEXT_LIMIT),
        kind: ["status", "progress", "issue", "decision", "artifact", "goal"].includes(fact.kind) ? fact.kind : "status",
        sessionId: fact.sessionId || null,
        seq,
      };
    });
  }

  function mergeSubtasks(...sources) {
    const manual = [];
    const others = [];
    for (const sourceList of sources) {
      for (const subtask of sourceList || []) {
        const text = typeof subtask?.text === "string" ? subtask.text.trim() : "";
        if (!text) continue;
        const item = {
          id: subtask.id || shortId("s", `${subtask.source || "ai"}:${text}`),
          text: clipText(text, SUBTASK_TEXT_LIMIT),
          done: subtask.done === true,
          source: ["ai", "todo", "manual"].includes(subtask.source) ? subtask.source : "ai",
          seq: positiveSeqOrNull(subtask.seq),
        };
        if (item.source === "manual") manual.push(item);
        else others.push(item);
      }
    }
    // Manual subtasks win over generated ones with the same text.
    const userItems = dedupeByText(manual, MANUAL_SUBTASK_LIMIT);
    const userTexts = new Set(userItems.map((item) => item.text));
    return [...userItems, ...dedupeByText(others.filter((item) => !userTexts.has(item.text)), SUBTASK_LIMIT)];
  }

  function mergeArtifacts(primary = [], secondary = []) {
    const seen = new Set();
    const merged = [];
    const candidates = [...(primary || []), ...(secondary || [])].sort((left, right) =>
      Number(right?.kind === "deliverable") - Number(left?.kind === "deliverable") || (right?.time || 0) - (left?.time || 0),
    );
    for (const item of candidates) {
      if (!item || typeof item !== "object") continue;
      const key = item.absPath || item.path || item.name;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...item, missing: Boolean(item.absPath && !fs.existsSync(item.absPath)) });
      if (merged.length >= ARTIFACT_LIMIT) break;
    }
    return merged;
  }

  function progressFromSubtasks(subtasks) {
    if (!Array.isArray(subtasks) || subtasks.length === 0) return null;
    const done = subtasks.filter((subtask) => subtask.done).length;
    return Math.round((done / subtasks.length) * 100);
  }

  /**
   * Unfinished subtasks the user owns (source manual) or explicitly locked via
   * `lockedFields: ["subtasks"]`. These may never be auto-closed by an AI/rule
   * "done" verdict: the user's checklist is authoritative for their own work.
   */
  function trustedUnfinishedSubtasks(task) {
    if (!task || !Array.isArray(task.subtasks)) return [];
    const subtasksLocked = (task.lockedFields || []).includes("subtasks");
    return task.subtasks.filter((subtask) => !subtask.done && (subtask.source === "manual" || subtasksLocked));
  }

  /**
   * Keep a card in_progress when an AI/rule verdict says done but the user still
   * has unfinished manual (or locked) subtasks. The proposal stays visible in the
   * task history, so the user can decide to finish it from the board.
   * Returns true when the status was downgraded.
   */
  function keepInProgressForUnfinishedUserWork(task, engine) {
    if (!task || task.status !== "done") return false;
    // The user owns the status field when locked; never override their choice.
    if ((task.lockedFields || []).includes("status")) return false;
    const unfinished = trustedUnfinishedSubtasks(task);
    if (unfinished.length === 0) return false;
    const manual = unfinished.filter((subtask) => subtask.source === "manual").length;
    const reason = manual > 0 ? t("{0} 个手动子任务", [manual]) : t("{0} 个锁定的子任务", [unfinished.length]);
    const label = engine === "llm" ? "AI" : t("规则引擎");
    task.status = "in_progress";
    pushHistory(task, {
      kind: "status",
      from: "done",
      to: "in_progress",
      by: "ai",
      note: t("{0}建议完成，但仍有 {1}未完成；保持进行中，请手动确认后归档", [label, reason]),
    });
    return true;
  }

  /**
   * A task marked done must not keep unfinished *generated* subtasks (imported
   * TODO plans can be stale); close them so progress/subtask state stays
   * self-consistent. User-owned (manual) subtasks and locked subtask lists are
   * never touched automatically.
   */
  function closeSubtasksForDoneTask(task) {
    if (!task || task.status !== "done" || !Array.isArray(task.subtasks) || task.subtasks.length === 0) return false;
    if ((task.lockedFields || []).includes("subtasks")) return false;
    const closable = task.subtasks.filter((subtask) => !subtask.done && subtask.source !== "manual");
    if (closable.length === 0) return false;
    task.subtasks = task.subtasks.map((subtask) =>
      !subtask.done && subtask.source !== "manual" ? { ...subtask, done: true } : subtask,
    );
    return true;
  }

  /** User unchecked/added unfinished work on a done card → move it back to in_progress. */
  function reopenIfSubtasksUnfinished(task) {
    if (!task || task.status !== "done" || !Array.isArray(task.subtasks) || task.subtasks.length === 0) return false;
    if (!task.subtasks.some((subtask) => !subtask.done)) return false;
    task.status = "in_progress";
    task.completionBasis = null;
    task.attention = null;
    syncGoalStatus(task);
    pushHistory(task, { kind: "status", from: "done", to: "in_progress", by: "user", note: t("子任务未完成，任务回到进行中") });
    return true;
  }

  /** v2 contract: progress follows subtask completion when subtasks exist. */
  function syncProgressFromSubtasks(task) {
    if (!task || (task.lockedFields || []).includes("progress")) return false;
    const next = progressFromSubtasks(task.subtasks);
    if (next === null || task.progress === next) return false;
    task.progress = next;
    return true;
  }

  function goalObjectFor(analysis, context, status) {
    const sessionGoal = context?.sessionGoal;
    const text = clipText(sessionGoal?.text || analysis?.goalText || analysis?.goal || "", GOAL_TEXT_LIMIT);
    const doneStatus = status === "done" ? "done" : null;
    if (sessionGoal?.text) {
      return { text, status: sessionGoal.status === "done" || doneStatus === "done" ? "done" : "active", source: "session" };
    }
    return { text, status: doneStatus === "done" ? "done" : text ? "active" : "none", source: "task" };
  }

  /** goal.status must follow task.status (active/done; none when no goal text). */
  function syncGoalStatus(task) {
    if (!task || !task.goal || typeof task.goal !== "object") return false;
    const next = task.goal.text ? (task.status === "done" ? "done" : "active") : "none";
    if (task.goal.status === next) return false;
    task.goal = { ...task.goal, status: next };
    return true;
  }

  /** Keep deterministic v2 fields fresh without touching AI verdicts. */
  function refreshTaskDeterministic(task, meta, context) {
    if (!task) return false;
    let changed = false;
    if (syncTaskTitleFromSession(task, meta)) changed = true;
    const existingEntry = (task.sessions || []).find((session) => session.id === meta.id);
    const nextEntryTitle = meta.title || sessionPlaceholderTitle(meta.id);
    if (existingEntry && nextEntryTitle && existingEntry.title !== nextEntryTitle) changed = true;
    const locked = new Set(task.lockedFields || []);
    const previousSubtasks = JSON.stringify(task.subtasks || []);
    const manual = (task.subtasks || []).filter((subtask) => subtask.source === "manual");
    const mergedSubtasks = mergeSubtasks((context?.subtasks || []), (task.subtasks || []).filter((s) => s.source !== "manual"), manual);
    if (!locked.has("subtasks") && JSON.stringify(mergedSubtasks) !== previousSubtasks) {
      task.subtasks = mergedSubtasks;
      changed = true;
    }
    const artifacts = mergeArtifacts(context?.artifacts || [], task.artifacts || []);
    if (!locked.has("artifacts") && JSON.stringify(artifacts) !== JSON.stringify(task.artifacts || [])) {
      task.artifacts = artifacts;
      changed = true;
    }
    if (context?.sessionContext && (!task.sessionContext || task.primarySessionId === meta.id)) {
      const nextContext = { ...context.sessionContext };
      if (JSON.stringify(nextContext) !== JSON.stringify(task.sessionContext)) {
        task.sessionContext = nextContext;
        changed = true;
      }
    }
    const attention = task.acceptanceCriteria && context?.completionBasis && trustedUnfinishedSubtasks(task).length === 0
      ? "acceptance" : context?.attention;
    if (attention !== undefined && task.status !== "done" && task.attention !== attention) {
      task.attention = attention;
      changed = true;
    }
    if (
      task.status === "done" &&
      !locked.has("status") &&
      (context?.attention || (task.completionBasis === "history_completed" && context?.sessionContext?.isLive)) &&
      (!task.completionBasis || task.completionBasis === "history_completed")
    ) {
      task.status = "in_progress";
      task.completionBasis = null;
      if (!locked.has("progress")) task.progress = progressFromSubtasks(task.subtasks);
      task.attention = context?.attention || null;
      changed = true;
    }
    if (context?.sessionGoal && (!task.goal || !task.goal.text)) {
      task.goal = goalObjectFor(null, context, task.status);
      changed = true;
    }
    if (closeSubtasksForDoneTask(task)) changed = true;
    if (syncProgressFromSubtasks(task)) changed = true;
    if (
      task.status === "done" &&
      !(task.lockedFields || []).includes("progress") &&
      task.progress !== 100 &&
      trustedUnfinishedSubtasks(task).length === 0
    ) {
      task.progress = 100;
      changed = true;
    }
    if (syncGoalStatus(task)) changed = true;
    if (changed) {
      attachSession(task, meta, (task.evidence || []).length);
      task.lastActivityAt = Math.max(task.lastActivityAt || 0, meta.lastActivityAt || 0);
      touchTask(task);
      truncateTask(task);
    }
    return changed;
  }

  /**
   * Meaningful-change gate (v2 token efficiency).
   * Re-judge only when: first analysis, a turn ended after the last analysis, or
   * a new user message arrived (after the cooldown). Live turns wait for their
   * end — tool-only appends never trigger an LLM call.
   */
  function shouldRunAi(meta, cachedMeta) {
    if (!cachedMeta || !cachedMeta.aiAt) return true; // first analysis
    const lastAiSeq = Number(cachedMeta.aiLastSeq) || 0;
    const lastEndSeq = Number(meta.lastTurnEnd?.seq) || 0;
    const turnEndedSince = lastEndSeq > lastAiSeq;
    const userIncreased = (meta.userCount || 0) > (cachedMeta.aiUserCount || 0);
    const intervalOk = Date.now() - (Date.parse(cachedMeta.aiAt) || 0) >= MIN_AI_INTERVAL_MS;
    if (!intervalOk) return false;
    if (meta.isLive) {
      // Same live turn: wait for the turn to finish before spending tokens.
      return turnEndedSince;
    }
    return turnEndedSince || userIncreased;
  }

  /** Very small sessions are cheap to card with rules only. */
  function isLowValueForAi(meta) {
    const userCount = meta.userCount || 0;
    const eventCount = meta.eventCount || 0;
    const signals = (meta.deliverableCount || 0) + (meta.errorCount || 0);
    return userCount < 2 && eventCount < 60 && signals === 0;
  }

  function dailyAiRemaining() {
    const usage = rolloverUsage(state.usage);
    state.usage = usage;
    return Math.max(0, (state.settings.dailyAiCallLimit || DEFAULT_SETTINGS.dailyAiCallLimit) - usage.budgetUsed);
  }

  function reserveAiUnit() {
    if (stopped || dailyAiRemaining() <= 0) return false;
    state.usage.budgetUsed += 1;
    return true;
  }

  function recordUsage({ calls = 0, tokens = 0 } = {}) {
    state.usage = rolloverUsage(state.usage);
    state.usage.calls += Math.max(0, Number(calls) || 0);
    state.usage.tokens += Math.max(0, Number(tokens) || 0);
  }

  function persistExplicitAiUsage(result) {
    if (stopped) return;
    if (!readAnalyzerBudget().calls) return;
    if (result.ok) recordUsage({ calls: 1, tokens: result.usage?.totalTokens || 0 });
    if (persistState()) emitChanged("settings");
  }

  function applyAiMeta(metaId, meta, { digestBytes = 0 } = {}) {
    const entry = cache.sessions[metaId] || { sigKey: meta.sigKey, meta };
    entry.meta = {
      ...(entry.meta || meta),
      aiAt: new Date().toISOString(),
      aiLastSeq: meta.lastEventSeq || 0,
      aiUserCount: meta.userCount || 0,
      aiTurnEndKind: meta.lastTurnEnd?.kind || null,
      aiDigestBytes: digestBytes || 0,
      // A successful analysis clears the previous failure/cooldown markers so a
      // stale error can never gate the next meaningful change.
      llmError: null,
      aiErrorAt: null,
    };
    cache.sessions[metaId] = entry;
    sessionsById.set(metaId, entry.meta);
    return entry.meta;
  }

  /* ------------------------------ scan ----------------------------- */

  function findTaskBySession(sessionId) {
    if (!sessionId) return null;
    let archived = null;
    for (const task of state.tasks) {
      if (task.primarySessionId !== sessionId && !task.sessions?.some((session) => session.id === sessionId)) continue;
      if (!task.archived) return task;
      archived ||= task;
    }
    return archived;
  }

  function isSupportingSession(task, sessionId) {
    return Boolean(task?.primarySessionId && task.primarySessionId !== sessionId);
  }

  /**
   * A plugin's own maintenance conversation (for example dsh-mnemon's idle
   * review) runs as a normal top-level session once the plugin stops spawning
   * it as a subagent, so `origin`/`delegationDepth` no longer identify it. It
   * has no human requester and must never become a task card: the board would
   * grow one card per maintenance pass, each looking like work the owner did.
   */
  function isMachineDelegatedSession(meta) {
    return typeof meta?.delegatedTask === "string" && meta.delegatedTask !== "";
  }

  /**
   * True only when the cache holds a clean, current parse (`delegatedRev === 1`,
   * no `parseError`, matching signature when discovered) that classified the
   * session as plugin maintenance work. Destructive repair never acts on stale
   * or failed parses.
   */
  function isConfirmedMachineDelegatedSession(entry, currentSigKey = null) {
    const meta = entry?.meta;
    if (!meta || entry?.unparsed || meta.parseError || meta.delegatedRev !== 1) return false;
    if (currentSigKey && entry.sigKey !== currentSigKey) return false;
    return isMachineDelegatedSession(meta);
  }

  /**
   * Resolve classification for a live `turn/end` session whose cache predates
   * `delegatedRev`. Avoids pinning a maintenance session right after upgrade
   * before the first scan has run.
   */
  function classifyLiveSessionMeta(sessionId, currentMeta) {
    const meta = currentMeta?.file ? currentMeta : findSessionMeta(sessionId);
    if (!meta?.file) return currentMeta || meta || null;
    try {
      const parsed = source.loadParsed(meta);
      const entry = cacheEntryFor(parsed, meta);
      cache.sessions[sessionId] = entry;
      sessionsById.set(sessionId, entry.meta);
      return entry.meta;
    } catch (error) {
      return { ...meta, parseError: String(error?.message || error) };
    }
  }

  /**
   * Remove cards whose only source sessions are machine-delegated maintenance
   * runs. Earlier versions of this board could not tell those sessions from a
   * human conversation, so every maintenance pass left a card behind — and its
   * analyzer sometimes re-derived the owner's real tasks from the reviewed
   * checkpoint, which is how duplicates appeared next to the genuine card.
   *
   * Such a card has no owner meaning: its source is a machine review, and the
   * genuine task keeps its own human-sourced card. Two dispositions keep this
   * lossless:
   *   - untouched auto card → deleted (recorded in `state.recovery` within the
   *     store's 50-entry retention window so `task.restore` brings it back, and
   *     the session is suppressed so a later scan cannot rebuild it);
   *   - owner-touched auto card (edited provenance, renamed, locked a field,
   *     added a manual subtask, pinned it, accepted it, or referenced by
   *     another task's relations) → archived instead, preserving all user edits
   *     and keeping any pending merge undo valid;
   *   - manually created cards (`origin === "manual"`) and cards the owner
   *     explicitly restored or unarchived (`maintenanceRetained`) are never
   *     retired.
   * AI-written subtasks and AI-set fields never protect a card: the maintenance
   * run wrote those itself.
   *
   * Also clears stale `task.review` notices owned by confirmed maintenance
   * sessions even when a card stays active due to human supporting sessions.
   *
   * @returns {number} cards removed, archived, or review-cleared by this scan.
   */
  function retireMaintenanceCards(scanned, discoveredById = null) {
    if (!scanned) return 0;
    let changed = 0;
    for (const task of [...state.tasks]) {
      if (task.archived) continue;
      if (task.review?.sessionId) {
        const reviewId = task.review.sessionId;
        const reviewSig = discoveredById?.get(reviewId)?.sigKey || null;
        if (isConfirmedMachineDelegatedSession(cache.sessions[reviewId], reviewSig)) {
          dismissReview(task);
          touchRecoveredTask(task, state.recovery, 0);
          changed += 1;
        }
      }
      if (task.origin === "manual" || task.maintenanceRetained === true) continue;
      const sessions = (task.sessions || []).map((entry) => entry.id).filter(Boolean);
      if (!sessions.length) continue;
      // Every source session must have a clean, current parse classifying it as
      // machine work; one human or unverified session keeps the card active.
      if (!sessions.every((id) => isConfirmedMachineDelegatedSession(cache.sessions[id], discoveredById?.get(id)?.sigKey || null))) continue;
      const hasManualSubtask = (task.subtasks || []).some((subtask) => subtask?.source === "manual");
      const hasLockedField = (task.lockedFields || []).some((field) => field !== "status");
      const hasUserHistory = (task.history || []).some((entry) => entry?.by === "user" && entry.kind !== "create");
      const referencedByOther = state.tasks.some(
        (other) => other.id !== task.id && (other.relations || []).some((link) => link.taskId === task.id),
      );
      const ownerTouched =
        task.origin === "auto+edited" ||
        task.pinned === true ||
        hasManualSubtask ||
        hasLockedField ||
        hasUserHistory ||
        referencedByOther;
      if (ownerTouched) {
        if (task.archived !== true) {
          dismissReview(task);
          pushHistory(task, {
            kind: "archive",
            from: false,
            to: true,
            by: "ai",
            note: t("来源为插件自动维护会话，已归档"),
          });
          task.archived = true;
          touchRecoveredTask(task, state.recovery, 0);
          changed += 1;
        }
        continue;
      }
      state.tasks = state.tasks.filter((candidate) => candidate.id !== task.id);
      const suppress = sessions.filter((id) => !state.suppressedSessions.includes(id) && !findTaskBySession(id));
      state.recovery.push({
        task,
        kind: "delete",
        at: new Date().toISOString(),
        suppressed: suppress,
        automatic: "maintenance-session",
      });
      state.deletedLog.push({
        id: task.id,
        title: task.title,
        origin: task.origin,
        deletedAt: new Date().toISOString(),
        sessionIds: sessions,
        automatic: "maintenance-session",
      });
      if (suppress.length) state.suppressedSessions = [...new Set([...state.suppressedSessions, ...suppress])].slice(-500);
      changed += 1;
    }
    if (changed) {
      logInfo(`[super-kanban] retired ${changed} card(s) created for plugin maintenance sessions`);
      schedulePersist();
    }
    return changed;
  }

  const STALE_AWAITING_BASIS_RE = /(?:等待完成依据|awaiting completion evidence)/i;

  /**
   * Upgrade-safe cleanup for historical auto cards created by earlier versions
   * (or lingering past the stale window) that still carry active review /
   * interrupted / waiting_user attention. Never touches manual, edited, pinned,
   * locked-status, acceptance-criteria, live, or unfinished-user-subtask cards.
   */
  function retireStaleReviewAttention() {
    const cutoff = Date.now() - STALE_SESSION_DAYS * DAY;
    let settled = 0;
    for (const task of state.tasks) {
      if (!task || task.archived || task.origin !== "auto") continue;
      if (task.pinned || task.acceptanceCriteria) continue;
      if (task.status === "done") continue;
      const locked = new Set(Array.isArray(task.lockedFields) ? task.lockedFields : []);
      if (locked.has("status")) continue;
      if (!["review", "interrupted", "waiting_user"].includes(task.attention)) continue;
      if (task.sessionContext?.isLive) continue;
      const linkedIds = new Set([task.primarySessionId, ...(task.sessions || []).map((entry) => entry?.id)].filter(Boolean));
      let hasLiveSession = false;
      for (const sid of linkedIds) {
        const meta = sessionsById.get(sid) || cache.sessions[sid]?.meta;
        if (meta && source.sessionLiveness(meta)) {
          hasLiveSession = true;
          break;
        }
      }
      if (hasLiveSession) continue;
      if (trustedUnfinishedSubtasks(task).length > 0) continue;
      const activityAt = Math.max(Number(task.lastActivityAt) || 0, Number(task.sessionContext?.lastActivityAt) || 0);
      if (!activityAt || activityAt >= cutoff) continue;

      const from = task.status;
      if (
        task.attention === "review" &&
        task.status === "in_progress" &&
        task.ai?.engine === "llm" &&
        STALE_AWAITING_BASIS_RE.test(task.ai?.reason || "")
      ) {
        task.status = "done";
        task.completionBasis = "history_completed";
        task.attention = null;
        dismissReview(task);
        closeSubtasksForDoneTask(task);
        if (!locked.has("progress") && trustedUnfinishedSubtasks(task).length === 0) task.progress = 100;
        syncGoalStatus(task);
        pushHistory(task, {
          kind: "status",
          from,
          to: "done",
          by: "ai",
          note: t("历史会话已多日无活动，按先前的完成研判归入已完成"),
        });
      } else {
        task.attention = null;
        if (task.status === "in_progress") {
          task.status = "backlog";
          syncGoalStatus(task);
          pushHistory(task, {
            kind: "status",
            from,
            to: "backlog",
            by: "ai",
            note: t("历史会话已多日无活动，移出待处理"),
          });
        } else {
          pushHistory(task, {
            kind: "ai",
            by: "ai",
            note: t("历史会话已多日无活动，清除待处理提示"),
          });
        }
      }
      touchTask(task);
      truncateTask(task);
      settled += 1;
    }
    if (settled > 0) {
      logInfo(`[super-kanban] settled ${settled} stale historical attention card(s)`);
      schedulePersist();
    }
    return settled;
  }

  function isCasualSession(meta) {
    return meta?.casualConversation === true && !meta.goalText && !meta.parseError && !parentToChildren.get(meta.id)?.length;
  }

  /* ------------------------- review strip --------------------------- */

  /**
   * The task a session speaks for. An explicit primary session wins over a
   * supporting link so one conversation never pins a shared teammate's card.
   */
  function primaryTaskForSession(sessionId) {
    if (!sessionId) return null;
    let fallback = null;
    for (const task of state.tasks) {
      if (!task || task.archived) continue;
      if (task.primarySessionId === sessionId) return task;
      // Legacy cards without an explicit primary can still be adopted; a card
      // that names another session as primary never owns this session's review.
      if (!fallback && !task.primarySessionId && task.sessions?.some((session) => session?.id === sessionId)) fallback = task;
    }
    return fallback;
  }

  /**
   * Queue (or refresh) the "turn ended, awaiting approval" notice pinned above
   * the floating entry. Idempotent for the same turn; an accepted card is never
   * re-queued by a late scan of the turn the user already approved.
   */
  function markTaskReview(task, { sessionId, seq = 0, at = Date.now(), kind = "completed" } = {}) {
    if (!task || task.archived || !sessionId) return false;
    const nextSeq = Number(seq) > 0 ? Math.floor(Number(seq)) : 0;
    const previous = task.review;
    if (previous && previous.sessionId === sessionId && Number(previous.seq) === nextSeq && nextSeq > 0) return false;
    task.review = {
      at: Math.floor(Number(at) > 0 ? Number(at) : Date.now()),
      sessionId,
      seq: nextSeq,
      kind: REVIEW_KINDS.has(kind) ? kind : "completed",
    };
    touchTask(task);
    return true;
  }

  /** Clear the notice and remember the dismissed turn so the settle scan cannot re-queue it. */
  function dismissReview(task) {
    const review = task?.review;
    if (review?.sessionId) {
      const seq = Number(review.seq);
      if (seq > 0) recordReviewSeen(review.sessionId, seq);
      // A live event may land with seq 0; remember the dismissal so the
      // settle scan can record the real seq without pinning the same turn again.
      else recordReviewDeferred(review.sessionId);
    }
    if (task) task.review = null;
  }

  /** Remember the newest processed turn-end seq for one session (bounded). */
  function recordReviewSeen(sessionId, seq) {
    const number = Number(seq);
    if (!sessionId || !(number > 0)) return;
    if (!(Number(state.reviewSeen[sessionId]) >= number)) state.reviewSeen[sessionId] = Math.floor(number);
    const keys = Object.keys(state.reviewSeen);
    if (keys.length > REVIEW_SEEN_LIMIT) {
      for (const key of keys.slice(0, keys.length - REVIEW_SEEN_LIMIT)) delete state.reviewSeen[key];
    }
  }

  /** Remember a seq-0 dismissal until the settle scan observes the real turn. */
  function recordReviewDeferred(sessionId) {
    if (!sessionId) return;
    // Wall-clock time of the dismissal, so a later turn that ends afterwards
    // can still pin even if it lands before the settle scan.
    state.reviewDeferred[sessionId] = Date.now();
    const keys = Object.keys(state.reviewDeferred);
    if (keys.length > REVIEW_SEEN_LIMIT) {
      for (const key of keys.slice(0, keys.length - REVIEW_SEEN_LIMIT)) delete state.reviewDeferred[key];
    }
  }

  /** Consume a deferred dismissal. Returns the dismissal timestamp, or 0. */
  function consumeReviewDeferred(sessionId) {
    if (!sessionId || !state.reviewDeferred[sessionId]) return 0;
    const at = Number(state.reviewDeferred[sessionId]) || 0;
    delete state.reviewDeferred[sessionId];
    return at;
  }

  /**
   * Scan-side turn-end bookkeeping. The first sighting of an old session only
   * seeds the ledger; a later turn-end on the same session pins a review card.
   */
  function markScanReview(meta) {
    const sessionId = meta?.id;
    const seq = Number(meta?.lastTurnEnd?.seq) || 0;
    if (!sessionId || !seq) return false;
    const firstSighting = !state.reviewSeen[sessionId];
    const seen = Number(state.reviewSeen[sessionId]) || 0;
    const fresh = Date.now() - (Number(meta.lastTurnEnd.time) || 0) <= REVIEW_FRESH_MS;
    const deferredAt = Number(state.reviewDeferred[sessionId]) || 0;
    // Observations that would not pin anyway (seed-only or already in the
    // ledger) must keep the deferred marker: an in-flight or early scan may
    // still be looking at a turn older than the one the user just dismissed.
    if (firstSighting ? !fresh : seen >= seq) {
      recordReviewSeen(sessionId, seq);
      return false;
    }
    if (meta.origin === "subagent" || Number(meta.delegationDepth) > 0 || isMachineDelegatedSession(meta)) {
      recordReviewSeen(sessionId, seq);
      return false;
    }
    const task = primaryTaskForSession(sessionId);
    if (!task) {
      recordReviewSeen(sessionId, seq);
      return false;
    }
    // This observation would pin a card. Consume a deferred dismissal only
    // here, and only skip when it is the same turn (ended at or before the
    // dismissal). A later turn that landed before this scan still pins.
    // Values <= 1 are a legacy boolean sentinel that cannot tell turns apart.
    if (deferredAt) {
      consumeReviewDeferred(sessionId);
      recordReviewSeen(sessionId, seq);
      const turnTime = Number(meta.lastTurnEnd.time) || 0;
      if (deferredAt <= 1 || turnTime <= deferredAt) return false;
    } else {
      recordReviewSeen(sessionId, seq);
    }
    return markTaskReview(task, {
      sessionId,
      seq,
      at: meta.lastTurnEnd.time || Date.now(),
      kind: meta.lastTurnEnd.kind,
    });
  }

  /* --------------------- cross-session duplicate merge --------------- */

  function dedupeByText(items, limit) {
    const seen = new Set();
    const result = [];
    for (const item of items || []) {
      if (!item || typeof item.text !== "string") continue;
      const key = item.text.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(item);
      if (result.length >= limit) break;
    }
    return result;
  }

  function mergeTaskInto(target, source) {
    const beforeTarget = structuredClone(target);
    const sessions = new Map((target.sessions || []).map((session) => [session.id, session]));
    for (const session of source.sessions || []) {
      if (!sessions.has(session.id)) sessions.set(session.id, session);
    }
    if (sessions.size > MAX_SESSIONS_PER_TASK) throw badRequest(t("合并后关联会话过多"));
    const subtasks = mergeSubtasks(target.subtasks, source.subtasks);
    const manualTexts = new Set([...target.subtasks, ...source.subtasks].filter((item) => item.source === "manual").map((item) => item.text));
    if (manualTexts.size > MANUAL_SUBTASK_LIMIT) throw badRequest(t("合并后手动子任务过多"));
    const acceptanceCriteria = [...new Set([target.acceptanceCriteria, source.acceptanceCriteria].filter(Boolean))].join("\n\n");
    if (acceptanceCriteria.length > ACCEPTANCE_TEXT_LIMIT) throw badRequest(t("合并后验收条件过长，请先精简验收条件"));
    if (target.projectId && source.projectId && target.projectId !== source.projectId) {
      throw badRequest(t("两张任务属于不同项目，请先调整项目归属"));
    }
    const notes = [...new Set([target.notes, source.notes].filter(Boolean))].join("\n\n");
    if (notes.length > NOTES_LIMIT) throw badRequest(t("合并后备注过长，请先精简备注"));
    target.projectId ||= source.projectId;
    target.notes = notes;
    target.dueDate = [target.dueDate, source.dueDate].filter(Boolean).sort()[0] || null;
    target.acceptanceCriteria = acceptanceCriteria;
    target.sessions = [...sessions.values()].map((entry) => ({ ...entry, linkedByUser: true }));
    target.primarySessionId ||= source.primarySessionId;
    target.sessionContext ||= source.sessionContext;
    target.goal = target.goal?.text ? target.goal : source.goal;
    target.evidence = mergeTaskEvidence(target.evidence, source.evidence);
    target.keyFacts = mergeKeyFacts(target.keyFacts, source.keyFacts);
    target.subtasks = subtasks;
    target.artifacts = mergeArtifacts(target.artifacts, source.artifacts);
    target.resolvedIssues = [...new Set([...(target.resolvedIssues || []), ...(source.resolvedIssues || [])])].slice(-50);
    const resolved = new Set(target.resolvedIssues);
    target.issues = dedupeByText([...target.issues, ...source.issues].filter((issue) =>
      issue.source === "manual" || !resolved.has(issueKey(issue))), ISSUE_LIMIT);
    target.nextSteps = [...new Set([...target.nextSteps, ...source.nextSteps])].slice(0, NEXTSTEP_LIMIT);
    target.milestones = dedupeByText([...target.milestones, ...source.milestones], MILESTONE_LIMIT);
    target.lastActivityAt = Math.max(target.lastActivityAt || 0, source.lastActivityAt || 0);
    target.origin = target.origin === "auto" ? "auto+edited" : target.origin;
    reopenIfSubtasksUnfinished(target);
    syncProgressFromSubtasks(target);
    syncGoalStatus(target);
    refreshSessionEvidenceCounts(target);
    touchTask(target);
    pushHistory(target, { kind: "merge", by: "user", note: t("合并任务：{0}", [source.title]) });
    state.recovery.push({
      task: source,
      kind: "merge",
      at: new Date().toISOString(),
      beforeTarget,
      targetUpdatedAt: target.updatedAt,
    });
    state.tasks = state.tasks.filter((task) => task.id !== source.id);
    return target;
  }

  function sessionPlaceholderTitle(sessionId) {
    return t("会话 {0}", [String(sessionId || "").slice(-6)]);
  }

  function clippedTitleVariants(title) {
    const raw = typeof title === "string" ? title.trim() : "";
    if (!raw) return [];
    return [...new Set([raw, clipText(raw, 40), clipText(raw, 48), clipText(raw, TITLE_TEXT_LIMIT)])];
  }

  function titlesAlign(left, right) {
    if (!left || !right) return false;
    const rightSet = new Set(clippedTitleVariants(right));
    return clippedTitleVariants(left).some((item) => rightSet.has(item));
  }

  function isSourceSessionForTask(task, sessionId) {
    if (!task || !sessionId) return false;
    if (task.primarySessionId) return task.primarySessionId === sessionId;
    return task.sessions?.[0]?.id === sessionId;
  }

  function lastAppliedSessionTitle(task, sessionId) {
    const entry = (task.sessions || []).find((session) => session.id === sessionId);
    return typeof entry?.title === "string" ? entry.title.trim() : "";
  }

  /**
   * True when the card is still showing a scanner placeholder or the last
   * session-derived title. A title the user (or an older client) set to
   * something else is left alone. Manual tasks and locked titles never qualify.
   */
  function isAutoTrackedTitle(task, sessionId) {
    const current = typeof task.title === "string" ? task.title.trim() : "";
    if (!current) return true;
    if (current === sessionPlaceholderTitle(sessionId)) return true;
    const last = lastAppliedSessionTitle(task, sessionId);
    return Boolean(last) && titlesAlign(current, last);
  }

  function canFollowSessionTitle(task, sessionId) {
    if (!task || task.origin === "manual") return false;
    if ((task.lockedFields || []).includes("title")) return false;
    if (!isSourceSessionForTask(task, sessionId)) return false;
    return isAutoTrackedTitle(task, sessionId);
  }

  function canAnalysisUpdateTitle(task, meta, options = {}) {
    if (!task) return false;
    if ((task.lockedFields || []).includes("title")) return false;
    if (!isSourceSessionForTask(task, meta?.id)) return false;
    // An explicit re-judge (task.analyze) may update a manual card's title,
    // matching the existing locked-field exception for options.explicit.
    if (options.explicit) return true;
    if (task.origin === "manual") return false;
    if (task.origin === "auto") return true;
    return isAutoTrackedTitle(task, meta.id);
  }

  function syncTaskTitleFromSession(task, meta) {
    if (!task || !meta) return false;
    const next = clipText(meta.title || "", TITLE_TEXT_LIMIT);
    if (!next || task.title === next) return false;
    if (!canFollowSessionTitle(task, meta.id)) return false;
    task.title = next;
    return true;
  }

  function sessionEntryFromMeta(meta, evidenceCount = 0) {
    return {
      id: meta.id,
      title: meta.title || t("会话 {0}", [String(meta.id).slice(-6)]),
      seqEnd: meta.lastEventSeq || 0,
      evidenceCount,
    };
  }

  function isEligibleForAutoTask(meta, cutoff) {
    if (meta.origin !== "main") return false;
    // A plugin's own maintenance run is machine work, not an owner task.
    if (isMachineDelegatedSession(meta)) return false;
    if (!meta.hasUserMessages) return false;
    if (state.ignoredSessions.includes(meta.id)) return false;
    if (state.suppressedSessions.includes(meta.id)) return false;
    if (meta.workspaceId && (state.settings.excludeWorkspaces || []).includes(meta.workspaceId)) return false;
    const activityAt = Number(meta.lastActivityAt) || 0;
    return !activityAt || activityAt >= cutoff || source.sessionLiveness(meta);
  }

  function activeCutoff() {
    return Date.now() - state.settings.initialDays * DAY;
  }

  function promptCandidateTasks(meta) {
    const bound = findTaskBySession(meta.id);
    const cutoff = activeCutoff();
    const recent = meta.workspaceId ? state.tasks
      .filter((task) => task !== bound && !task.archived && task.origin !== "manual" &&
        task.workspaceId === meta.workspaceId && task.lastActivityAt >= cutoff)
      .sort((left, right) => right.lastActivityAt - left.lastActivityAt) : [];
    const result = bound ? [bound, ...recent.slice(0, 2)] : recent.slice(0, 3);
    return result.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      progress: task.progress,
      sessions: task.sessions,
    }));
  }

  /** Build the compact meta object persisted in sessions-cache.json. */
  function cacheEntryFor(parsed, discovered) {
    const meta = source.metaFromParsed(parsed);
    const previous = cache.sessions[meta.id]?.meta || null;
    meta.workspaceId = discovered?.workspaceId ?? previous?.workspaceId ?? null;
    meta.workspaceTitle = discovered?.workspaceTitle ?? previous?.workspaceTitle ?? null;
    meta.workspacePath = discovered?.workspacePath ?? previous?.workspacePath ?? null;
    meta.goalText = discovered?.goalText ?? meta.goalText ?? previous?.goalText ?? null;
    meta.goalStatus = discovered?.goalStatus ?? meta.goalStatus ?? previous?.goalStatus ?? null;
    meta.turnOutline = parsed.turnOutline || previous?.turnOutline || [];
    // Keep the meaningful-change gate markers across re-parses.
    meta.aiAt = previous?.aiAt || null;
    meta.aiLastSeq = previous?.aiLastSeq || 0;
    meta.aiUserCount = previous?.aiUserCount || 0;
    meta.aiTurnEndKind = previous?.aiTurnEndKind ?? null;
    meta.aiDigestBytes = previous?.aiDigestBytes || 0;
    meta.llmError = previous?.llmError || null;
    meta.aiErrorAt = previous?.aiErrorAt || null;
    // Marks a parse that prefers session/title events over the projcache
    // placeholder. Stale caches from earlier versions re-parse once.
    meta.titleRev = 2;
    // Marks a parse that classifies machine-delegated maintenance sessions.
    // Caches written before this field existed re-parse once so the cards that
    // those passes created are never resurrected by an unchanged log.
    meta.delegatedRev = 1;
    meta.casualConversation = isCasualConversation(parsed);
    return { sigKey: meta.sigKey, meta };
  }

  function hydrateMeta(discovered) {
    const cached = cache.sessions[discovered.id];
    const meta = cached?.meta
      ? { ...cached.meta }
      : {
          id: discovered.id,
          file: discovered.file,
          dir: discovered.dir,
          sig: discovered.sig,
          sigKey: discovered.sigKey,
          title: discovered.title,
          createdAt: discovered.createdAt,
          cwd: discovered.cwd,
          parentSession: discovered.parentSession,
          delegationDepth: discovered.delegationDepth,
          origin: discovered.origin,
          lastActivityAt: discovered.lastActivityAt,
          lastEventSeq: 0,
          eventCount: 0,
          turnCount: discovered.turnCount,
          isLive: false,
          hasUserMessages: false,
          userCount: 0,
          deliverableCount: 0,
          errorCount: 0,
          todoCounts: { total: 0, completed: 0, pending: 0, inProgress: 0 },
          turnOutline: discovered.turnOutline,
          activity: {},
          aiAt: null,
        };
    // Workspace registry can change between scans — always trust discovery.
    meta.workspaceId = discovered.workspaceId ?? meta.workspaceId ?? null;
    meta.workspaceTitle = discovered.workspaceTitle ?? meta.workspaceTitle ?? null;
    meta.workspacePath = discovered.workspacePath ?? meta.workspacePath ?? null;
    meta.goalText = discovered.goalText ?? meta.goalText ?? null;
    meta.goalStatus = discovered.goalStatus ?? meta.goalStatus ?? null;
    meta.file = discovered.file;
    meta.dir = discovered.dir;
    meta.sig = discovered.sig;
    meta.sigKey = discovered.sigKey;
    return meta;
  }

  function collectSubagentSummary(parsed, meta) {
    return {
      id: parsed.id,
      title: parsed.title,
      isLive: parsed.isLive,
      lastActivityAt: parsed.lastActivityAt,
      lastEventSeq: parsed.lastEvent?.seq || 0,
      eventCount: parsed.eventCount,
      turnEndKind: parsed.lastTurnEnd?.kind || null,
      lastAssistantText: parsed.lastAssistantText?.text || "",
      deliverables: parsed.deliverables.length,
    };
  }

  /**
   * Fold subagent sessions into the parent task as evidence items, so the board
   * stays clean (no cards for subagents) while their work remains traceable.
   */
  function foldChildEvidence(analysis, meta, childSummaries) {
    const childIds = parentToChildren.get(meta.id) || [];
    if (!childIds.length) return analysis;
    const extra = [];
    for (const childId of childIds) {
      const child = childSummaries.get(childId);
      if (!child) continue;
      const outcome = { completed: t("本轮结束"), error: t("以错误结束"), aborted: t("已中止"), interrupted: t("已中断") };
      const stateLabel = child.isLive ? t("运行中") : outcome[child.turnEndKind] || t("状态待确认");
      const kind = child.isLive ? "tool" : "artifact";
      extra.push({
        id: `e_${childId.slice(-6)}_subagent`,
        kind,
        text: t("子代理会话「{0}」{1}（{2} 事件{3}）", [clipText(child.title, 40), stateLabel, child.eventCount, child.deliverables ? t("，{0} 次交付", [child.deliverables]) : ""]),
        quote: clipText(child.lastAssistantText || child.title, 240),
        seq: child.lastEventSeq,
        time: child.lastActivityAt,
        sessionId: child.id,
        sessionTitle: child.title,
      });
    }
    if (!extra.length) return analysis;
    return { ...analysis, evidence: mergeTaskEvidence(extra, analysis.evidence) };
  }

  /** Parse one discovered session; updates cache; returns parse result. */
  function parseDiscovered(discovered) {
    const meta = hydrateMeta(discovered);
    const parsed = source.loadParsed(meta);
    return { parsed, meta };
  }

  function startScan(mode = "incremental") {
    return runWithLanguage(resolveBoardLanguage(), () => scanNow(mode));
  }

  function scanNow(mode = "incremental") {
    if (stopped) return { ok: false, error: "stopped", message: t("服务已停止") };
    if (loaded.stateWriteBlocked) return { ok: false, error: "storage-unavailable", message: t("无法读取看板存储，请检查后重启 DSH") };
    // The analyzer instance (budget/transport) is shared with explicit AI
    // commands, so a scan must never overlap task.analyze/task.polishPrompt.
    if (aiBusy) return { ok: false, error: "busy", message: t("AI 任务进行中，请稍后再试") };
    if (scanPromise) return { ok: false, error: "busy", message: t("扫描正在进行中") };
    const scanMode = mode === "full" ? "full" : "incremental";
    scanCancel = false;
    scanAbort = new AbortController();
    const startedAt = new Date();
    lastScanStartedAt = startedAt.getTime();
    if (turnScanSettledAt <= lastScanStartedAt) {
      turnScanSettledAt = 0;
      turnScanDeadline = 0;
    } else if (turnScanDeadline <= lastScanStartedAt) {
      // A burst can trigger a scan while its most recent event is still settling.
      turnScanDeadline = lastScanStartedAt + TURN_SCAN_MAX_WAIT_MS;
    }
    scanHasConclusion = false;
    state.scan = {
      ...emptyScanState(),
      state: "running",
      phase: "discover",
      mode: scanMode,
      first: !state.settings.lastScanAt || (state.scan.first && (state.scan.state !== "done" || state.scan.cancelled)),
      startedAt: startedAt.toISOString(),
    };
    setScanMessage((t) => t("正在发现会话…"));
    scanDigestBytes = [];
    scanRetiredMaintenanceCards = 0;
    broadcastScan(true);
    scanPromise = (async () => {
      let failure = null;
      try {
        await new Promise(setImmediate);
        if (!stopped && !scanCancel) await runScanBody(scanMode);
      } catch (error) {
        failure = error;
        logWarn(`[super-kanban] scan failed: ${String(error?.message || error)}`);
      } finally {
        // Finalization must never reject: scanPromise is the scan mutex, so a
        // throw here would leave every future scan permanently "busy" and emit
        // an unhandled rejection into the host process.
        try {
          if (!stopped) finalizeScan(failure, startedAt);
        } catch (error) {
          logWarn(`[super-kanban] scan finalize failed: ${String(error?.message || error)}`);
        } finally {
          scanPromise = null;
          scanAbort = null;
        }
      }
    })();
    return { ok: true, data: { accepted: true, mode: scanMode, startedAt: state.scan.startedAt } };
  }

  /** Commit one scan's outcome, usage counters and derived board data. */
  function finalizeScan(failure, startedAt) {
    const finishedAt = new Date();
    state.scan.state = failure ? "error" : "done";
    state.scan.phase = null;
    state.scan.cancelling = false;
    state.scan.cancelled = scanCancel;
    state.scan.finishedAt = finishedAt.toISOString();
    state.scan.error = failure ? String(failure?.message || failure) : null;
    if (failure) setScanMessage((t) => t("扫描失败：{0}", [state.scan.error]));
    else if (scanCancel) setScanMessage((t) => t("扫描已取消（已完成部分保留）"));
    else if (!scanHasConclusion) {
      setScanMessage((t) => t("扫描完成：{0}/{1} 个会话", [state.scan.processed, state.scan.total]));
    }
    state.settings.lastScanAt = finishedAt.toISOString();
    state.activity = computeActivity();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    const digestBytesAvg = scanDigestBytes.length
      ? Math.round(scanDigestBytes.reduce((sum, value) => sum + value, 0) / scanDigestBytes.length)
      : 0;
    state.usage = rolloverUsage(state.usage);
    state.usage.lastScan = {
      calls: state.scan.aiCalls,
      tokens: state.scan.tokens,
      durationMs,
      digestBytesAvg,
    };
    recordUsage({ calls: state.scan.aiCalls, tokens: state.scan.tokens });
    if (!persistState()) {
      state.scan.state = "error";
      state.scan.error = t("无法保存扫描结果");
      setScanMessage((t) => t("扫描结果尚未保存，请检查存储后重试"));
    } else {
      persistCache();
    }
    broadcastScan(true);
    emitChanged("scan", state.scan.newTasks + state.scan.updatedTasks + scanRetiredMaintenanceCards);
    logInfo(
      `[super-kanban] scan ${failure ? "failed" : "done"} · processed=${state.scan.processed}/${state.scan.total} · new=${state.scan.newTasks} updated=${state.scan.updatedTasks}${scanRetiredMaintenanceCards ? ` retired=${scanRetiredMaintenanceCards}` : ""} aiCalls=${state.scan.aiCalls}`,
    );
  }

  async function runScanBody(mode) {
    const discovery = source.discover();
    state.scan.discoveryIncomplete = discovery.inaccessible;
    if (!discovery.complete && discovery.sessions.length === 0 &&
        (!discovery.missingRoot || Object.keys(cache.sessions).length || sessionsById.size)) {
      throw new Error(t("会话目录暂不可读，请检查 DSH 数据目录后重试"));
    }
    parentToChildren = indexSessionChildren(discovery.childToParent || []);
    const discoverySessions = discovery.sessions;
    state.scan.phase = "read";
    state.scan.total = discoverySessions.length;
    setScanMessage((t) => t("发现 {0} 个会话，开始分析…", [discoverySessions.length]));
    broadcastScan(true);

    const cutoff = mode === "full" ? 0 : activeCutoff();
    const discoveredById = new Map(discoverySessions.map((entry) => [entry.id, entry]));
    const retirementCandidateSessions = new Set();
    for (const task of state.tasks) {
      if (!task || task.archived) continue;
      if (task.review?.sessionId) retirementCandidateSessions.add(task.review.sessionId);
      if (task.origin === "manual" || task.maintenanceRetained === true) continue;
      for (const entry of task.sessions || []) {
        if (entry?.id) retirementCandidateSessions.add(entry.id);
      }
    }
    const childSummaries = new Map();
    let lowValueSkipped = 0;
    let aiBudgetExhausted = false;
    const hasAnalyzer = analyzerHasService();
    scanDigestBytes = [];
    /** @type {Array<{meta:object, digest:string, rules:object, context:object, needsAi:boolean}>} */
    const analysisJobs = [];

    let yieldAt = performance.now() + SCAN_SLICE_MS;
    for (const discovered of discoverySessions) {
      if (performance.now() >= yieldAt) {
        await new Promise(setImmediate);
        yieldAt = performance.now() + SCAN_SLICE_MS;
      }
      if (stopped || scanCancel) break;
      state.scan.processed += 1;
      if (state.scan.processed % 4 === 0) {
        setScanMessage((t) => t("分析 {0}/{1} 个会话…", [state.scan.processed, state.scan.total]));
        broadcastScan();
      }
      try {
        const cached = cache.sessions[discovered.id];
        const changed = !cached || cached.sigKey !== discovered.sigKey || cached.meta.file !== discovered.file;
        let meta = hydrationSafe(discovered);
        let parsed = null;
        const activityAt = Math.max(Number(discovered.lastActivityAt) || 0, Number(meta?.lastActivityAt) || 0);
        // A changed log may contain a new turn even while the projection cache
        // is stale. Unchanged historical logs only need their compact metadata,
        // except when an active legacy card needs one-time `delegatedRev`
        // classification so incremental scans can retire old maintenance cards.
        const latest = changed ? Math.max(activityAt, discovered.sig.mtimeMs) : activityAt || discovered.sig.mtimeMs;
        const needsMaintenanceCheck =
          retirementCandidateSessions.has(discovered.id) &&
          !cached?.meta?.parseError &&
          (cached?.meta?.delegatedRev !== 1 || cached?.unparsed || changed);
        if (latest < cutoff && !source.sessionLiveness(meta || discovered) && !needsMaintenanceCheck) {
          state.scan.historicalSkipped += 1;
          if (meta) {
            if (!cached) cache.sessions[discovered.id] = { sigKey: discovered.sigKey, meta, unparsed: true };
            sessionsById.set(discovered.id, meta);
          }
          continue;
        }
        const preEligible = meta ? isEligibleForAutoTask(meta, cutoff) : false;
        const bound = findTaskBySession(discovered.id);
        const supporting = isSupportingSession(bound, discovered.id);
        const failureCooling = cached?.meta?.aiErrorAt &&
          Date.now() - (Date.parse(cached.meta.aiErrorAt) || 0) < AI_ERROR_COOLDOWN_MS;
        // Revisit unchanged logs whose latest turn still needs an AI verdict,
        // including retries for a turn newer than an existing verdict.
        const aiDueBeforeParse = preEligible && !supporting && state.settings.aiEnabled && hasAnalyzer &&
          !failureCooling && !isLowValueForAi(meta) && shouldRunAi(meta, cached?.meta);
        const cachedCasual = isCasualSession(meta);
        const forceMainParse =
          preEligible && (mode === "full" || (!meta.parseError && (
            (!cachedCasual && (!bound || aiDueBeforeParse || cached?.pendingApply)) ||
            typeof meta.hasOpenTurn !== "boolean" || source.sessionLiveness(meta) !== meta.isLive
          )));
        // Earlier caches lack the preferred title or the conversation verdict.
        // Re-parse once so existing cards get both on upgrade.
        // An unchanged file that already failed to parse must not be retried
        // every incremental scan (the error path stores the current signature
        // for that reason). A later file change still retries via `changed`.
        const metadataStale =
          Boolean(cached?.meta) && (cached.meta.titleRev !== 2 || typeof cached.meta.casualConversation !== "boolean" || cached.meta.delegatedRev !== 1) && !cached.meta.parseError;
        if (changed || cached?.unparsed || forceMainParse || metadataStale || (mode === "full" && meta?.parseError)) {
          try {
            const result = parseDiscovered(discovered);
            parsed = result.parsed;
            const entry = cacheEntryFor(parsed, discovered);
            meta = entry.meta;
            cache.sessions[discovered.id] = entry;
          } catch (error) {
            const previous = cache.sessions[discovered.id];
            const message = String(error?.message || error);
            // Keep the last good metadata (the board stays usable) but store the
            // CURRENT signature: an unchanged corrupt file is then not re-read on
            // every scan. A partially-written log keeps growing, so its sigKey
            // changes and the next scan retries the parse automatically.
            cache.sessions[discovered.id] = {
              sigKey: discovered.sigKey,
              meta: { ...(previous?.meta || meta || {}), id: discovered.id, parseError: message },
            };
            logWarn(`[super-kanban] skip session ${discovered.id}: ${message}`);
            continue;
          }
        } else if (meta) {
          cache.sessions[discovered.id] = { ...cached, sigKey: discovered.sigKey, meta };
        }
        if (!meta || meta.parseError) continue;
        const cachedMeta = cached?.meta || null;
        // Re-evaluate eligibility with fresh parse data (first scan has no cache).
        const eligible = isEligibleForAutoTask(meta, cutoff);
        if (parsed && meta.origin === "subagent") childSummaries.set(meta.id, collectSubagentSummary(parsed, meta));
        sessionsById.set(discovered.id, meta);
        if (eligible && !bound && isCasualSession(meta)) {
          state.scan.conversationSkipped += 1;
          continue;
        }
        if (parsed && eligible) {
          // Persist this marker with the parse signature until the card has
          // actually consumed the result. A cancel/restart can happen in between.
          cache.sessions[meta.id].pendingApply = true;
          parsed.evidence = source.collectEvidence(parsed);
          const workspaceTitle = meta.workspaceTitle;
          const rules = analyzeSessionRules(parsed, {
            workspaceTitle,
            workspacePath: meta.workspacePath,
            maxTasks: state.settings.maxTasksPerSession || 3,
          });
          const context = buildV2Context(parsed, meta, workspaceTitle);
          context.attention = rules.tasks[0]?.attention;
          context.completionBasis = rules.tasks[0]?.completionBasis;
          // v2 token gate: low-value sessions and unchanged verdict inputs stay rules-only.
          const lowValue = isLowValueForAi(meta);
          if (lowValue) lowValueSkipped += 1;
          // A session whose last analysis failed cools down before it burns
          // another budget unit (upstream outages must not drain the daily budget).
          const aiDue = !supporting && state.settings.aiEnabled && !lowValue && !failureCooling && shouldRunAi(meta, cachedMeta);
          let digest = "";
          let digestBytes = 0;
          if (aiDue) {
            digest = source.buildDigest(parsed, {
              workspaceTitle,
              existingTasks: promptCandidateTasks(meta),
              baselineSeq: cachedMeta?.aiLastSeq || 0,
            });
            digestBytes = Buffer.byteLength(digest, "utf8");
            scanDigestBytes.push(digestBytes);
          }
          analysisJobs.push({
            meta,
            changed,
            firstAnalysis: !cachedMeta?.aiAt,
            digest,
            digestBytes,
            rules,
            context,
            lowValue,
            needsAi: aiDue,
          });
        }
      } catch (error) {
        // One broken session must never break the scan.
        logWarn(`[super-kanban] session ${discovered.id} failed: ${String(error?.message || error)}`);
      }
      if (state.scan.processed % 6 === 0) schedulePersist();
    }

    // Phase B: LLM analysis (model route + meaningful-change gate + budgets).
    // The model route is resolved once per scan; an unavailable route degrades
    // the whole AI phase to rules-only instead of failing the scan.
    let aiDeferredReason = null;
    let unavailableRoute = null;
    let aiFailureCount = 0;
    const isAiCandidate = ({ meta }) => isEligibleForAutoTask(meta, cutoff) && !isSupportingSession(findTaskBySession(meta.id), meta.id);
    const aiJobs = analysisJobs.filter((job) => job.needsAi && isAiCandidate(job)).sort(compareAiJobs);
    state.scan.aiDue = aiJobs.length;
    if (aiJobs.length > 0) {
      const dailyRemaining = dailyAiRemaining();
      if (!state.settings.aiEnabled || scanCancel || stopped) {
        state.scan.aiBudget = 0;
        state.scan.aiPending = aiJobs.length;
      } else {
        const route = aiSelection(llmService());
        if (!route.ok) {
          unavailableRoute = route;
          state.scan.aiBudget = 0;
          state.scan.aiPending = aiJobs.length;
          logWarn(`[super-kanban] AI route unavailable (${route.reason}); rules only this scan`);
        } else {
          const dailyLimit = Number(state.settings.dailyAiCallLimit) || DEFAULT_SETTINGS.dailyAiCallLimit;
          const perScanLimit = perScanAiLimit();
          // The contract defines the scan budget as min(due sessions, per-scan
          // limit, daily remaining); capping at the due count also keeps the
          // reported budget/progress meaningful (e.g. 1/2, not 1/150).
          const scanBudget = Math.max(0, Math.min(perScanLimit, dailyRemaining, aiJobs.length));
          const dailyCapped = dailyRemaining <= perScanLimit;
          state.scan.aiBudget = scanBudget;
          state.scan.aiDailyUsed = state.usage.budgetUsed;
          state.scan.aiDailyLimit = dailyLimit;
          analyzer.resetBudget(scanBudget);
          if (scanBudget <= 0) {
            aiDeferredReason = "daily";
            aiBudgetExhausted = true;
            state.scan.aiPending = aiJobs.length;
            for (const job of aiJobs) job.llmBudgetExceeded = true;
            setScanMessage((t) => t("今日 AI 预算已用完（{0}/{1}），本次仅规则分析", [state.usage.budgetUsed, state.settings.dailyAiCallLimit]));
            logWarn("[super-kanban] daily AI budget exhausted; rules only this scan");
          } else {
            state.scan.phase = "ai";
            setScanMessage((t) => t("AI 研判 {0} 个会话（预算 {1}）…", [aiJobs.length, scanBudget]));
            broadcastScan(true);
            // Wall-clock guard for the whole AI stage: a slow/retrying provider
            // must never keep the scan mutex for hours.
            const aiDeadline = Date.now() + aiScanMaxMsValue;
            const phaseTimeout = AbortSignal.timeout(Math.max(1, Math.ceil(aiScanMaxMsValue)));
            const phaseSignal = AbortSignal.any([scanAbort.signal, phaseTimeout]);
            for (let index = 0; index < aiJobs.length; index += MAX_AI_CONCURRENCY) {
              if (scanCancel || stopped || !state.settings.aiEnabled) break;
              if (Date.now() >= aiDeadline) {
                aiDeferredReason = "time";
                for (const job of aiJobs.slice(index)) job.llmDeferred = true;
                logWarn("[super-kanban] AI stage wall-clock limit reached; remaining sessions deferred");
                break;
              }
              // Budget accounting uses analyzer attempts (failed analyses count
              // against the budget too), not just successful calls.
              if (readAnalyzerBudget().calls >= scanBudget) {
                aiDeferredReason = dailyCapped ? "daily" : "budget";
                aiBudgetExhausted = true;
                for (const job of aiJobs.slice(index)) job.llmBudgetExceeded = true;
                logWarn("[super-kanban] per-scan AI budget exhausted; remaining sessions deferred");
                break;
              }
              const batch = aiJobs.slice(index, index + MAX_AI_CONCURRENCY).filter(isAiCandidate);
              await Promise.all(
                batch.map(async (job) => {
                  const result = await analyzer.analyze({
                    provider: route.provider,
                    model: route.model,
                    digest: job.digest,
                    existingTasks: promptCandidateTasks(job.meta),
                    signal: phaseSignal,
                  });
                  if (result.ok) {
                    job.llm = result;
                    state.scan.aiCalls += 1;
                    state.scan.tokens += result.usage?.totalTokens || 0;
                  } else if (result.code === "budget") {
                    job.llmBudgetExceeded = true;
                    // Fix the mixed case: a budget hit alone must still emit the
                    // "budget used up" hint even when other calls failed.
                    aiBudgetExhausted = true;
                  } else if (result.code === "aborted") {
                    job.llmAborted = true;
                  } else {
                    aiFailureCount += 1;
                    markAiError(job.meta);
                    logWarn("[super-kanban] LLM analysis degraded to rules");
                  }
                }),
              );
              state.scan.aiBudgetUsed = readAnalyzerBudget().calls;
              state.scan.aiDailyUsed = state.usage.budgetUsed;
              setScanMessage((t) => t("AI 研判 {0}/{1} 个会话（今日 {2}/{3}）…", [state.scan.aiBudgetUsed, aiJobs.length, state.usage.budgetUsed, state.settings.dailyAiCallLimit]));
              broadcastScan();
              if (phaseTimeout.aborted) {
                aiDeferredReason = "time";
                break;
              }
            }
          }
          const budgetAfter = readAnalyzerBudget();
          state.scan.aiBudgetUsed = budgetAfter.calls;
          state.scan.aiDailyUsed = state.usage.budgetUsed;
          state.scan.aiAttempts = budgetAfter.attempts;
          state.scan.aiPending = state.settings.aiEnabled ? aiJobs.filter((job) => !job.llm && isAiCandidate(job)).length : 0;
          if (state.scan.aiPending && dailyAiRemaining() <= 0) aiDeferredReason = "daily";
          else if (!aiDeferredReason && aiBudgetExhausted) aiDeferredReason = dailyCapped ? "daily" : "budget";
          state.scan.aiDeferredReason = aiDeferredReason;
        }
      }
    }

    // Phase C: merge analyses into the board.
    if (!stopped && !scanCancel) {
      state.scan.phase = "apply";
      state.scan.applyTotal = analysisJobs.length;
      setScanMessage((t) => t("正在更新看板…"));
      broadcastScan(true);
    }
    let addedReviews = 0;
    const updatedTasks = new Set();
    yieldAt = performance.now() + SCAN_SLICE_MS;
    for (const job of analysisJobs) {
      if (performance.now() >= yieldAt) {
        await new Promise(setImmediate);
        yieldAt = performance.now() + SCAN_SLICE_MS;
      }
      if (stopped) break;
      if (scanCancel) break;
      state.scan.applyProcessed += 1;
      broadcastScan();
      const { meta, rules, context } = job;
      // The user may delete, ignore or move a session out of scope while AI runs.
      if (!isEligibleForAutoTask(meta, cutoff)) continue;
      let changes;
      try {
        const bound = findTaskBySession(meta.id);
        if (isSupportingSession(bound, meta.id)) {
          const analysis = rules.tasks[0] && foldChildEvidence(rules.tasks[0], meta, childSummaries);
          if (updateSupportingSession(bound, meta, context, analysis?.evidence || [])) changes = { updated: [bound.id] };
        } else if (job.llm) {
          if (job.llm.ignore) {
            applyAiMeta(meta.id, meta, { digestBytes: job.digestBytes });
            // The analyzer may skip task fields, but the turn still ended:
            // keep the review ledger moving so a missed live event catches up.
            if (!scanCancel && markScanReview(meta)) {
              addedReviews += 1;
              schedulePersist();
            }
            delete cache.sessions[meta.id].pendingApply;
            continue;
          }
          const llmModel = job.llm.model || "";
          const llmProvider = job.llm.provider || null;
          const normalized = job.llm.tasks
            .slice(0, Math.max(1, state.settings.maxTasksPerSession || 3))
            .map((raw) => normalizeAnalysis(raw, context, { engine: "llm", model: llmModel }))
            .filter(Boolean)
            .map((analysis) => ({
              ...analysis,
              evidence: mergeTaskEvidence(analysis.evidence, rules.tasks?.[0]?.evidence || []),
              keyFacts: mergeKeyFacts(analysis.keyFacts, rules.tasks?.[0]?.keyFacts || []),
            }));
          if (normalized.length > 0) {
            changes = applyAnalysisList(normalized, meta, context, {
              engine: "llm",
              model: llmModel,
              provider: llmProvider,
              rules,
              childSummaries,
              context,
            });
          } else {
            changes = applyAnalysisList(rules.tasks, meta, context, {
              engine: "rules",
              model: "",
              provider: null,
              rules,
              childSummaries,
              context,
            });
          }
          applyAiMeta(meta.id, meta, { digestBytes: job.digestBytes });
        } else {
          // No AI this round (gated / low-value / budget / failure): never
          // downgrade an existing LLM verdict — only refresh deterministic v2
          // fields (sessionContext/artifacts/subtasks/progress).
          if (bound?.ai?.engine === "llm") {
            if (refreshTaskDeterministic(bound, meta, context)) changes = { updated: [bound.id] };
          } else {
            changes = applyAnalysisList(rules.tasks, meta, context, {
              engine: "rules",
              model: "",
              provider: null,
              rules,
              childSummaries,
              context,
            });
          }
        }
        if (changes) {
          for (const id of changes.updated) updatedTasks.add(id);
          state.scan.updatedTasks = updatedTasks.size;
          state.scan.newTasks += changes.created || 0;
          if (changes.updated.length || changes.created) schedulePersist();
        }
        delete cache.sessions[meta.id].pendingApply;
      } catch (error) {
        logWarn(`[super-kanban] merge failed for ${meta.id}: ${String(error?.message || error)}`);
      }
      // A turn that ended since the last scan pins its review card, whether or
      // not the analysis produced a field change. Accepted cards are skipped.
      if (!scanCancel && markScanReview(meta)) {
        addedReviews += 1;
        schedulePersist();
      }
    }

    if (addedReviews > 0) emitChanged("turn-end", addedReviews);
    // Repair cards that earlier scans created for a plugin's own maintenance
    // sessions (they used to look like ordinary top-level sessions). Their
    // source session is re-classified above, so the card has no owner meaning
    // and must go; the sessions are suppressed so no later scan rebuilds them.
    if (!scanCancel && discovery.complete) {
      scanRetiredMaintenanceCards = retireMaintenanceCards(state.scan.processed, discoveredById) + retireStaleReviewAttention();
    }
    // Phase D: persist derived board data + the human-readable scan conclusion.
    if (discovery.complete) pruneCache(discoverySessions);
    const workspaces = new Map(discovery.complete ? [] : state.workspaces.map((workspace) => [workspace.id, workspace]));
    for (const workspace of discovery.workspaces) workspaces.set(workspace.id, workspace);
    state.workspaces = computeWorkspaces([...workspaces.values()], [...sessionsById.values()]);
    if (scanCancel) {
      setScanMessage((t) => t("扫描已取消"));
    } else {
      setScanMessage((t) => buildScanMessage(t, {
        lowValueSkipped,
        unavailableRoute,
        aiDeferredReason,
        aiBudget: state.scan.aiBudget,
        aiPending: state.scan.aiPending,
        aiFailureCount,
      }) + (discovery.inaccessible ? t(" · 部分会话目录无法读取，请检查后重试") : ""));
      scanHasConclusion = true;
    }
    broadcastScan(true);
    // Cache entries for sessions that were never parsed keep their old meta.
    for (const discovered of discoverySessions) {
      if (!cache.sessions[discovered.id]) {
        cache.sessions[discovered.id] = { sigKey: discovered.sigKey, meta: hydrateMeta(discovered), unparsed: true };
      }
    }
  }

  function hydrationSafe(discovered) {
    try {
      return hydrateMeta(discovered);
    } catch {
      return null;
    }
  }

  function pruneCache(discoveredSessions) {
    const alive = new Set(discoveredSessions.map((session) => session.id));
    for (const id of Object.keys(cache.sessions)) if (!alive.has(id)) delete cache.sessions[id];
    for (const [id, meta] of sessionsById) if (!alive.has(id)) sessionsById.delete(id);
  }

  /* ------------------------------ merge ---------------------------- */

  function attachSession(task, meta, evidenceCount) {
    const entry = sessionEntryFromMeta(meta, evidenceCount);
    const existing = task.sessions.find((session) => session.id === entry.id);
    if (existing) {
      existing.title = entry.title;
      existing.seqEnd = entry.seqEnd;
      existing.evidenceCount = entry.evidenceCount;
    } else if (task.sessions.length < MAX_SESSIONS_PER_TASK) {
      task.sessions.push(entry);
    }
  }

  function resolveGeneratedTask(sessionId, index) {
    // A previously unlinked task can still own the old generated ID.
    // Find a free ID or one already associated with this source.
    let attempt = 0;
    for (;;) {
      const id = stableTaskId(attempt === 0 ? sessionId : `${sessionId}:replacement:${attempt}`, index);
      const task = state.tasks.find((item) => item.id === id);
      if (!task || task.primarySessionId === sessionId || task.sessions?.some((item) => item.id === sessionId)) {
        return { id, task };
      }
      attempt += 1;
    }
  }

  function updateSupportingSession(task, meta, context, evidence) {
    const snapshot = () => JSON.stringify([task.artifacts, task.evidence, task.sessions, task.lastActivityAt]);
    const before = snapshot();
    if (!(task.lockedFields || []).includes("artifacts")) task.artifacts = mergeArtifacts(task.artifacts, context.artifacts);
    task.evidence = mergeTaskEvidence(evidence, task.evidence);
    attachSession(task, meta, evidence?.length || 0);
    refreshSessionEvidenceCounts(task);
    task.lastActivityAt = Math.max(task.lastActivityAt || 0, meta.lastActivityAt || 0);
    if (snapshot() === before) return false;
    touchTask(task);
    return true;
  }

  function applyAnalysisList(analyses, meta, context, options) {
    const updated = [];
    let created = 0;
    const bound = findTaskBySession(meta.id);
    const explicit = isSupportingSession(bound, meta.id) ||
      bound?.origin === "manual" || bound?.sessions?.some((session) => session.id === meta.id && session.linkedByUser);
    (explicit ? analyses.slice(0, 1) : analyses).forEach((analysis, index) => {
      const withChildren = index === 0 ? foldChildEvidence(analysis, meta, options.childSummaries) : analysis;
      const { id, task: target } = index === 0 && bound ? { id: bound.id, task: bound } : resolveGeneratedTask(meta.id, index);
      if (target) {
        const before = target.updatedAt;
        if (isSupportingSession(target, meta.id)) {
          updateSupportingSession(target, meta, context, withChildren.evidence);
        } else {
          updateTaskFromAnalysis(target, withChildren, meta, options);
        }
        if (target.updatedAt !== before) updated.push(target.id);
      } else {
        createTaskFromAnalysis(withChildren, meta, id, options);
        created += 1;
      }
    });
    return { created, updated };
  }

  /**
   * Merge LLM-picked evidence with rules-extracted evidence (dedupe by
   * session+kind+seq). The LLM picks the most salient quotes; rules fill the
   * traceability gaps so every card keeps a usable timeline.
   */
  function mergeTaskEvidence(primary, secondary = [], limit = EVIDENCE_LIMIT) {
    const merged = [];
    const seen = new Set();
    for (const source of [primary || [], secondary || []]) {
      for (const item of source) {
        if (!item || typeof item !== "object") continue;
        // Unresolved citations (seq null) must dedupe by identity/content, not by
        // a shared "null" slot, otherwise distinct quoted evidence disappears.
        const key =
          item.seq === null || item.seq === undefined
            ? `${item.sessionId || ""}:${item.kind || ""}:t:${item.id || item.quote || item.text || ""}`
            : `${item.sessionId || ""}:${item.kind || ""}:s:${item.seq}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
    merged.sort((left, right) => (left.time || 0) - (right.time || 0) || (left.seq || 0) - (right.seq || 0));
    if (merged.length <= limit) return merged;
    // Keep the opening context (first 6) plus the most recent evidence.
    return [...merged.slice(0, 6), ...merged.slice(-(limit - 6))];
  }

  /** Keep sessions[].evidenceCount truthful after evidence merges/refreshes. */
  function refreshSessionEvidenceCounts(task) {
    if (!task || !Array.isArray(task.evidence) || !Array.isArray(task.sessions)) return;
    const counts = new Map();
    for (const item of task.evidence) {
      if (!item || !item.sessionId) continue;
      counts.set(item.sessionId, (counts.get(item.sessionId) || 0) + 1);
    }
    for (const session of task.sessions) session.evidenceCount = counts.get(session.id) || 0;
  }

  /**
   * `task.ai` provenance. LLM verdicts record the requested provider+model;
   * rules verdicts keep an empty model and a null provider (the deprecated
   * `settings.model` is never attributed to a rules result).
   */
  function analysisAiInfo(analysis, { engine, model, provider } = {}) {
    const isLlm = engine === "llm";
    return {
      analyzedAt: new Date().toISOString(),
      model: isLlm ? String(model || "") : "",
      provider: isLlm && typeof provider === "string" && provider ? provider : null,
      confidence: Number.isFinite(analysis.confidence) ? analysis.confidence : null,
      reason: analysis.reason || "",
      engine,
    };
  }

  function trustedAnalysis(analysis, options) {
    const rules = options.rules?.tasks?.[0];
    if (!rules || options.engine !== "llm") return analysis;
    if (analysis.status !== "done" || rules.completionBasis) {
      return { ...analysis, attention: analysis.status === "done" ? null : rules.attention, completionBasis: rules.completionBasis };
    }
    if (rules.staleCompleted) {
      return {
        ...analysis,
        status: "done",
        progress: 100,
        attention: null,
        completionBasis: "history_completed",
      };
    }
    if (Number(rules.daysIdle) > STALE_SESSION_DAYS) {
      return {
        ...analysis,
        status: rules.status === "blocked" ? "blocked" : "backlog",
        progress: rules.progress,
        attention: rules.attention ?? null,
        completionBasis: null,
      };
    }
    return {
      ...analysis,
      status: rules.status === "blocked" ? "blocked" : "in_progress",
      progress: rules.progress,
      attention: rules.attention || "review",
      completionBasis: null,
      reason: t("{0}；等待完成依据", [analysis.reason || t("AI 建议完成")]),
    };
  }

  function createTaskFromAnalysis(analysis, meta, taskId, options) {
    analysis = trustedAnalysis(analysis, options);
    const nowIso = new Date().toISOString();
    const context = options.context || {};
    const subtasks = mergeSubtasks(analysis.subtasks || [], context.subtasks || []);
    const progress = progressFromSubtasks(subtasks) ?? (Number.isFinite(analysis.progress) ? analysis.progress : null);
    const goal = goalObjectFor(analysis, context, analysis.status);
    const task = {
      id: taskId,
      title: clipText(analysis.title, TITLE_TEXT_LIMIT),
      goal,
      status: STATUSES.includes(analysis.status) ? analysis.status : "backlog",
      progress,
      attention: analysis.attention || null,
      completionBasis: analysis.completionBasis || null,
      priority: PRIORITIES.includes(analysis.priority) ? analysis.priority : "P2",
      tags: Array.isArray(analysis.tags) ? analysis.tags.slice(0, TAG_LIMIT) : [],
      origin: "auto",
      projectId: defaultProjectForWorkspace(meta.workspaceId)?.id || null,
      workspaceId: meta.workspaceId || null,
      workspaceTitle: meta.workspaceTitle || null,
      workspacePath: meta.workspacePath || null,
      sessions: [sessionEntryFromMeta(meta, (analysis.evidence || []).length)],
      primarySessionId: meta.id,
      keyFacts: mergeKeyFacts(analysis.keyFacts || [], []),
      subtasks,
      artifacts: mergeArtifacts(context.artifacts || [], []),
      sessionContext: context.sessionContext ? { ...context.sessionContext } : null,
      issues: analysis.issues || [],
      nextSteps: analysis.nextSteps || [],
      milestones: analysis.milestones || [],
      evidence: mergeTaskEvidence(analysis.evidence),
      ai: analysisAiInfo(analysis, options),
      lockedFields: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: meta.lastActivityAt || Date.now(),
      archived: false,
      history: [],
    };
    closeSubtasksForDoneTask(task);
    syncProgressFromSubtasks(task);
    if (task.status === "done" && trustedUnfinishedSubtasks(task).length === 0) task.progress = 100;
    syncGoalStatus(task);
    refreshSessionEvidenceCounts(task);
    pushHistory(task, {
      kind: "create",
      by: "ai",
      note: t("{0} 引擎从会话「{1}」自动建卡", [options.engine, clipText(meta.title || meta.id, 40)]),
    });
    truncateTask(task);
    state.tasks.push(task);
    return task;
  }

  function updateTaskFromAnalysis(task, analysis, meta, options) {
    const before = options.engine === "rules" && !options.explicit ? JSON.stringify(task) : null;
    analysis = trustedAnalysis(analysis, options);
    if (task.acceptanceCriteria && task.status !== "done" && analysis.status === "done") {
      analysis = { ...analysis, status: "in_progress", attention: "acceptance", completionBasis: null };
    }
    const locked = new Set(Array.isArray(task.lockedFields) ? task.lockedFields : []);
    const context = options.context || {};
    if (task.origin === "manual" && !options.explicit) {
      for (const field of ["title", "goal", "priority", "tags", "status", "progress"]) locked.add(field);
    }
    let otherChanged = false;
    const setField = (field, value) => {
      if (locked.has(field)) return false;
      if (value === undefined || value === null) return false;
      const current = task[field];
      const same = Array.isArray(value) && Array.isArray(current) ? JSON.stringify(value) === JSON.stringify(current) : current === value;
      if (same) return false;
      task[field] = value;
      return true;
    };

    if (canAnalysisUpdateTitle(task, meta, options) && setField("title", clipText(analysis.title, TITLE_TEXT_LIMIT))) otherChanged = true;
    if (syncTaskTitleFromSession(task, meta)) otherChanged = true;
    if (setField("priority", PRIORITIES.includes(analysis.priority) ? analysis.priority : undefined)) otherChanged = true;
    if (setField("tags", Array.isArray(analysis.tags) ? analysis.tags.slice(0, TAG_LIMIT) : undefined)) otherChanged = true;
    const manualIssues = (task.issues || []).filter((issue) => issue.source === "manual");
    const openIssues = (analysis.issues || []).filter((issue) => !(task.resolvedIssues || []).includes(issueKey(issue)));
    if (setField("issues", dedupeByText([...manualIssues, ...openIssues], ISSUE_LIMIT))) otherChanged = true;
    if (setField("nextSteps", analysis.nextSteps)) otherChanged = true;
    if (!locked.has("milestones") && Array.isArray(analysis.milestones) && analysis.milestones.length > 0) {
      task.milestones = analysis.milestones;
    }
    if (!locked.has("keyFacts") && Array.isArray(analysis.keyFacts) && analysis.keyFacts.length > 0) {
      const nextFacts = mergeKeyFacts(analysis.keyFacts, (task.keyFacts || []).slice(0, 2));
      if (JSON.stringify(nextFacts) !== JSON.stringify(task.keyFacts || [])) {
        task.keyFacts = nextFacts;
        otherChanged = true;
      }
    }

    if (!locked.has("goal")) {
      const nextGoal = context.sessionGoal?.text
        ? goalObjectFor(analysis, context, analysis.status)
        : { ...(task.goal || { text: "", status: "none", source: "task" }) };
      if (!context.sessionGoal?.text && analysis.goalText) {
        nextGoal.text = clipText(analysis.goalText, GOAL_TEXT_LIMIT);
        nextGoal.source = "task";
      }
      nextGoal.status = nextGoal.text ? (analysis.status === "done" ? "done" : nextGoal.status === "done" ? "done" : "active") : "none";
      if (JSON.stringify(nextGoal) !== JSON.stringify(task.goal)) {
        task.goal = nextGoal;
        otherChanged = true;
      }
    }

    // Subtasks: AI/rule subtasks + deterministic todo import + the user's items.
    // User-managed items always win; previously imported todo items are kept so a
    // re-analysis that returns no subtasks cannot silently wipe them.
    if (!locked.has("subtasks")) {
      const manual = (task.subtasks || []).filter((subtask) => subtask.source === "manual");
      const deterministic = (task.subtasks || []).filter((subtask) => subtask.source === "todo");
      const mergedSubtasks = mergeSubtasks(analysis.subtasks || [], context.subtasks || [], deterministic, manual);
      if (JSON.stringify(mergedSubtasks) !== JSON.stringify(task.subtasks || [])) {
        task.subtasks = mergedSubtasks;
        otherChanged = true;
      }
    }
    // Artifacts: deterministic union (deliverables + write/edit paths).
    const mergedArtifacts = mergeArtifacts(context.artifacts || [], task.artifacts || []);
    if (JSON.stringify(mergedArtifacts) !== JSON.stringify(task.artifacts || [])) {
      task.artifacts = mergedArtifacts;
      otherChanged = true;
    }
    if (context.sessionContext && (!task.sessionContext || task.primarySessionId === meta.id)) {
      task.sessionContext = { ...task.sessionContext, ...context.sessionContext };
    }

    const subtaskProgress = progressFromSubtasks(task.subtasks);
    if (!locked.has("progress") && subtaskProgress !== null) {
      const previous = task.progress;
      if (previous !== subtaskProgress) {
        task.progress = subtaskProgress;
        if (previous === null || previous === undefined || Math.abs(subtaskProgress - previous) >= 5) {
          pushHistory(task, { kind: "progress", from: previous, to: subtaskProgress, by: "ai", note: t("按子任务完成率更新") });
        }
      }
    } else {
      const nextProgress = Number.isFinite(analysis.progress) ? analysis.progress : null;
      if (!locked.has("progress")) {
        const previous = task.progress;
        if (previous !== nextProgress) {
          const delta = previous === null || previous === undefined ? 100 : Math.abs(nextProgress - previous);
          task.progress = nextProgress;
          if (delta >= 5) {
            pushHistory(task, { kind: "progress", from: previous, to: nextProgress, by: "ai", note: t("{0} 研判", [options.engine]) });
          }
        }
      }
    }
    if (!locked.has("status") && STATUSES.includes(analysis.status) && analysis.status !== task.status) {
      const from = task.status;
      task.status = analysis.status;
      pushHistory(task, { kind: "status", from, to: analysis.status, by: "ai", note: t("{0} 研判", [options.engine]) });
    }
    // Trust rule: an AI/rule "done" may never silently finish user-owned work.
    // Unfinished manual subtasks (or a locked subtask list) keep the card
    // in_progress; the proposal is preserved in history instead.
    if (keepInProgressForUnfinishedUserWork(task, options.engine)) otherChanged = true;
    if (closeSubtasksForDoneTask(task)) otherChanged = true;
    syncProgressFromSubtasks(task);
    if (task.status === "done" && !locked.has("progress") && trustedUnfinishedSubtasks(task).length === 0) {
      task.progress = 100;
    }
    if (syncGoalStatus(task)) otherChanged = true;
    if (otherChanged) {
      pushHistory(task, {
        kind: "ai",
        by: "ai",
        note: t("{0} 更新了{1}研判字段", [options.engine, options.engine === "llm" ? " AI" : ""]),
      });
    }

    // Evidence is derived state and always refreshed (it is what makes cards traceable).
    if (Array.isArray(analysis.evidence) && analysis.evidence.length > 0) {
      const supportingIds = new Set(task.sessions.filter((session) => session.id !== meta.id).map((session) => session.id));
      const supportingEvidence = (task.evidence || []).filter((item) => supportingIds.has(item.sessionId));
      task.evidence = mergeTaskEvidence(analysis.evidence, [...(options.rules?.tasks?.[0]?.evidence || []), ...supportingEvidence]);
    }
    attachSession(task, meta, (analysis.evidence || []).length);
    if (!task.primarySessionId) task.primarySessionId = meta.id;
    if (!task.workspaceId && meta.workspaceId) {
      task.workspaceId = meta.workspaceId;
      task.workspaceTitle = meta.workspaceTitle;
      task.workspacePath = meta.workspacePath;
    }
    refreshSessionEvidenceCounts(task);
    const ai = analysisAiInfo(analysis, options);
    task.ai = before === null ? ai : { ...ai, analyzedAt: task.ai?.analyzedAt ?? null };
    const waitingOnUserWork = analysis.attention === "acceptance" && trustedUnfinishedSubtasks(task).length > 0;
    task.attention = task.status === "done" || waitingOnUserWork ? null : analysis.attention || null;
    task.completionBasis = task.status === "done" ? (locked.has("status") ? task.completionBasis || null : analysis.completionBasis || null) : null;
    task.lastActivityAt = Math.max(task.lastActivityAt || 0, meta.lastActivityAt || 0);
    truncateTask(task);
    if (before !== null && JSON.stringify(task) === before) return task;
    task.ai.analyzedAt = ai.analyzedAt;
    touchTask(task);
    return task;
  }

  /* ------------------------------ commands ------------------------- */

  function requireTask(payload) {
    const id = typeof payload.id === "string" ? payload.id : "";
    const task = state.tasks.find((candidate) => candidate.id === id);
    if (!task) throw notFound("task-not-found");
    return task;
  }

  function checkRevision(task, expectedUpdatedAt, label = t("任务")) {
    if (typeof expectedUpdatedAt === "string" && expectedUpdatedAt !== task.updatedAt) {
      throw Object.assign(new Error(t("{0}已更新，请核对最新内容后再操作", [label])), { code: "revision-conflict" });
    }
  }

  function normalizedStatus(value, fallback) {
    return STATUSES.includes(value) ? value : fallback;
  }

  /**
   * Snapshot of the user-editable fields. An auto card only loses its `auto`
   * identity (and with it duplicate-merge eligibility) when this snapshot really
   * changes — an empty patch, repeated values or a no-op reorder must not count.
   */
  function editableSnapshot(task) {
    return JSON.stringify([
      task.title,
      task.goal,
      task.acceptanceCriteria,
      task.projectId,
      task.notes,
      task.dueDate,
      task.status,
      task.progress,
      task.priority,
      task.tags,
      task.nextSteps,
      task.issues,
      task.milestones,
      task.lockedFields,
    ]);
  }

  function normalizedPriority(value, fallback) {
    return PRIORITIES.includes(value) ? value : fallback;
  }

  function workspaceFromPayload(payload) {
    if (typeof payload.workspaceId !== "string" || !payload.workspaceId) return null;
    const workspace = boardWorkspaces().find((item) => item.id === payload.workspaceId);
    return workspace || null;
  }

  function defaultProjectForWorkspace(workspaceId) {
    return workspaceId ? state.projects.find((project) => !project.archived && project.workspaceId === workspaceId) : null;
  }

  function projectAssignment(value, current = null) {
    if (value === null || value === "") return null;
    const project = state.projects.find((item) => item.id === value);
    if (!project || (project.archived && project.id !== current)) throw badRequest(t("请选择可用项目"));
    return project.id;
  }

  function planningDate(value) {
    if (value === null || value === "") return null;
    const normalized = dateOnly(value);
    if (!normalized) throw badRequest(t("请选择有效的到期日"));
    return normalized;
  }

  function planningNotes(value) {
    if (typeof value !== "string") throw badRequest(t("备注必须为文本"));
    return notesText(value);
  }

  function updateProject(project, patch) {
    const next = { ...project };
    if (Object.hasOwn(patch, "name")) next.name = clipText(typeof patch.name === "string" ? patch.name.trim() : "", PROJECT_NAME_LIMIT);
    if (!next.name) throw badRequest(t("请输入项目名称"));
    if (Object.hasOwn(patch, "notes")) next.notes = planningNotes(patch.notes);
    if (Object.hasOwn(patch, "dueDate")) next.dueDate = planningDate(patch.dueDate);
    if (typeof patch.archived === "boolean") next.archived = patch.archived;
    if (Object.hasOwn(patch, "workspaceId") && patch.workspaceId !== next.workspaceId) {
      const workspace = workspaceFromPayload(patch);
      if (patch.workspaceId && !workspace) throw badRequest(t("请选择可用工作区"));
      next.workspaceId = workspace?.id || null;
    }
    const other = defaultProjectForWorkspace(next.workspaceId);
    if (!next.archived && other && other.id !== next.id) throw conflict(t("该工作区已指定其他项目，请先调整自动归入设置"));
    if (Object.keys(next).every((field) => Object.is(next[field], project[field]))) return project;
    touchTask(next);
    Object.assign(project, next);
    return project;
  }

  function metaForSessionId(sessionId) {
    if (!sessionId) return null;
    const known = sessionsById.get(sessionId);
    if (known) return known;
    const cached = cache.sessions[sessionId]?.meta;
    if (cached) return cached;
    return null;
  }

  function refreshSessionIndex() {
    try {
      const discovery = source.discover();
      if (discovery.complete) {
        parentToChildren = indexSessionChildren(discovery.childToParent || []);
        sessionsById = new Map();
      }
      for (const discovered of discovery.sessions) sessionsById.set(discovered.id, hydrateMeta(discovered));
      if (!state.workspaces.length) {
        state.workspaces = computeWorkspaces(discovery.workspaces, [...sessionsById.values()]);
      }
    } catch (error) {
      logWarn(`[super-kanban] refresh session index failed: ${String(error?.message || error)}`);
    }
  }

  const ops = {
    "project.create"(payload) {
      const project = updateProject({
        id: `p_${randomUUID()}`, name: "", notes: "", dueDate: null, workspaceId: null, archived: false,
      }, payload);
      state.projects.push(project);
      return project;
    },

    "project.update"(payload) {
      const project = state.projects.find((item) => item.id === payload.id);
      if (!project) throw notFound(t("项目不存在"));
      checkRevision(project, payload.expectedUpdatedAt, t("项目"));
      return updateProject(project, payload.patch || {});
    },

    "task.create"(payload) {
      const title = typeof payload.title === "string" ? payload.title.trim() : "";
      if (!title) throw badRequest("title-required");
      const requestedSessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
      // The session index may be empty before the first scan; look the session up
      // on demand so a manual card can still be bound to its source session.
      let sessionMeta = metaForSessionId(requestedSessionId);
      if (!sessionMeta && requestedSessionId) {
        refreshSessionIndex();
        sessionMeta = metaForSessionId(requestedSessionId);
      }
      const workspace = workspaceFromPayload(payload) || (sessionMeta ? workspaceById(sessionMeta.workspaceId) : null);
      const nowIso = new Date().toISOString();
      const task = {
        id: newManualTaskId(title),
        title: clipText(title, TITLE_TEXT_LIMIT),
        acceptanceCriteria: clipText(typeof payload.acceptanceCriteria === "string" ? payload.acceptanceCriteria.trim() : "", ACCEPTANCE_TEXT_LIMIT),
        goal: {
          // Trim like task.update does; an empty goal must end up as status none.
          text: clipText((typeof payload.goal === "string" ? payload.goal : payload.goal?.text || "").trim(), GOAL_TEXT_LIMIT),
          status: "active",
          source: "task",
        },
        status: normalizedStatus(payload.status, "backlog"),
        progress:
          payload.progress === null || payload.progress === undefined
            ? null
            : Number.isFinite(Number(payload.progress))
              ? Math.max(0, Math.min(100, Math.round(Number(payload.progress))))
              : null,
        priority: normalizedPriority(payload.priority, "P2"),
        tags: isStringArray(payload.tags) ? payload.tags.slice(0, TAG_LIMIT).map((tag) => clipText(tag, TAG_TEXT_LIMIT)) : [],
        origin: "manual",
        projectId: projectAssignment(payload.projectId ?? null),
        notes: notesText(payload.notes),
        dueDate: planningDate(payload.dueDate ?? null),
        workspaceId: workspace?.id || sessionMeta?.workspaceId || null,
        workspaceTitle: workspace?.title || sessionMeta?.workspaceTitle || null,
        workspacePath: workspace?.path || sessionMeta?.workspacePath || null,
        sessions: sessionMeta ? [sessionEntryFromMeta(sessionMeta, 0)] : [],
        primarySessionId: sessionMeta?.id || null,
        keyFacts: [],
        subtasks: [],
        artifacts: [],
        sessionContext: sessionMeta
          ? {
              sessionId: sessionMeta.id,
              title: sessionMeta.title || "",
              isLive: Boolean(sessionMeta.isLive),
              turnCount: sessionMeta.turnCount || 0,
              lastTurnEnd: mapTurnEndKind(sessionMeta.lastTurnEnd?.kind),
              lastActivityAt: sessionMeta.lastActivityAt || 0,
              todoTotal: sessionMeta.todoCounts?.total || 0,
              todoDone: sessionMeta.todoCounts?.completed || 0,
            }
          : null,
        issues: [],
        nextSteps: [],
        milestones: [],
        evidence: [],
        ai: null,
        lockedFields: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        lastActivityAt: sessionMeta?.lastActivityAt || Date.now(),
        archived: false,
        history: [],
      };
      // Same invariant as AI-created cards: goal.status follows task.status.
      if (task.status === "done") task.completionBasis = "user";
      syncGoalStatus(task);
      if (sessionMeta) {
        state.suppressedSessions = state.suppressedSessions.filter((id) => id !== sessionMeta.id);
      }
      pushHistory(task, { kind: "create", by: "user", note: t("手动创建任务") });
      state.tasks.push(task);
      return task;
    },

    "task.update"(payload) {
      const task = requireTask(payload);
      const patch = payload.patch && typeof payload.patch === "object" ? payload.patch : {};
      checkRevision(task, payload.expectedUpdatedAt);
      const beforeEdit = editableSnapshot(task);
      let otherChanged = false;
      for (const [field, normalize] of [
        ["projectId", (value) => projectAssignment(value, task.projectId)],
        ["notes", planningNotes],
        ["dueDate", planningDate],
      ]) {
        if (!Object.hasOwn(patch, field)) continue;
        const next = normalize(patch[field]);
        if (task[field] !== next) {
          task[field] = next;
          otherChanged = true;
        }
      }
      if (Object.hasOwn(patch, "acceptanceCriteria") && typeof patch.acceptanceCriteria === "string") {
        const criteria = clipText(patch.acceptanceCriteria.trim(), ACCEPTANCE_TEXT_LIMIT);
        if (criteria !== task.acceptanceCriteria) {
          task.acceptanceCriteria = criteria;
          if (!criteria && task.attention === "acceptance") task.attention = "review";
          otherChanged = true;
        }
      }
      for (const field of FIELD_NAMES) {
        // hasOwn: a patch with "__proto__"/"constructor" keys must not be read
        // through the prototype chain.
        if (!Object.hasOwn(patch, field)) continue;
        const value = patch[field];
        if (field === "status") {
          const next = normalizedStatus(value, task.status);
          if (next !== task.status) {
            const from = task.status;
            task.status = next;
            task.completionBasis = next === "done" ? "user" : null;
            task.attention = null;
            dismissReview(task);
            pushHistory(task, { kind: "status", from, to: next, by: "user", note: t("用户编辑") });
          }
          continue;
        }
        if (field === "priority") {
          const next = normalizedPriority(value, task.priority);
          if (next !== task.priority) {
            task.priority = next;
            otherChanged = true;
          }
          continue;
        }
        if (field === "progress") {
          const next =
            value === null ? null : Number.isFinite(Number(value)) ? Math.max(0, Math.min(100, Math.round(Number(value)))) : task.progress;
          if (next !== task.progress) {
            pushHistory(task, { kind: "progress", from: task.progress, to: next, by: "user", note: t("用户编辑") });
            task.progress = next;
          }
          continue;
        }
        if (field === "title") {
          if (typeof value === "string") {
            const next = clipText(value.trim(), TITLE_TEXT_LIMIT);
            if (next && next !== task.title) {
              task.title = next;
              otherChanged = true;
            }
          }
          continue;
        }
        if (field === "goal") {
          const goalText = typeof value === "string" ? value : value?.text;
          if (typeof goalText === "string") {
            const next = { ...(task.goal || {}), text: clipText(goalText.trim(), GOAL_TEXT_LIMIT), source: "task" };
            next.status = next.text ? (value?.status === "done" || task.status === "done" ? "done" : "active") : "none";
            if (JSON.stringify(next) !== JSON.stringify(task.goal)) {
              task.goal = next;
              otherChanged = true;
            }
          }
          continue;
        }
        if (field === "tags") {
          if (isStringArray(value)) {
            task.tags = value.slice(0, TAG_LIMIT).map((tag) => clipText(tag, TAG_TEXT_LIMIT));
            otherChanged = true;
          }
          continue;
        }
        if (field === "nextSteps") {
          if (Array.isArray(value)) {
            // Accept plain strings (normal UI payload) and {text} records; other
            // shapes are dropped instead of being persisted unvalidated.
            task.nextSteps = value
              .slice(0, NEXTSTEP_LIMIT)
              .map((step) => clipText(typeof step === "string" ? step : step?.text, NEXTSTEP_TEXT_LIMIT))
              .filter(Boolean);
            otherChanged = true;
          }
          continue;
        }
        if (field === "issues" || field === "milestones") {
          if (Array.isArray(value)) {
            // truncateTask() below sanitizes items; cap the array shape here so
            // overlong payloads never reach the task object unbounded.
            task[field] = value.slice(0, field === "issues" ? ISSUE_LIMIT : MILESTONE_LIMIT);
            otherChanged = true;
          }
          continue;
        }
      }
      if (isStringArray(payload.lockFields) && payload.lockFields.length > 0) {
        const locks = new Set([...(task.lockedFields || []), ...payload.lockFields.filter((field) => LOCKABLE_FIELDS.includes(field))]);
        task.lockedFields = [...locks];
        otherChanged = true;
      }
      syncGoalStatus(task);
      truncateTask(task);
      if (editableSnapshot(task) === beforeEdit) return task;
      if (otherChanged) pushHistory(task, { kind: "edit", by: "user", note: t("用户编辑任务") });
      // Only a real user change detaches an auto card from duplicate merging; a
      // no-op or invalid patch must not wash away its auto identity.
      if (task.origin === "auto") task.origin = "auto+edited";
      touchTask(task);
      return task;
    },

    "task.accept"(payload) {
      const task = requireTask(payload);
      checkRevision(task, payload.expectedUpdatedAt);
      if (task.archived) throw conflict(t("请先恢复归档任务再确认验收"));
      if (task.status === "done" && task.completionBasis === "user") {
        // A later turn on an accepted task pins a fresh review; accepting it
        // clears the notice without changing the already-locked completion.
        if (task.review) {
          dismissReview(task);
          touchTask(task);
        }
        return task;
      }
      const from = task.status;
      task.status = "done";
      task.attention = null;
      dismissReview(task);
      task.completionBasis = "user";
      task.lockedFields = [...new Set([...(task.lockedFields || []), "status"])];
      if (task.origin === "auto") task.origin = "auto+edited";
      if (!(task.lockedFields || []).includes("progress")) task.progress = progressFromSubtasks(task.subtasks) ?? 100;
      syncGoalStatus(task);
      pushHistory(task, { kind: "status", from, to: "done", by: "user", note: t("确认验收") });
      touchTask(task);
      return task;
    },

    "task.move"(payload) {
      const task = requireTask(payload);
      const nextStatus = normalizedStatus(payload.status, task.status);
      const index = Number.isFinite(Number(payload.index)) ? Number(payload.index) : null;
      const position = state.tasks.indexOf(task);
      if (position >= 0) state.tasks.splice(position, 1);
      if (nextStatus !== task.status) {
        pushHistory(task, { kind: "status", from: task.status, to: nextStatus, by: "user", note: t("拖拽换列") });
        task.status = nextStatus;
        task.completionBasis = nextStatus === "done" ? "user" : null;
        task.attention = null;
        dismissReview(task);
        task.lockedFields = [...new Set([...(task.lockedFields || []), "status"])];
        syncGoalStatus(task);
        // Same rule as task.update: only a real column change marks the card as
        // user-edited (reordering inside a column does not).
        if (task.origin === "auto") task.origin = "auto+edited";
      }
      const group = state.tasks
        .map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
        .filter((entry) => entry.candidate.status === nextStatus);
      let insertAt;
      if (index !== null && index >= 0 && index < group.length) insertAt = group[index].candidateIndex;
      else insertAt = group.length > 0 ? group[group.length - 1].candidateIndex + 1 : state.tasks.length;
      state.tasks.splice(insertAt, 0, task);
      touchTask(task);
      return task;
    },

    "task.archive"(payload) {
      const task = requireTask(payload);
      const archived = payload.archived !== false;
      if (task.archived !== archived) {
        pushHistory(task, {
          kind: "archive",
          from: task.archived,
          to: archived,
          by: "user",
          note: archived ? t("用户归档") : t("用户恢复"),
        });
        task.archived = archived;
        // Explicitly unarchiving a maintenance-sourced card records the owner's
        // decision so the next scan does not automatically archive it again.
        if (!archived && (
          (task.sessions || []).some((entry) => isMachineDelegatedSession(cache.sessions[entry.id]?.meta)) ||
          (task.history || []).some((entry) => entry?.kind === "archive" && entry.by === "ai" && entry.to === true)
        )) {
          task.maintenanceRetained = true;
        }
        touchTask(task);
      }
      return task;
    },

    "task.delete"(payload) {
      const task = requireTask(payload);
      const sessionIds = (task.sessions || []).map((session) => session.id);
      state.tasks = state.tasks.filter((candidate) => candidate.id !== task.id);
      const suppressed = task.origin === "manual" ? [] : sessionIds.filter((id) => !state.suppressedSessions.includes(id) && !findTaskBySession(id));
      state.recovery.push({ task, kind: "delete", at: new Date().toISOString(), suppressed });
      state.deletedLog.push({
        id: task.id,
        title: task.title,
        origin: task.origin,
        deletedAt: new Date().toISOString(),
        sessionIds,
      });
      if (suppressed.length) {
        state.suppressedSessions = [...new Set([...state.suppressedSessions, ...suppressed])].slice(-500);
      }
      return { id: task.id, deleted: true };
    },

    "task.restore"(payload) {
      const entry = state.recovery.findLast((item) => item.task.id === payload.id);
      if (!entry) throw notFound(t("恢复记录不存在"));
      if (state.tasks.some((task) => task.id === payload.id)) throw conflict(t("任务已存在"));
      if (entry.kind === "merge") {
        const index = state.tasks.findIndex((task) => task.id === entry.beforeTarget?.id);
        if (index < 0 || !entry.targetUpdatedAt || state.tasks[index].updatedAt !== entry.targetUpdatedAt) {
          throw conflict(t("合并后的任务已变化，无法安全撤销"));
        }
        touchRecoveredTask(entry.beforeTarget, state.recovery, Date.parse(state.tasks[index].updatedAt) || 0);
        state.tasks[index] = entry.beforeTarget;
      }
      if (entry.automatic === "maintenance-session" ||
          (entry.task.sessions || []).some((session) => isMachineDelegatedSession(cache.sessions[session.id]?.meta))) {
        entry.task.maintenanceRetained = true;
      }
      touchRecoveredTask(entry.task, state.recovery, Date.parse(state.savedAt) || 0);
      state.tasks.push(entry.task);
      state.recovery = state.recovery.filter((item) => item !== entry);
      const suppressed = new Set(Array.isArray(entry.suppressed) ? entry.suppressed : []);
      state.suppressedSessions = state.suppressedSessions.filter((id) => !suppressed.has(id));
      return entry.task;
    },

    "task.merge"(payload) {
      const target = requireTask(payload);
      const source = requireTask({ id: payload.sourceId });
      checkRevision(target, payload.expectedUpdatedAt);
      checkRevision(source, payload.expectedSourceUpdatedAt);
      if (target === source) throw badRequest(t("请选择两张不同的任务"));
      if (source.relations?.length || state.tasks.some((task) => task.relations?.some((link) => link.taskId === source.id))) {
        throw badRequest(t("来源任务仍有关联，请先调整其关系"));
      }
      return mergeTaskInto(target, source);
    },

    "task.relate"(payload) {
      const task = requireTask(payload);
      task.relations = editRelation(state.tasks, task, payload);
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: payload.remove ? t("移除任务关系") : t("更新任务关系") });
      return task;
    },

    "task.pin"(payload) {
      const task = requireTask(payload);
      task.pinned = payload.pinned === true;
      touchTask(task);
      return task;
    },

    "task.batch"(payload) {
      if (!isStringArray(payload.ids) || payload.ids.length === 0 || payload.ids.length > 200) throw badRequest(t("请选择 1–200 项任务"));
      const targets = [...new Set(payload.ids)].map((id) => requireTask({ id }));
      const hasProject = Object.hasOwn(payload, "projectId");
      const projectId = hasProject ? projectAssignment(payload.projectId) : null;
      const hasStatus = Object.hasOwn(payload, "status");
      const accept = payload.accept === true;
      if (hasStatus && !STATUSES.includes(payload.status)) throw badRequest(t("无效任务状态"));
      if (accept && hasStatus) throw badRequest(t("批量确认完成不能与批量状态同时使用"));
      if (typeof payload.archived !== "boolean" && !PRIORITIES.includes(payload.priority) && !hasProject && !hasStatus && !accept) throw badRequest(t("请选择批量操作"));
      if (accept && payload.archived !== false && targets.some((task) => task.archived)) {
        throw conflict(t("请先恢复归档任务再确认验收"));
      }
      for (const task of targets) {
        if (payload.archived === false) ops["task.archive"]({ id: task.id, archived: false });
        if (accept) ops["task.accept"]({ id: task.id });
        else if (hasStatus) ops["task.update"]({ id: task.id, patch: { status: payload.status }, lockFields: ["status"] });
        if (payload.archived === true) ops["task.archive"]({ id: task.id, archived: true });
        if (PRIORITIES.includes(payload.priority)) ops["task.update"]({ id: task.id, patch: { priority: payload.priority }, lockFields: ["priority"] });
        if (hasProject && task.projectId !== projectId) ops["task.update"]({ id: task.id, patch: { projectId } });
      }
      return { count: targets.length };
    },

    "task.issue"(payload) {
      const task = requireTask(payload);
      const text = clipText(typeof payload.text === "string" ? payload.text.trim() : "", ISSUE_TEXT_LIMIT);
      const key = issueKey({ text });
      if (!key) throw badRequest(t("请输入问题内容"));
      if (payload.resolve === true) {
        if (!task.issues.some((issue) => issueKey(issue) === key)) throw notFound(t("问题已变化"));
        task.resolvedIssues = [...new Set([...(task.resolvedIssues || []), key])].slice(-50);
        task.issues = task.issues.filter((issue) => issueKey(issue) !== key);
      } else {
        if (task.issues.some((issue) => issueKey(issue) === key)) throw badRequest(t("问题已存在"));
        if (task.issues.length >= ISSUE_LIMIT) throw badRequest(t("待处理问题已达上限"));
        task.resolvedIssues = (task.resolvedIssues || []).filter((item) => item !== key);
        task.issues.push({ text, severity: "medium", source: "manual", sessionId: null, seq: null });
      }
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: payload.resolve ? t("解决问题：{0}", [text]) : t("新增问题：{0}", [text]) });
      return task;
    },

    "task.linkSession"(payload) {
      const task = requireTask(payload);
      const id = typeof payload.sessionId === "string" ? payload.sessionId : "";
      if (!id || id.length > 200 || /[/\\\0]/.test(id)) throw badRequest(t("无效会话"));
      const current = task.sessions.find((item) => item.id === id);
      if (payload.remove === true) {
        task.sessions = task.sessions.filter((item) => item.id !== id);
      } else {
        refreshSessionIndex();
        const meta = sessionsById.get(id);
        if (!meta) throw notFound(t("会话不可用，请先打开或刷新 DSH 会话"));
        const other = findTaskBySession(id);
        if (other && other !== task) throw conflict(t("会话已关联其他任务，可先合并任务"));
        if (!current && task.sessions.length >= MAX_SESSIONS_PER_TASK) throw badRequest(t("关联会话已达上限"));
        if (!current) {
          task.sessions.push({ ...sessionEntryFromMeta(meta), linkedByUser: true, continuedAt: payload.continuation ? new Date().toISOString() : null });
        } else if (payload.continuation) {
          current.linkedByUser = true;
          current.continuedAt ||= new Date().toISOString();
        }
        state.suppressedSessions = state.suppressedSessions.filter((sid) => sid !== id);
      }
      if (payload.remove !== true && (payload.primary || payload.continuation)) task.primarySessionId = id;
      if (!task.sessions.some((item) => item.id === task.primarySessionId)) task.primarySessionId = task.sessions[0]?.id || null;
      task.sessionContext = sessionContextFromMeta(metaForSessionId(task.primarySessionId));
      if (!task.workspaceId && task.primarySessionId) {
        const meta = metaForSessionId(task.primarySessionId);
        task.workspaceId = meta?.workspaceId || null;
        task.workspaceTitle = meta?.workspaceTitle || null;
        task.workspacePath = meta?.workspacePath || null;
      }
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: payload.remove ? t("解除会话关联") : payload.continuation ? t("关联续做会话") : t("关联来源会话") });
      return task;
    },

    "storage.retry"() {
      return { saved: true };
    },

    "backup.preview"(payload) {
      const restored = decodeBackup(payload);
      return {
        current: state.tasks.length, incoming: restored.tasks.length,
        currentProjects: state.projects.length, incomingProjects: restored.projects.length,
        expectedSavedAt: state.savedAt, backupHash: backupHash(payload),
      };
    },

    "backup.restore"(payload) {
      if (scanPromise || aiBusy) throw conflict(t("请等待扫描或研判结束后再恢复"));
      if (typeof payload.expectedSavedAt !== "string" || payload.expectedSavedAt !== state.savedAt) {
        throw Object.assign(new Error(t("看板已变化，请重新预览备份")), { code: "revision-conflict" });
      }
      const restored = decodeBackup(payload);
      if (payload.backupHash !== backupHash(payload)) throw conflict(t("备份内容已变化，请重新预览"));
      try {
        store.saveRestorePoint(state);
      } catch {
        throw Object.assign(new Error(t("无法保存当前看板的恢复点")), { code: "storage-unavailable" });
      }
      const currentTasks = new Map(state.tasks.map((task) => [task.id, task.updatedAt]));
      const currentProjects = new Map(state.projects.map((project) => [project.id, project.updatedAt]));
      const floor = Date.parse(state.savedAt) || 0;
      for (const task of restored.tasks) {
        touchRecoveredTask(task, restored.recovery, Math.max(floor, Date.parse(currentTasks.get(task.id)) || 0));
      }
      for (const project of restored.projects) {
        touchTask(project, Math.max(floor, Date.parse(currentProjects.get(project.id)) || 0));
      }
      const currentUsage = rolloverUsage(state.usage);
      for (const field of ["budgetUsed", "calls", "tokens"]) {
        restored.usage[field] = Math.max(restored.usage[field], currentUsage[field]);
      }
      restored.savedAt = state.savedAt;
      state = restored;
      return { count: state.tasks.length };
    },

    "task.relink"(payload) {
      const task = requireTask(payload);
      if (!isStringArray(payload.sessionIds)) throw badRequest("sessionIds-required");
      // Ids are opaque lookup keys persisted into state.json: reject path-ish or
      // absurdly long values instead of storing attacker-shaped strings.
      const sessionIds = payload.sessionIds
        .map((id) => (id.length <= 200 && !id.includes("\0") && !id.includes("/") && !id.includes("\\") ? id : null))
        .filter(Boolean);
      if (sessionIds.length === 0) throw badRequest("sessionIds-invalid");
      refreshSessionIndex();
      const sessions = [];
      for (const sessionId of sessionIds.slice(0, MAX_SESSIONS_PER_TASK)) {
        const meta = metaForSessionId(sessionId);
        sessions.push({ ...(meta ? sessionEntryFromMeta(meta, 0) : { id: sessionId, title: sessionId, seqEnd: 0, evidenceCount: 0 }), linkedByUser: true });
      }
      task.sessions = sessions;
      task.primarySessionId = sessions[0]?.id || null;
      task.sessionContext = sessionContextFromMeta(metaForSessionId(task.primarySessionId));
      const firstMeta = sessions[0] ? metaForSessionId(sessions[0].id) : null;
      if (firstMeta) {
        task.workspaceId = firstMeta.workspaceId || task.workspaceId;
        task.workspaceTitle = firstMeta.workspaceTitle || task.workspaceTitle;
        task.workspacePath = firstMeta.workspacePath || task.workspacePath;
      }
      state.suppressedSessions = state.suppressedSessions.filter((id) => !sessionIds.includes(id));
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: t("重新关联 {0} 个来源会话", [sessions.length]) });
      if (task.origin === "auto") task.origin = "auto+edited";
      return task;
    },

    "task.unlock"(payload) {
      const task = requireTask(payload);
      const fields = isStringArray(payload.fields) && payload.fields.length > 0 ? payload.fields : null;
      task.lockedFields = fields ? task.lockedFields.filter((field) => !fields.includes(field)) : [];
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: fields ? t("解锁字段：{0}", [fields.join("、")]) : t("解锁全部字段") });
      return task;
    },

    async "task.analyze"(payload) {
      const task = requireTask(payload);
      refreshSessionIndex();
      // Re-judge exactly one source session: the primary one (older/relinked cards
      // may only carry sessions[]). Re-judging every linked session used to
      // overwrite the same card once per session and spend one budget unit each.
      const targetSessionId = task.primarySessionId || task.sessions?.[0]?.id || "";
      if (!targetSessionId) throw badRequest("task-has-no-session");
      const meta = metaForSessionId(targetSessionId);
      if (!meta || !meta.file) throw badRequest("task-has-no-session");
      // Serialize with scans and other explicit AI commands (shared analyzer).
      const signal = acquireAiTask();
      try {
        // Same route resolver as the scan: an explicit selection or the live DSH
        // default; an unavailable route falls back to the rules engine.
        const route = resolveAiRoute();
        const dailyRemaining = dailyAiRemaining();
        const budgetExhausted = state.settings.aiEnabled && dailyRemaining <= 0;
        const aiEnabled = state.settings.aiEnabled && route.ok && dailyRemaining > 0;
        // One click = at most one budget unit.
        analyzer.resetBudget(aiEnabled ? 1 : 0);
        let aiCalls = 0;
        let tokens = 0;
        let engine = "rules";
        let model = "";
        let provider = null;
        let budgetHit = false;
        let parsed;
        try {
          parsed = source.loadParsed(meta);
        } catch (error) {
          // Re-judging a broken log is a client-visible failure, not a silent
          // rules fallback (the session must be re-read before it can be judged).
          throw badRequest(`session-parse-failed: ${String(error?.message || error)}`);
        }
        parsed.evidence = source.collectEvidence(parsed);
        const rules = analyzeSessionRules(parsed, {
          workspaceTitle: meta.workspaceTitle,
          workspacePath: meta.workspacePath,
          maxTasks: state.settings.maxTasksPerSession || 3,
        });
        const context = buildV2Context(parsed, meta, meta.workspaceTitle);
        let analyses = rules.tasks;
        let jobEngine = "rules";
        let jobModel = "";
        let jobProvider = null;
        if (aiEnabled) {
          const digest = source.buildDigest(parsed, {
            workspaceTitle: meta.workspaceTitle,
            existingTasks: promptCandidateTasks(meta),
            baselineSeq: 0, // manual re-judge: give the model the full recent picture
          });
          const result = await analyzer.analyze({
            provider: route.provider,
            model: route.model,
            digest,
            existingTasks: promptCandidateTasks(meta),
            signal,
          });
          persistExplicitAiUsage(result);
          if (signal.aborted) throw Object.assign(new Error(t("服务已停止")), { code: "stopped" });
          if (result.ok) {
            // A successful analysis consumes one budget unit even when the model
            // says "no card needed" (ignore) — the tokens were still spent.
            aiCalls += 1;
            tokens += result.usage?.totalTokens || 0;
            const normalized = result.tasks
              .slice(0, Math.max(1, state.settings.maxTasksPerSession || 3))
              .map((raw) => normalizeAnalysis(raw, context, { engine: "llm", model: result.model || route.model }))
              .filter(Boolean)
              .map((analysis) => ({
                ...analysis,
                evidence: mergeTaskEvidence(analysis.evidence, rules.tasks?.[0]?.evidence || []),
                keyFacts: mergeKeyFacts(analysis.keyFacts, rules.tasks?.[0]?.keyFacts || []),
              }));
            if (normalized.length > 0 && !result.ignore) {
              analyses = normalized;
              jobEngine = "llm";
              jobModel = result.model || route.model;
              jobProvider = result.provider || route.provider;
              engine = "llm";
              model = jobModel;
              provider = jobProvider;
            }
            applyAiMeta(targetSessionId, meta, { digestBytes: Buffer.byteLength(digest, "utf8") });
          } else if (result.code === "budget") {
            budgetHit = true;
            logWarn("[super-kanban] task.analyze budget exhausted; rules fallback");
          } else if (result.code !== "aborted") {
            markAiError(meta);
            logWarn("[super-kanban] task.analyze LLM degraded to rules");
          }
        }
        // Explicit analyze updates exactly this task (scan owns auto splitting).
        const primary = analyses[0];
        return commitState(() => {
          const current = requireTask(payload);
          if (current.updatedAt !== task.updatedAt) {
            throw Object.assign(new Error(t("研判期间任务已更新，请重新研判")), { code: "revision-conflict" });
          }
          if (primary) {
            updateTaskFromAnalysis(current, primary, meta, {
              engine: jobEngine,
              explicit: true,
              model: jobModel,
              provider: jobProvider,
              rules,
              context,
            });
          }
          current.origin = current.origin === "auto" ? "auto+edited" : current.origin;
          touchTask(current);
          truncateTask(current);
          let message;
          if (engine === "llm") message = t("AI 研判完成");
          else if (aiCalls > 0) message = t("AI 判断该会话无需建卡（已消耗 {0} 次）", [aiCalls]);
          else if (budgetHit || budgetExhausted) message = t("今日 AI 预算已用完，已用规则引擎重判");
          else if (state.settings.aiEnabled && !route.ok) message = t("{0}，已用规则引擎重判", [route.message]);
          else message = t("AI 不可用或未启用，已用规则引擎重判");
          return { task: current, engine, aiCalls, tokens, sessions: 1, message, model, provider };
        });
      } finally {
        // Every return/throw path must free the shared AI mutex.
        releaseAiTask();
      }
    },

    /* ----------------------- v2 linkage ops ------------------------ */

    "task.continuePrompt"(payload) {
      const task = textProjection.task(requireTask(payload));
      const target = payload.target === "newSession" ? "newSession" : "session";
      const primaryId = task.primarySessionId || task.sessionContext?.sessionId || task.sessions?.[0]?.id || null;
      const selected = typeof payload.sessionId === "string" && payload.sessionId ? payload.sessionId : primaryId;
      if (selected && selected !== primaryId && !task.sessions?.some((item) => item.id === selected)) {
        throw badRequest(t("请从当前任务的关联会话中选择"));
      }
      const meta = selected ? metaForSessionId(selected) : null;
      const sessionContext = selected === primaryId && task.sessionContext ? task.sessionContext : sessionContextFromMeta(meta);
      const instructions = {
        continue: t("根据当前目标推进未完成项，验证变更并汇报结果。"),
        unblock: t("定位首要阻塞，验证修复。需要用户决定时列出具体选择。"),
        verify: t("按验收条件检查现有产物，逐项说明通过、失败或无法验证的依据。发现问题时记录复现方式。"),
        handoff: t("整理已完成内容、剩余工作、约束及可复用产物，供下一会话接手。"),
      };
      const purpose = Object.hasOwn(instructions, payload.purpose) ? payload.purpose : "continue";
      const lines = [];
      lines.push(instructions[purpose], "");
      lines.push(t("## 任务"));
      lines.push(t("- 标题：{0}", [task.title]));
      lines.push(t("- 目标：{0}", [task.goal?.text || t("未设置（请根据标题与会话判断）")]));
      lines.push(t("- 当前状态：{0}{1}", [STATUS_LABELS[task.status] || task.status, Number.isFinite(task.progress) ? t("（进度 {0}%）", [task.progress]) : ""]));
      if (task.workspaceTitle) lines.push(t("- 工作区：{0}", [task.workspaceTitle]));
      if (task.updatedAt) lines.push(t("- 看板快照：{0}", [task.updatedAt]));
      if (task.acceptanceCriteria) lines.push("", t("## 验收条件"), task.acceptanceCriteria);
      const facts = task.keyFacts || [];
      const keyFacts = [...facts.filter((fact) => fact.kind === "decision"), ...facts.filter((fact) => fact.kind !== "decision")].slice(0, 5);
      if (keyFacts.length) {
        lines.push("", t("## 关键决策与事实"));
        for (const fact of keyFacts) {
          const source = fact.sessionId && positiveSeqOrNull(fact.seq) ? t("（会话 {0} #{1}）", [fact.sessionId, fact.seq]) : "";
          lines.push(`- ${fact.text}${source}`);
        }
      }
      const issues = (task.issues || []).slice(0, 3);
      if (issues.length) {
        lines.push("", t("## 待解决问题"));
        for (const issue of issues) lines.push(`- [${issue.severity || "medium"}] ${issue.text}`);
      }
      const nextSteps = (task.nextSteps || []).slice(0, 3);
      if (nextSteps.length) {
        lines.push("", t("## 建议下一步"));
        for (const step of nextSteps) lines.push(`- ${step}`);
      }
      const pendingSubtasks = (task.subtasks || []).filter((subtask) => !subtask.done);
      if (pendingSubtasks.length) {
        lines.push("", t("## 未完成子任务（{0} 项）", [pendingSubtasks.length]));
        for (const subtask of pendingSubtasks.slice(0, 8)) lines.push(`- ${subtask.text}`);
        if (pendingSubtasks.length > 8) lines.push(t("- 其余 {0} 项见任务详情", [pendingSubtasks.length - 8]));
      }
      const artifacts = (task.artifacts || []).filter((item) => typeof item.path === "string" && item.path.length > 0 && item.path.length <= 4096).sort((a, b) =>
        Number(Boolean(a.missing)) - Number(Boolean(b.missing)) ||
        Number(b.kind === "deliverable") - Number(a.kind === "deliverable") || (b.time || 0) - (a.time || 0),
      ).slice(0, 4);
      if (artifacts.length) {
        lines.push("", t("## 交付物与修改记录"));
        for (const artifact of artifacts) {
          const source = artifact.sessionId ? t(" · 会话 {0}{1}", [artifact.sessionId, positiveSeqOrNull(artifact.seq) ? ` #${artifact.seq}` : ""]) : "";
          lines.push(`- ${artifact.kind === "deliverable" ? t("交付物") : t("修改文件")} ${artifact.path}${artifact.missing ? t("（文件当前不可用）") : ""}${source}`);
        }
      }
      const evidence = (task.evidence || []).filter((item) => positiveSeqOrNull(item.seq)).slice(0, 3);
      if (evidence.length) {
        lines.push("", t("## 来源证据"));
        for (const item of evidence) lines.push(t("- 会话 {0} #{1} {2}", [item.sessionId || task.primarySessionId || t("未知"), item.seq, clipText(item.text, 75)]));
      }
      const dependencies = (task.relations || []).filter((link) => link.type === "depends_on")
        .map((link) => state.tasks.find((item) => item.id === link.taskId)).filter(Boolean).slice(0, 4);
      if (dependencies.length) {
        lines.push("", t("## 依赖"));
        for (const dependency of dependencies) lines.push(`- ${dependency.title} · ${STATUS_LABELS[dependency.status] || t("状态未知")}`);
      }
      if (task.sessions?.length || selected) {
        lines.push("", t("## 关联会话"));
        for (const entry of (task.sessions?.length ? task.sessions : [{ id: selected, title: sessionContext?.title }]).slice(0, 6)) {
          const role = [entry.id === primaryId ? t("主会话") : "", target === "session" && entry.id === selected ? t("当前续做目标") : ""].filter(Boolean).join(" · ");
          lines.push(`- ${entry.title || t("来源会话")}（${entry.id}${role ? ` · ${role}` : ""}）`);
        }
        if (task.sessions?.length > 6) lines.push(t("- 其余 {0} 个会话见任务详情", [task.sessions.length - 6]));
      }
      lines.push("", t("## 要求"), t("保留现有约束。完成后说明实际产出、验收结果和仍需处理的事项。"));
      return {
        prompt: lines.join("\n"),
        target,
        sessionId: selected,
        workspaceId: task.workspaceId || meta?.workspaceId || null,
        workspaceTitle: task.workspaceTitle || meta?.workspaceTitle || null,
        isLive: Boolean(sessionContext?.isLive ?? meta?.isLive),
        updatedAt: task.updatedAt,
      };
    },

    "task.importTodos"(payload) {
      const task = requireTask(payload);
      refreshSessionIndex();
      const meta = task.primarySessionId ? metaForSessionId(task.primarySessionId) : null;
      if (!meta || !meta.file) throw badRequest("task-has-no-session");
      let parsed;
      try {
        parsed = source.loadParsed(meta);
      } catch (error) {
        throw badRequest(`session-parse-failed: ${String(error?.message || error)}`);
      }
      const todoSubtasks = source.extractSubtasks(parsed, { forceAll: true });
      const merged = mergeSubtasks(todoSubtasks, task.subtasks || []);
      if (JSON.stringify(merged) === JSON.stringify(task.subtasks || [])) return task;
      task.subtasks = merged;
      syncProgressFromSubtasks(task);
      task.sessionContext = sessionContextFromMeta(meta, parsed);
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: t("从会话导入待办 {0} 项", [todoSubtasks.length]) });
      truncateTask(task);
      return task;
    },

    "task.toggleSubtask"(payload) {
      const task = requireTask(payload);
      const subtaskId = typeof payload.subtaskId === "string" ? payload.subtaskId : "";
      const subtask = (task.subtasks || []).find((item) => item.id === subtaskId);
      if (!subtask) throw notFound("subtask-not-found");
      subtask.done = typeof payload.done === "boolean" ? payload.done : !subtask.done;
      reopenIfSubtasksUnfinished(task);
      syncProgressFromSubtasks(task);
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: t("{0}子任务：{1}", [subtask.done ? t("完成") : t("取消完成"), clipText(subtask.text, 30)]) });
      truncateTask(task);
      return task;
    },

    "task.addSubtask"(payload) {
      const task = requireTask(payload);
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text) throw badRequest("text-required");
      const clipped = clipText(text, SUBTASK_TEXT_LIMIT);
      const items = task.subtasks || [];
      if (items.some((item) => item.text === clipped && item.source === "manual")) {
        throw badRequest(t("已有同名手动子任务"));
      }
      if (items.filter((item) => item.source === "manual").length >= MANUAL_SUBTASK_LIMIT) {
        throw badRequest(t("手动子任务已达 {0} 项上限", [MANUAL_SUBTASK_LIMIT]));
      }
      task.subtasks = mergeSubtasks(
        task.subtasks || [],
        [
          {
            id: shortId("s", `manual:${task.id}:${Date.now()}:${text}`),
            text: clipped,
            done: false,
            source: "manual",
            seq: null,
          },
        ],
      );
      reopenIfSubtasksUnfinished(task);
      syncProgressFromSubtasks(task);
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: t("新增子任务：{0}", [clipText(text, 30)]) });
      truncateTask(task);
      return task;
    },

    "task.removeSubtask"(payload) {
      const task = requireTask(payload);
      const subtaskId = typeof payload.subtaskId === "string" ? payload.subtaskId : "";
      const before = (task.subtasks || []).length;
      task.subtasks = (task.subtasks || []).filter((item) => item.id !== subtaskId);
      if (task.subtasks.length === before) throw notFound("subtask-not-found");
      reopenIfSubtasksUnfinished(task);
      syncProgressFromSubtasks(task);
      touchTask(task);
      pushHistory(task, { kind: "edit", by: "user", note: t("删除子任务") });
      truncateTask(task);
      return task;
    },

    async "task.polishPrompt"(payload) {
      const original = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
      if (!original) throw badRequest("prompt-required");
      if (original.length > 3000) throw badRequest("prompt-too-long");
      const signal = acquireAiTask();
      try {
        const route = resolveAiRoute();
        const dailyRemaining = dailyAiRemaining();
        if (!state.settings.aiEnabled || !route.ok || dailyRemaining <= 0) {
          return { prompt: original, polished: false };
        }
        analyzer.resetBudget(Math.min(perScanAiLimit(), dailyRemaining, 1));
        const result = await analyzer.polish({ provider: route.provider, model: route.model, prompt: original, signal });
        persistExplicitAiUsage(result);
        if (!result.ok) return { prompt: original, polished: false };
        return { prompt: result.prompt || original, polished: Boolean(result.prompt) };
      } finally {
        releaseAiTask();
      }
    },

    "session.ignore"(payload) {
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
      if (!sessionId) throw badRequest("sessionId-required");
      if (!state.ignoredSessions.includes(sessionId)) state.ignoredSessions.push(sessionId);
      state.suppressedSessions = state.suppressedSessions.filter((id) => id !== sessionId);
      const reviewTask = primaryTaskForSession(sessionId);
      if (reviewTask?.review?.sessionId === sessionId) {
        dismissReview(reviewTask);
        touchTask(reviewTask);
      }
      return { sessionId, ignored: true };
    },

    "session.unignore"(payload) {
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
      if (!sessionId) throw badRequest("sessionId-required");
      state.ignoredSessions = state.ignoredSessions.filter((id) => id !== sessionId);
      return { sessionId, ignored: false };
    },

    /* ------------------------- knowledge base ------------------------- */

    /** Folders the board may read knowledge from: every workspace it knows. */
    "knowledge.list"() {
      const entries = knowledgeEntries();
      return {
        entries: entries.map(knowledgeSummary),
        conflicts: findConflicts(entries),
        globalDir: knowledge.globalDir,
      };
    },

    /** One entry with its full body (the list only carries an excerpt). */
    "knowledge.read"(payload) {
      const id = typeof payload.id === "string" ? payload.id : "";
      return { entry: knowledge.find(id, { workspacePaths: knowledgeWorkspacePaths() }) };
    },

    /**
     * Knowledge a task may see, bodies included — this is what the task drawer
     * shows and what a session is primed with.
     */
    "knowledge.visible"(payload) {
      const task = requireTask(payload);
      const entries = visibleFor(knowledgeEntries(), { task, tasks: state.tasks });
      return { taskId: task.id, entries };
    },

    "knowledge.create"(payload) {
      const workspace = workspaceFromPayload(payload);
      const anchorTask = typeof payload.anchor === "string" && payload.anchor
        ? requireTask({ id: payload.anchor })
        : null;
      const workspacePath = workspace?.path || anchorTask?.workspacePath || "";
      const entry = knowledge.create({
        scope: payload.scope,
        cluster: payload.cluster,
        anchor: anchorTask?.id || "",
        title: payload.title,
        body: payload.body,
        tags: payload.tags,
        sourceSession: payload.sessionId,
        workspacePath,
      });
      return { entry };
    },

    "knowledge.update"(payload) {
      const id = typeof payload.id === "string" ? payload.id : "";
      const patch = payload.patch && typeof payload.patch === "object" ? payload.patch : {};
      if (Object.hasOwn(patch, "anchor") && patch.anchor) requireTask({ id: patch.anchor });
      return { entry: knowledge.update(id, patch, { workspacePaths: knowledgeWorkspacePaths() }) };
    },

    /** Archiving hides an entry from injection; the file is never deleted. */
    "knowledge.archive"(payload) {
      const id = typeof payload.id === "string" ? payload.id : "";
      return { entry: knowledge.archive(id, payload.archived !== false, { workspacePaths: knowledgeWorkspacePaths() }) };
    },

    /* ------------------------- task-brief import ------------------------- */

    /**
     * Parse a brief into a preview. Nothing is written: rows the parser is
     * unsure about come back unchecked with a reason, and the user commits
     * whatever survives their edit.
     */
    "brief.parse"(payload) {
      const pasted = typeof payload.text === "string" ? payload.text : "";
      const brief = pasted.trim()
        ? { text: pasted, format: payload.format === "table" ? "table" : "outline", source: "", path: "" }
        : readBriefFile(payload.path);
      const preview = buildPreview(brief);
      preview.unresolvedDependencies = resolveDependencies(preview.rows);
      return preview;
    },

    /**
     * Create the rows the user kept, in order, reusing task.create so an
     * imported card is indistinguishable from a hand-made one. Subtasks and
     * in-batch dependencies are applied after every card exists, and each card
     * records where it came from.
     */
    "brief.commit"(payload) {
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      if (!rows.length) throw badRequest(t("请至少勾选一行"));
      if (rows.length > BRIEF_ROW_LIMIT) throw badRequest(t("一次最多导入 {0} 行", [BRIEF_ROW_LIMIT]));
      const source = clipText(typeof payload.source === "string" ? payload.source : t("粘贴的文本"), 120);
      const byKey = new Map();
      const created = [];
      for (const row of rows) {
        const title = typeof row?.title === "string" ? row.title.trim() : "";
        if (!title) continue;
        const trace = row.line ? t("来源：{0} 第 {1} 行", [source, row.line]) : t("来源：{0}", [source]);
        const notes = [typeof row.description === "string" ? row.description.trim() : "", trace]
          .filter(Boolean).join("\n\n");
        const task = ops["task.create"]({
          title,
          status: "backlog",
          priority: row.priority || "P2",
          dueDate: row.dueDate || null,
          notes: clipText(notes, NOTES_LIMIT),
          workspaceId: payload.workspaceId,
          projectId: payload.projectId ?? null,
        });
        if (typeof row.key === "string" && row.key) byKey.set(row.key, task.id);
        for (const subtask of Array.isArray(row.subtasks) ? row.subtasks : []) {
          const text = typeof subtask?.title === "string" ? subtask.title.trim() : "";
          if (!text) continue;
          try {
            ops["task.addSubtask"]({ id: task.id, text });
          } catch {
            // A duplicate or over-limit subtask must not abort the whole import.
          }
        }
        created.push(task);
      }
      if (!created.length) throw badRequest(t("勾选的行都没有标题"));
      // Dependencies last: both ends have to exist before they can be linked.
      for (const row of rows) {
        const fromId = byKey.get(row?.key);
        if (!fromId) continue;
        for (const key of Array.isArray(row.dependsOnKeys) ? row.dependsOnKeys : []) {
          const targetId = byKey.get(key);
          if (!targetId || targetId === fromId) continue;
          try {
            ops["task.relate"]({ id: fromId, type: "depends_on", taskId: targetId });
          } catch {
            // A cycle in the brief is reported by the preview, not enforced here.
          }
        }
      }
      return { created: created.map((task) => ({ id: task.id, title: task.title })), source };
    },

    /**
     * Undo one import by deleting the cards it made. The caller passes the ids
     * `brief.commit` returned, and a card that has since been edited by hand is
     * kept rather than silently removed.
     */
    "brief.undo"(payload) {
      if (!isStringArray(payload.ids) || !payload.ids.length) throw badRequest(t("请提供要撤销的任务 id"));
      if (payload.ids.length > BRIEF_ROW_LIMIT) throw badRequest(t("一次最多撤销 {0} 行", [BRIEF_ROW_LIMIT]));
      const wanted = new Set(payload.ids);
      const removed = [];
      const kept = [];
      for (const task of state.tasks.filter((item) => wanted.has(item.id))) {
        // "Touched" means real work happened on the card, not that the import
        // itself wrote history: adding the brief's subtasks already logs an
        // edit, so history cannot be the signal here.
        const touched = task.status !== "backlog"
          || task.archived === true
          || (task.subtasks || []).some((item) => item.done)
          || (task.sessions || []).length > 0
          || (task.artifacts || []).length > 0;
        if (touched) {
          kept.push({ id: task.id, title: task.title });
          continue;
        }
        removed.push(task.id);
      }
      state.tasks = state.tasks.filter((task) => !removed.includes(task.id));
      return { removed, kept };
    },

    "settings.model"(payload) {
      const { provider, model } = payload;
      const patch = normalizeSettingsPatch({ aiProvider: provider, aiModel: model });
      if (patch.aiProvider === undefined || patch.aiModel === undefined ||
          Boolean(patch.aiProvider) !== Boolean(patch.aiModel)) {
        throw badRequest(t("请提供完整的模型提供方和模型，或将两者清空以跟随 DSH 默认"));
      }
      const settings = ops["settings.update"]({ patch });
      return { settings, aiRoute: resolveAiRoute() };
    },

    "settings.update"(payload) {
      const patch = payload.patch && typeof payload.patch === "object" ? payload.patch : payload;
      const normalized = normalizeSettingsPatch(patch);
      // Old clients (pre-0.5) save the whole settings form without `aiBudgetMode`
      // (and without the new model-route fields), so a maxAiCallsPerScan value
      // alone does NOT prove the user touched the budget. Only a patch whose keys
      // are all budget fields proves that; then infer `fixed` for this update so
      // the legacy numeric control keeps working. Any other legacy save (e.g.
      // just autoScan) must leave the current mode untouched.
      const patchKeys = Object.keys(patch);
      const legacyBudgetOnly =
        normalized.maxAiCallsPerScan !== undefined &&
        patchKeys.every((key) => key === "maxAiCallsPerScan" || key === "dailyAiCallLimit");
      if (legacyBudgetOnly) normalized.aiBudgetMode = "fixed";
      const previous = state.settings;
      // normalizeSettingsPatch only returns contract settings keys, so a hostile
      // patch can never add __proto__/lastScanAt/unknown properties here.
      const merged = { ...state.settings, ...normalized };
      const halfRoute = Boolean(merged.aiProvider) !== Boolean(merged.aiModel);
      if (halfRoute) logWarn("[super-kanban] half-set AI model route normalized to follow-default");
      state.settings = normalizeAiRoutePair(merged);
      if (JSON.stringify(previous) !== JSON.stringify(state.settings)) {
        state.workspaces = state.workspaces.map((workspace) => ({
          ...workspace,
          included: !(state.settings.excludeWorkspaces || []).includes(workspace.id),
        }));
      }
      return state.settings;
    },

    "scan.start"(payload) {
      const result = startScan(payload.mode === "full" ? "full" : "incremental");
      if (!result.ok) throw Object.assign(new Error(result.message || t("扫描进行中")), { code: result.error || "busy" });
      return result.data;
    },

    "scan.cancel"() {
      if (!scanPromise) return { cancelling: false };
      scanCancel = true;
      state.scan.cancelling = true;
      try {
        scanAbort?.abort();
      } catch {
        /* ignore */
      }
      setScanMessage((t) => t("正在取消扫描…"));
      broadcastScan(true);
      return { cancelling: true };
    },

    "board.reset"(payload) {
      if (scanPromise || aiBusy) throw conflict(t("请等待扫描或研判结束后再重置"));
      const keepManual = payload.keepManual !== false;
      let nextDays = state.settings.initialDays;
      if (payload.days !== undefined && payload.days !== null) {
        const numeric = typeof payload.days === "boolean" || (typeof payload.days === "string" && !payload.days.trim())
          ? Number.NaN
          : Number(payload.days);
        if (!Number.isFinite(numeric) || numeric < 1 || numeric > 365) {
          throw badRequest(t("活跃周期必须为 1–365 天"));
        }
        nextDays = Math.round(numeric);
      }
      try {
        store.saveRestorePoint(state);
      } catch {
        throw Object.assign(new Error(t("无法保存当前看板的恢复点")), { code: "storage-unavailable" });
      }
      const keptTasks = keepManual ? state.tasks.filter((task) => task.origin === "manual") : [];
      const removed = state.tasks.length - keptTasks.length;
      const keptIds = new Set(keptTasks.map((task) => task.id));
      for (const task of keptTasks) {
        if (Array.isArray(task.relations) && task.relations.length) {
          task.relations = task.relations.filter((link) => keptIds.has(link.taskId));
        }
      }
      state.tasks = keptTasks;
      state.recovery = (state.recovery || []).filter(
        (entry) => keepManual && entry?.task?.origin === "manual" && (entry.kind !== "merge" || keptIds.has(entry.beforeTarget?.id)),
      );
      state.suppressedSessions = [];
      state.settings = { ...state.settings, initialDays: nextDays, lastScanAt: null };
      state.scan = emptyScanState();
      state.activity = computeActivity();
      return {
        removed,
        kept: keptTasks.length,
        initialDays: nextDays,
        rescanStarted: false,
      };
    },
  };

  /* ------------------------------ routes --------------------------- */

  function handleSse(req, res) {
    if (sseClients.size >= SSE_MAX_CLIENTS) {
      // Bound host memory: every open tab holds a socket + timer.
      json(res, 429, { ok: false, error: "too-many-clients", message: "too many event streams" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    const client = { res, heartbeat: null };
    client.heartbeat = setInterval(() => {
      try {
        // Same backpressure rule as broadcast(): never queue heartbeats for a tab
        // that stopped reading.
        const accepted = res.write(": ping\n\n");
        if (accepted === false || (Number(res.writableLength) || 0) > SSE_MAX_BUFFER_BYTES) {
          removeSseClient(client);
        }
      } catch {
        removeSseClient(client);
      }
    }, SSE_HEARTBEAT_MS);
    if (typeof client.heartbeat.unref === "function") client.heartbeat.unref();
    sseClients.add(client);
    const cleanup = () => removeSseClient(client);
    // 'close' is the normal path; 'error' must be handled too, otherwise a
    // socket error surfaces as an unhandled EventEmitter error and can take the
    // host process down.
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    try {
      res.write(`event: scan\ndata: ${JSON.stringify(state.scan)}\n\n`);
      res.write(`event: changed\ndata: ${JSON.stringify({ reason: "init", tasksChanged: state.tasks.length })}\n\n`);
    } catch {
      removeSseClient(client);
    }
  }

  function findSessionMeta(sessionId) {
    if (sessionsById.has(sessionId)) return sessionsById.get(sessionId);
    if (cache.sessions[sessionId]?.meta) {
      const cachedMeta = cache.sessions[sessionId].meta;
      if (!cachedMeta.dir && cachedMeta.file) cachedMeta.dir = path.dirname(cachedMeta.file);
      return cachedMeta;
    }
    try {
      const discovery = source.discover();
      for (const discovered of discovery.sessions) {
        if (discovered.id !== sessionId) continue;
        const meta = hydrateMeta(discovered);
        sessionsById.set(sessionId, meta);
        return meta;
      }
    } catch (error) {
      logWarn(`[super-kanban] session lookup failed: ${String(error?.message || error)}`);
    }
    return null;
  }

  function sessionStatus(parsed) {
    if (parsed.isLive) return "active";
    const kind = parsed.lastTurnEnd?.kind;
    if (!kind) return "unknown";
    return kind;
  }

  function buildSessionResponse(sessionId, { after, limit }) {
    const meta = findSessionMeta(sessionId);
    // A hand-edited/corrupt cache entry may have no usable file path; treat it as
    // an unknown session instead of throwing a 500 from readFileSync(undefined).
    if (!meta || typeof meta.file !== "string" || !meta.file) return null;
    const parsed = source.loadParsed(meta);
    const events = source.readApiEvents(parsed, { after, limit });
    const workspace = meta.workspaceId ? workspaceById(meta.workspaceId) : null;
    const todos = source.latestTodos(parsed);
    const goalText = parsed.goal?.text || meta.goalText || null;
    const goalStatus = parsed.goal?.status || meta.goalStatus || null;
    return {
      ok: true,
      session: {
        id: parsed.id,
        title: parsed.title,
        goalText,
        goalStatus,
        todos: todos.todos,
        todoTotal: todos.todoTotal,
        todoDone: todos.todoDone,
        workspaceId: meta.workspaceId || null,
        workspaceTitle: meta.workspaceTitle || workspace?.title || null,
        createdAt: parsed.session.createdAt,
        lastActivityAt: parsed.lastActivityAt,
        turns: parsed.turnCount,
        eventCount: parsed.eventCount,
        status: sessionStatus(parsed),
        path: parsed.file,
        cwd: parsed.session.cwd,
        parentSession: parsed.parentSession,
        delegationDepth: parsed.delegationDepth,
        isLive: parsed.isLive,
      },
      events,
    };
  }

  function buildToolCallResponse(sessionId, callId) {
    const liveKey = `${sessionId}\0${callId}`;
    const live = recentToolCalls.get(liveKey);
    if (live) {
      rememberBounded(recentToolCalls, liveKey, live, RECENT_TOOL_CALLS_LIMIT);
      const cwd = live.cwd || liveSessionCwd.get(sessionId) || metaForSessionId(sessionId)?.cwd || null;
      return { ok: true, found: true, toolCall: cwd && cwd !== live.cwd ? { ...live, cwd } : live };
    }
    const meta = findSessionMeta(sessionId);
    if (!meta || typeof meta.file !== "string" || !meta.file) {
      return { ok: true, found: false, toolCall: null };
    }
    try {
      const parsed = source.loadParsed(meta);
      const detail = source.findToolCall(parsed, callId);
      if (detail) return { ok: true, found: true, toolCall: detail };
    } catch (error) {
      logWarn(`[super-kanban] tool-call lookup failed: ${String(error?.message || error)}`);
    }
    return { ok: true, found: false, toolCall: null };
  }

  function buildExport() {
    const sessions = Object.entries(cache.sessions).map(([id, entry]) => ({
      id,
      title: entry?.meta?.title || null,
      workspaceTitle: entry?.meta?.workspaceTitle || null,
      lastActivityAt: entry?.meta?.lastActivityAt || null,
      eventCount: entry?.meta?.eventCount || 0,
      isLive: Boolean(entry?.meta?.isLive),
      aiAt: entry?.meta?.aiAt || null,
    }));
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      state: {
        version: state.version,
        tasks: state.tasks,
        projects: state.projects,
        settings: state.settings,
        usage: state.usage,
        ignoredSessions: state.ignoredSessions,
        suppressedSessions: state.suppressedSessions,
        deletedLog: state.deletedLog,
        recovery: state.recovery,
        workspaces: boardWorkspaces(),
        activity: state.activity,
        scan: state.scan,
        stats: computeStats(),
      },
      sessions,
    };
  }

  async function handle(req, res, options = {}) {
    const reported = localeFromRequest(req, options.url);
    // EventSource reconnects with its original URL, including any locale from an older client.
    if (reported && options.route !== "/events") reportedLanguage = reported;
    return runWithLanguage(reported || resolveBoardLanguage(), () => handleLocalized(req, res, options));
  }

  async function handleLocalized(req, res, { route = "/", url, method = "GET" } = {}) {
    if (stopped) {
      json(res, 503, { ok: false, error: "stopped", message: "service stopped" });
      return;
    }
    try {
      if (route === "/ping" && method === "GET") {
        json(res, 200, {
          ok: true,
          plugin: "dsh-super-kanban",
          dshHome,
          version: 2,
          time: new Date().toISOString(),
        });
        return;
      }
      if (route === "/state" && method === "GET") {
        json(res, 200, buildStatePayload());
        return;
      }
      if (route === "/sessions" && method === "GET") {
        refreshSessionIndex();
        const query = (url?.searchParams?.get("q") || "").slice(0, 100).trim().toLowerCase();
        const all = [...sessionsById.values()].filter((meta) =>
          !query || [meta.id, meta.title, meta.workspaceTitle, meta.parentSession].some((value) => String(value || "").toLowerCase().includes(query)),
        );
        all.sort((left, right) => right.lastActivityAt - left.lastActivityAt);
        const sessions = all.slice(0, 50).map((meta) => ({
          id: meta.id, title: meta.title, workspaceTitle: meta.workspaceTitle, parentId: meta.parentSession,
          isLive: source.sessionLiveness(meta), lastTurnEnd: mapTurnEndKind(meta.lastTurnEnd?.kind),
          ignored: state.ignoredSessions.includes(meta.id),
        }));
        json(res, 200, { ok: true, sessions, total: all.length });
        return;
      }
      if (route === "/merge-candidates" && method === "GET") {
        const task = requireTask({ id: url?.searchParams?.get("id") });
        const candidates = state.tasks.filter((item) => item.id !== task.id && !item.archived && task.workspaceId && item.workspaceId === task.workspaceId)
          .map((item) => ({ id: item.id, title: item.title, score: titleMergeScore(task.title, item.title) }))
          .filter((item) => item.score >= 0.62).sort((left, right) => right.score - left.score).slice(0, 5);
        json(res, 200, { ok: true, candidates: textProjection.tasks(candidates) });
        return;
      }
      if (route === "/ai/models" && method === "GET") {
        // Owner admission is enforced by the prefix handler in index.mjs. The
        // catalog is additive and never part of /state (4s polling stays small).
        const catalog = await getAiCatalog(url?.searchParams?.get("refresh") === "1");
        json(res, 200, { ok: true, ...catalog, default: catalog.catalogAvailable ? defaultModelSelection() : null });
        return;
      }
      if (route === "/chat" && method === "POST") {
        await quickChat.handle(req, res);
        return;
      }
      if ((route === "/command" || route === "/backup") && method === "POST") {
        const body = await readBody(req, route === "/backup" ? { limit: 16 * 1024 * 1024 } : undefined);
        if (stopped) throw Object.assign(new Error(t("服务已停止")), { code: "stopped" });
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          json(res, 400, { ok: false, error: "invalid-input", message: "command body must be a JSON object" });
          return;
        }
        const op = typeof body.op === "string" ? body.op : "";
        // hasOwn: ops inherits Object.prototype, so "constructor"/"toString"
        // must be rejected as unknown ops instead of being called.
        if (!Object.hasOwn(ops, op) || (route === "/backup" && !["backup.preview", "backup.restore"].includes(op))) {
          json(res, 400, { ok: false, error: "unknown-op", message: `unknown op: ${op}` });
          return;
        }
        const handler = ops[op];
        try {
          const payload = body.payload && typeof body.payload === "object" ? body.payload : {};
          // knowledge.* and brief.parse touch files or nothing at all, never the
          // board, so they skip the state clone/write that commitState does.
          const direct = ["task.continuePrompt", "task.analyze", "task.polishPrompt", "backup.preview"].includes(op)
            || op.startsWith("scan.") || op.startsWith("knowledge.") || op === "brief.parse";
          let data = direct ? await handler(payload) : commitState(() => handler(payload), op.startsWith("task.") ? "task" : "settings");
          if (op === "board.reset") {
            cache = createEmptyCache();
            sessionsById.clear();
            persistCache();
            if (payload.rescan !== false) {
              const started = startScan("incremental");
              data = { ...data, rescanStarted: Boolean(started?.ok) };
            }
          }
          const projected = op.startsWith("task.") && data && typeof data === "object"
            ? data.task ? { ...data, task: textProjection.task(data.task) }
              : data.id && data.title ? textProjection.task(data) : data
            : data;
          json(res, 200, { ok: true, data: projected });
        } catch (error) {
          const status = classifyError(error);
          json(res, status, {
            ok: false,
            error: error?.code || "internal",
            message: String(error?.message || error),
          });
        }
        return;
      }
      if (route === "/export" && method === "GET") {
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="super-kanban-${stamp}.json"`,
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(buildExport(), null, 2));
        return;
      }
      if (route === "/events" && method === "GET") {
        handleSse(req, res);
        return;
      }
      if (route.startsWith("/session/") && route.endsWith("/tool-call") && route.length > "/session/".length + "/tool-call".length && method === "GET") {
        const encodedSessionId = route.slice("/session/".length, -"/tool-call".length);
        const sessionId = decodeId(encodedSessionId);
        const callId = String(url?.searchParams?.get("callId") || "").trim();
        if (!sessionId || !callId || callId.length > 200 || /[\u0000-\u001f\u007f]/.test(callId)) {
          json(res, 400, { ok: false, error: "invalid-input", message: "invalid session id or callId" });
          return;
        }
        json(res, 200, buildToolCallResponse(sessionId, callId));
        return;
      }
      if (route.startsWith("/session/") && method === "GET") {
        // decodeId rejects malformed escapes and path separators: a session id is
        // an opaque lookup key, never a filesystem path.
        const sessionId = decodeId(route.slice("/session/".length));
        if (!sessionId) {
          json(res, 400, { ok: false, error: "invalid-input", message: "invalid session id" });
          return;
        }
        // Empty/absent params keep the documented defaults; only real numbers
        // are paging values (a non-numeric ?limit= must not disable the cap).
        const afterParam = url?.searchParams?.get("after");
        const limitParam = url?.searchParams?.get("limit");
        const afterRaw = afterParam === null || afterParam === "" ? Number.NaN : Number(afterParam);
        const limitRaw = limitParam === null || limitParam === "" ? Number.NaN : Number(limitParam);
        const payload = buildSessionResponse(sessionId, {
          after: Number.isFinite(afterRaw) ? afterRaw : null,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 200,
        });
        if (!payload) {
          json(res, 404, { ok: false, error: "session-not-found", message: `session not found: ${sessionId}` });
          return;
        }
        json(res, 200, payload);
        return;
      }
      json(res, 404, { ok: false, error: "not-found", route });
    } catch (error) {
      logWarn(`[super-kanban] request failed ${method} ${route}: ${String(error?.message || error)}`);
      const status = classifyError(error);
      if (!res.headersSent) {
        try {
          json(res, status, { ok: false, error: error?.code || "internal", message: String(error?.message || error) });
        } catch {
          /* socket already closed */
        }
      } else {
        try {
          res.end();
        } catch {
          /* response already gone */
        }
      }
    }
  }

  /* ------------------------------ lifecycle ------------------------ */

  function maybeAutoScan() {
    if (stopped || scanPromise || loaded.stateWriteBlocked) return;
    if (aiBusy) {
      // Never queue a scan behind an explicit AI command: retry on a later tick
      // and log at most once a minute so a long re-judge cannot spam the host log.
      if (Date.now() - lastAiBusySkipLoggedAt > 60_000) {
        lastAiBusySkipLoggedAt = Date.now();
        logInfo("[super-kanban] auto scan skipped: an explicit AI task is running");
      }
      return;
    }
    if (!state.settings.autoScan) {
      turnScanSettledAt = 0;
      turnScanDeadline = 0;
      return;
    }
    const now = Date.now();
    const last = Date.parse(state.settings.lastScanAt || "") || 0;
    const interval = (state.settings.scanIntervalSeconds || 120) * 1000;
    const turnDue = turnScanDeadline && now >= Math.min(turnScanSettledAt, turnScanDeadline) &&
      now - lastScanStartedAt >= TURN_SCAN_MIN_INTERVAL_MS;
    if (turnDue || now - last >= interval) startScan("incremental");
  }

  function start() {
    if (stopped || autoTimer) return;
    subscribeAiCatalogEvents();
    try {
      offSessionEvents = ctx?.on?.("session/event", (session, event) => {
        if (stopped || !event) return;
        const id = session?.id || session?.header?.id;
        if (event.type === "working-directory/change") {
          rememberLiveCwd(id, event.data?.cwd);
          return;
        }
        if (event.type === "tool/call") {
          const data = event.data && typeof event.data === "object" ? event.data : {};
          const callId = typeof data.callId === "string" ? data.callId.trim() : "";
          const name = typeof data.name === "string" ? data.name.trim() : "";
          if (id && callId && name) {
            let args = "";
            if (typeof data.arguments === "string") args = data.arguments;
            else if (data.arguments && typeof data.arguments === "object" && !Array.isArray(data.arguments)) args = data.arguments;
            else if (data.arguments !== undefined) {
              try {
                args = JSON.stringify(data.arguments);
              } catch {
                args = "";
              }
            }
            rememberLiveToolCall(id, {
              callId,
              name,
              args,
              cwd: liveSessionCwd.get(id) || session?.header?.cwd || metaForSessionId(id)?.cwd || null,
              seq: Number(event.seq) > 0 ? Number(event.seq) : null,
              time: Number(event.time) > 0 ? Number(event.time) : Date.now(),
            });
          }
          return;
        }
        if (event.type !== "turn/end") return;
        if (id && (state.ignoredSessions.includes(id) || state.suppressedSessions.includes(id))) return;
        const meta = id ? metaForSessionId(id) : null;
        const workspaceId = meta?.workspaceId;
        if (workspaceId && state.settings.excludeWorkspaces.includes(workspaceId)) return;
        // Pin the finished turn immediately: the card must appear even when the
        // scan is busy, deferred or disabled. The scan fills in the exact seq.
        if (id && meta?.origin !== "subagent" && !(Number(meta?.delegationDepth) > 0) && !isMachineDelegatedSession(meta)) {
          const task = primaryTaskForSession(id);
          if (task) {
            let liveMeta = meta;
            if (liveMeta?.delegatedRev !== 1) liveMeta = classifyLiveSessionMeta(id, liveMeta);
            const classifiedHuman =
              !isMachineDelegatedSession(liveMeta) &&
              !liveMeta?.parseError &&
              (liveMeta?.delegatedRev === 1 || !liveMeta?.file);
            // Prefer the event's own sequence; the cached lastTurnEnd is the
            // previous turn and would dedupe a fresh turn into nothing.
            const liveSeq = Number(event?.seq) > 0 ? Number(event.seq) : 0;
            const alreadySeen = liveSeq > 0 && (Number(state.reviewSeen[id]) || 0) >= liveSeq;
            if (classifiedHuman && !alreadySeen && markTaskReview(task, {
              sessionId: id,
              seq: liveSeq,
              at: Date.now(),
              kind: event?.data?.reason?.kind || "completed",
            })) {
              schedulePersist();
              emitChanged("turn-end", 1);
            }
          }
        }
        if (!state.settings.autoScan) return;
        const now = Date.now();
        turnScanSettledAt = now + TURN_SETTLE_MS;
        turnScanDeadline ||= now + TURN_SCAN_MAX_WAIT_MS;
      }, { global: true });
    } catch {
      /* Older or minimal hosts still use the interval scan. */
    }
    // First scan should happen within ~8s of plugin boot.
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (stopped || scanPromise || aiBusy || loaded.stateWriteBlocked) return;
      if (state.settings.autoScan) startScan("incremental");
    }, 3000);
    if (typeof startupTimer.unref === "function") startupTimer.unref();
    autoTimer = setInterval(maybeAutoScan, 5000);
    if (typeof autoTimer.unref === "function") autoTimer.unref();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    scanCancel = true;
    scanAbort?.abort();
    explicitAiAbort?.abort();
    quickChat.stop();
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = null;
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = null;
    try {
      if (typeof offSessionEvents === "function") offSessionEvents();
    } catch {
      /* disposer is host code */
    }
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (scanBroadcastTimer) clearTimeout(scanBroadcastTimer);
    scanBroadcastTimer = null;
    for (const off of aiCatalogOffs.splice(0)) {
      try {
        off();
      } catch {
        /* disposer is host code */
      }
    }
    for (const client of [...sseClients]) removeSseClient(client);
    recentToolCalls.clear();
    liveSessionCwd.clear();
    // Flush once before another host instance can open the store. The old
    // scan's finalizer must never overwrite changes from the new instance.
    if (persistState()) persistCache();
    logInfo("[super-kanban] host service stopped");
  }

  // The plugin entry never calls start() today; boot autonomously but keep the
  // documented start()/stop() surface for the host lifetime hooks.
  start();

  return { handle, start, stop };
}

export { DEFAULT_SETTINGS, EVIDENCE_LIMIT };
