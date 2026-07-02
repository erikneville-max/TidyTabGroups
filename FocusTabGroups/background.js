// Focus Tab Groups — service worker (ES module)
//
// Responsibilities:
//  1. The moment a tab opens outside any group, give it its own group.
//  2. When that tab lands on a site, name the group by category (ESPN -> Sports)
//     and merge it into a matching group if one already exists.
//  3. The group you're working in jumps to the end of the strip and expands;
//     the rest collapse (Focus mode).
//  4. Unknown sites can be labelled by a local in-browser LLM (offscreen doc)
//     or a cloud LLM — configured in Options.

import {
  heuristicCategory,
  siteNameFromUrl,
  categorizationPrompt,
  batchCategorizationPrompt,
  clusterGroupPlanPrompt,
  clusterCategoriesPrompt,
  clusterAssignPrompt,
  parseCategoryList,
  assignToCategories,
  parseGroupPlan,
  labelsFromGroupPlan,
  groupPlanFromLabels,
  parseBatchReply,
  parseLabelLinesForItems,
  cleanLabel,
  classifyIp,
  defaultPromptForMethod,
} from "./categorize.js";

// Browser-internal pages (new tab, settings, extensions, our own options page,
// blank tabs) go into one "System" group instead of being left loose.
function isSystemUrl(url) {
  if (!url || url === "about:blank") return true;
  return /^(chrome|chrome-extension|edge|about|devtools|view-source|chrome-search):/i.test(url);
}

// ---------------- settings ----------------
const DEFAULTS = {
  enabled: true,          // master on/off for the whole extension
  autoGroup: true,        // group tabs by category as they settle
  instantGroup: true,     // give every new ungrouped tab its own group immediately
  focusMode: true,        // collapse all groups except the active one
  moveActiveToEnd: true,  // active group repositions when you work in it
  repositionDirection: "end", // "end" | "start"
  organizeMethod: "category", // "category" | "lastAccess" | "prediction" | "az"
  duplicateMode: "url",   // "url" = exact full URL (keeps different videos) | "domain" = same website
  keepOpenTitles: [],     // group titles pinned open (never auto-collapsed)
  minGroupSize: 1,
  customRules: {},        // { "espn": "Sports", ... } user overrides
  networkRules: {},
  prompts: {
    cluster: "", // legacy single-prompt override
    byMethod: {},
    selectedByMethod: {},
    customProfiles: [],
    includeCustomRules: false,
  },
  ai: {
    enabled: false,
    provider: "local",    // "local" | "cloud"
    localModel: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    cloud: { provider: "openai", apiKey: "", model: "", baseUrl: "" },
  },
};

const GROUP_COLORS = ["blue", "cyan", "green", "yellow", "orange", "red", "pink", "purple"];
const SYSTEM_TITLE = "System";
const DEBUG_LOG_LIMIT = 300;
const AI_PLAN_CACHE_LIMIT = 12;
let precomputeTimer = null;
let precomputeKey = "";
let precomputePlanPromise = null;
let precomputePendingReason = "";
let aiPrecomputeSuppressedUntil = 0;
let aiPrecomputeSuppressionReason = "";
let aiPrecomputeSuppressedLogAt = 0;
let activeClusterRunId = "";
const clusterRunContexts = new Map();
let aiStopGeneration = 0;
let activeAiAbortController = null;

async function addDebugLog(type, details = {}) {
  try {
    const { debugLogs } = await chrome.storage.local.get("debugLogs");
    const next = [
      ...(Array.isArray(debugLogs) ? debugLogs : []),
      { at: Date.now(), type, details },
    ].slice(-DEBUG_LOG_LIMIT);
    await chrome.storage.local.set({ debugLogs: next });
  } catch {}
}

async function setAiTaskStatus(patch = {}) {
  try {
    const { aiTaskStatus } = await chrome.storage.local.get("aiTaskStatus");
    const now = Date.now();
    const current = aiTaskStatus || { active: false, phase: "idle", message: "", progress: 0 };
    const next = {
      ...current,
      ...patch,
      updatedAt: now,
    };
    if (patch.phase && patch.phase !== current.phase) {
      for (const key of ["labels", "groups", "appliedTabs", "groupedTabs", "actualGroups", "totalGroups"]) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) delete next[key];
      }
    }
    if (patch.active === true && !patch.startedAt) next.startedAt = now;
    if (patch.active === false && current.startedAt && !patch.durationMs) next.durationMs = now - current.startedAt;
    await chrome.storage.local.set({ aiTaskStatus: next });
    return next;
  } catch {}
}

function dominantAiPlanWarning(labels, tabCount) {
  const counts = new Map();
  for (const label of labels || []) {
    if (!label) continue;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top = entries[0];
  if (!top || tabCount < 8) return null;
  const ratio = top[1] / tabCount;
  if (top[1] >= Math.max(8, Math.ceil(tabCount * 0.75)) && entries.length <= Math.max(3, Math.ceil(tabCount * 0.12))) {
    return {
      label: top[0],
      count: top[1],
      total: tabCount,
      ratio: Number(ratio.toFixed(2)),
      distinct: entries.length,
    };
  }
  return null;
}

async function bumpTabMutationGeneration(reason) {
  const { tabMutationGeneration } = await chrome.storage.local.get("tabMutationGeneration");
  const next = (Number(tabMutationGeneration) || 0) + 1;
  await chrome.storage.local.set({ tabMutationGeneration: next });
  await addDebugLog("tab-mutation-generation", { reason, generation: next });
  return next;
}

async function getTabMutationGeneration() {
  const { tabMutationGeneration } = await chrome.storage.local.get("tabMutationGeneration");
  return Number(tabMutationGeneration) || 0;
}

function currentAiStopGeneration() {
  return aiStopGeneration;
}

function aiWorkStopped(generation) {
  return generation !== aiStopGeneration;
}

async function stopAiFeatures(reason = "Stopped by user") {
  const stoppedAt = Date.now();
  const previousRun = aiStopGeneration;
  aiStopGeneration += 1;

  clearTimeout(precomputeTimer);
  precomputeTimer = null;
  precomputeKey = "";
  precomputePendingReason = "";
  precomputePlanPromise = null;
  activeClusterRunId = "";
  clusterRunContexts.clear();

  const queuedLabels = Array.isArray(aiQueue) ? aiQueue.length : 0;
  clearTimeout(aiTimer);
  aiTimer = null;
  if (Array.isArray(aiQueue)) {
    for (const item of aiQueue) {
      try { item.resolve(null); } catch {}
    }
    aiQueue = [];
  }

  const abortedCloud = !!activeAiAbortController;
  if (activeAiAbortController) {
    try { activeAiAbortController.abort(); } catch {}
    activeAiAbortController = null;
  }

  let closedOffscreen = false;
  try {
    if (await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.closeDocument();
      closedOffscreen = true;
    }
  } catch (e) {
    await addDebugLog("ai-stop-offscreen-close-error", { error: e?.message || String(e) });
  }

  const aiStatus = await setAiStatus({ state: "idle", progress: 0, message: reason, model: "" });
  await clearStoredAiPlans();
  await chrome.storage.local.set({ lastAiClusterPlan: null });
  const aiTaskStatus = await setAiTaskStatus({
    active: false,
    phase: "stopped",
    message: reason,
    progress: 1,
    stoppedAt,
  });
  const stopped = { previousRun, nextRun: aiStopGeneration, queuedLabels, abortedCloud, closedOffscreen };
  await addDebugLog("ai-stop", stopped);
  return { stopped, aiStatus, aiTaskStatus };
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  const merged = deepMerge(structuredClone(DEFAULTS), settings || {});
  // User-edited dictionaries are taken verbatim from storage so deleted lines
  // aren't re-added from DEFAULTS by the merge.
  for (const key of ["customRules", "networkRules"]) {
    if (settings && Object.prototype.hasOwnProperty.call(settings, key)) merged[key] = settings[key];
  }
  merged.networkRules = cleanNetworkRules(merged.networkRules);
  return merged;
}

// Reset to current CIDR defaults if any legacy network-rule format is detected
// (old toggle objects, "[object Object]" values, or pre-CIDR keys).
function cleanNetworkRules(nr) {
  if (!nr || typeof nr !== "object") return { ...DEFAULTS.networkRules };
  const legacyKeys = new Set(["private", "privateip", "cgnat", "100."]);
  const hasLegacy = Object.entries(nr).some(
    ([k, v]) =>
      typeof v !== "string" || v === "[object Object]" || legacyKeys.has(String(k).trim().toLowerCase())
  );
  return hasLegacy ? { ...DEFAULTS.networkRules } : nr;
}
async function saveSettings(partial) {
  const current = await getSettings();
  const next = deepMerge(structuredClone(current), partial);
  // User-edited dictionaries must REPLACE wholesale, not merge — otherwise a
  // deleted rule line would linger in storage.
  for (const key of ["customRules", "networkRules", "keepOpenTitles"]) {
    if (Object.prototype.hasOwnProperty.call(partial, key)) next[key] = partial[key];
  }
  if (partial.prompts && typeof partial.prompts === "object") {
    for (const key of ["byMethod", "selectedByMethod", "customProfiles"]) {
      if (Object.prototype.hasOwnProperty.call(partial.prompts, key)) next.prompts[key] = partial.prompts[key];
    }
  }
  await chrome.storage.local.set({ settings: next });
  if (
    Object.prototype.hasOwnProperty.call(partial, "ai") ||
    Object.prototype.hasOwnProperty.call(partial, "prompts")
  ) {
    const planRelevantChanged = planSettingsSignature(current) !== planSettingsSignature(next);
    if (planRelevantChanged) await clearStoredAiPlans();
    const localModelChanged =
      Object.prototype.hasOwnProperty.call(partial, "ai") &&
      partial.ai &&
      Object.prototype.hasOwnProperty.call(partial.ai, "localModel") &&
      partial.ai.localModel !== current.ai.localModel;
    if (localModelChanged) {
      await setAiStatus({ state: "idle", progress: 0, message: "Model changed - load the selected model.", model: "" });
    }
    if (planRelevantChanged) {
      await addDebugLog("ai-plan-invalidated", { reason: "settings-changed" });
    }
  }
  return next;
}

function planSettingsSignature(settings) {
  return JSON.stringify({
    enabled: !!settings.ai?.enabled,
    provider: settings.ai?.provider || "local",
    localModel: settings.ai?.localModel || "",
    cloudProvider: settings.ai?.cloud?.provider || "",
    cloudModel: settings.ai?.cloud?.model || "",
    cloudBaseUrl: settings.ai?.cloud?.baseUrl || "",
    organizeMethod: settings.organizeMethod || "category",
    prompts: settings.prompts || {},
    customRules: settings.customRules || {},
    networkRules: settings.networkRules || {},
  });
}

async function runInstallMigrations(details = {}) {
  const manifestVersion = chrome.runtime.getManifest().version;
  const { aiStartsOffMigrationVersion } = await chrome.storage.local.get("aiStartsOffMigrationVersion");
  if (!aiStartsOffMigrationVersion && (details.reason === "install" || details.reason === "update")) {
    await saveSettings({ ai: { enabled: false } });
    await chrome.storage.local.set({ aiStartsOffMigrationVersion: manifestVersion });
    await addDebugLog("migration-ai-starts-off", { version: manifestVersion, reason: details.reason || "unknown" });
    return;
  }
  await saveSettings({});
}

function deepMerge(base, over) {
  if (!over) return base;
  for (const k of Object.keys(over)) {
    if (over[k] && typeof over[k] === "object" && !Array.isArray(over[k])) {
      base[k] = deepMerge(base[k] || {}, over[k]);
    } else {
      base[k] = over[k];
    }
  }
  return base;
}

function selectedPromptRef(settings, method = settings.organizeMethod || "category") {
  return settings.prompts?.selectedByMethod?.[method] || `default:${method}`;
}

function customPromptProfile(settings, id) {
  return (settings.prompts?.customProfiles || []).find((profile) => profile.id === id);
}

function baseClusterGuidance(settings) {
  const method = settings.organizeMethod || "category";
  const ref = selectedPromptRef(settings, method);
  if (ref.startsWith("custom:")) {
    const profile = customPromptProfile(settings, ref.slice("custom:".length));
    if (profile?.text?.trim()) return profile.text.trim();
  }

  const defaultMethod = ref.startsWith("default:") ? ref.slice("default:".length) : method;
  const methodOverride = settings.prompts?.byMethod?.[defaultMethod];
  if (methodOverride?.trim()) return methodOverride.trim();

  if (settings.prompts?.cluster?.trim()) return settings.prompts.cluster.trim();
  return defaultPromptForMethod(defaultMethod);
}

function customRulesPromptText(settings) {
  if (!settings.prompts?.includeCustomRules) return "";
  const rules = Object.entries(settings.customRules || {})
    .filter(([key, value]) => key && value)
    .slice(0, 80)
    .map(([key, value]) => `- ${key} => ${value}`)
    .join("\n");
  return rules
    ? `\n\nCustom category rules to consider while naming groups:\n${rules}\nUse these rules as strong hints, but still keep the final groups broad.`
    : "";
}

function effectiveClusterGuidance(settings) {
  return `${baseClusterGuidance(settings)}${customRulesPromptText(settings)}`;
}

function tabsToPromptItems(tabs) {
  const recencyById = new Map(
    [...tabs]
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
      .map((tab, index) => [tab.id, index + 1])
  );
  return tabs.map((t) => ({
    id: t.id,
    url: t.url || "",
    domain: domainOf(t.url),
    title: (t.title || "").slice(0, 80),
    lastAccessRank: recencyById.get(t.id) || null,
  }));
}

// ---------------- AI status (shared with Options UI) ----------------
async function setAiStatus(patch) {
  const { aiStatus } = await chrome.storage.local.get("aiStatus");
  const next = { state: "idle", progress: 0, message: "", model: "", ...(aiStatus || {}), ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ aiStatus: next });
  return next;
}
async function getAiStatus() {
  const { aiStatus } = await chrome.storage.local.get("aiStatus");
  return aiStatus || { state: "idle", progress: 0, message: "", model: "" };
}

// ---------------- category cache ----------------
async function getCache() {
  const { domainCategoryCache } = await chrome.storage.local.get("domainCategoryCache");
  return domainCategoryCache || {};
}
async function cacheSet(domain, label) {
  if (!domain || !label) return;
  const cache = await getCache();
  cache[domain] = label;
  await chrome.storage.local.set({ domainCategoryCache: cache });
}

// ---------------- color ----------------
function colorForLabel(label) {
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

// ---------------- label resolution (heuristic -> AI -> site name) ----------------
function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
}

async function resolveLabel(url, title, settings, opts = {}) {
  const domain = domainOf(url);
  if (!domain) return null;

  // "Organize by domain" — site name, but still honor IP/network rules.
  if (opts.domainOnly) {
    const custom = heuristicCategory(url, settings.customRules, {});
    return custom.source === "rule" ? custom.label : siteNameFromUrl(url);
  }

  const cache = await getCache();
  // Re-clean cached labels on read so improvements (e.g. stripping "125.101 — ",
  // or collapsing IPs to a network label) apply to already-learned sites.
  if ((opts.manual || opts.forceAI) && cache[domain]) {
    const c = cleanLabel(cache[domain]) || cache[domain];
    return c;
  }

  const h = heuristicCategory(url, settings.customRules, {});
  let label = h.label;

  // Only manual actions may apply LLM labels. Background auto-grouping can still
  // use rules/cache/site names, while precompute prepares AI labels without
  // renaming groups until the user clicks Group My Tabs.
  const wantAI = settings.ai.enabled && opts.forceAI;
  if (wantAI) {
    const aiLabel = await enqueueAI(domain, title).catch(() => null);
    if (aiLabel) label = aiLabel;
  }
  if (label) await cacheSet(domain, label);
  return label;
}

// ---------------- AI batching queue ----------------
// Tabs that need an AI label are collected for a short window, then classified
// together in a single request. Same-domain requests are de-duplicated.
let aiQueue = [];
let aiTimer = null;
const AI_BATCH_MAX = 10;
const AI_BATCH_DELAY = 250;

function enqueueAI(domain, title) {
  return new Promise((resolve) => {
    aiQueue.push({ domain, title, resolve });
    if (aiQueue.length >= AI_BATCH_MAX) {
      flushAI();
    } else {
      clearTimeout(aiTimer);
      aiTimer = setTimeout(flushAI, AI_BATCH_DELAY);
    }
  });
}

async function flushAI() {
  clearTimeout(aiTimer);
  aiTimer = null;
  const batch = aiQueue;
  aiQueue = [];
  if (!batch.length) return;

  const settings = await getSettings();
  // de-dupe by domain so we classify each site once
  const byDomain = new Map();
  for (const item of batch) {
    if (!byDomain.has(item.domain)) byDomain.set(item.domain, []);
    byDomain.get(item.domain).push(item);
  }
  const uniq = [...byDomain.keys()].map((d) => ({ domain: d, title: byDomain.get(d)[0].title }));

  let labels;
  try {
    labels =
      settings.ai.provider === "cloud"
        ? await askCloudBatch(uniq, settings.ai.cloud)
        : await askLocalBatch(uniq);
  } catch {
    labels = uniq.map(() => null);
  }

  uniq.forEach((u, i) => {
    const label = labels[i] || null;
    for (const item of byDomain.get(u.domain)) item.resolve(label);
  });
}

// ---------------- AI: cloud + local dispatch ----------------
async function askAI(domain, title, settings) {
  if (settings.ai.provider === "cloud") return askCloud(domain, title, settings.ai.cloud);
  return askLocal(domain, title); // returns null if model not loaded
}

async function askCloud(domain, title, cloud) {
  if (!cloud.apiKey) return null;
  return cleanLabel(await cloudChat(categorizationPrompt(domain, title), 12, cloud));
}

// ---- offscreen document hosts the local WebGPU model ----
let offscreenReady = null;
function offscreenDocumentPath() {
  const serviceWorkerPath = chrome.runtime.getManifest().background?.service_worker || "background.js";
  const slashIndex = serviceWorkerPath.lastIndexOf("/");
  const serviceWorkerDir = slashIndex === -1 ? "" : serviceWorkerPath.slice(0, slashIndex);
  return serviceWorkerDir ? `${serviceWorkerDir}/offscreen.html` : "offscreen.html";
}
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen.createDocument({
      url: offscreenDocumentPath(),
      reasons: ["WORKERS"],
      justification: "Run a local AI model (WebGPU/WASM) to categorize tabs.",
    }).finally(() => { offscreenReady = null; });
  }
  await offscreenReady;
}

function sendToOffscreen(message, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs
      ? setTimeout(() => reject(new Error(`${message.type} timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
      : null;
    chrome.runtime.sendMessage({ target: "offscreen", ...message }, (resp) => {
      if (timer) clearTimeout(timer);
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve(resp);
    });
  });
}

function makeClusterRunId(reason = "cluster") {
  return `${String(reason || "cluster").replace(/[^a-z0-9_-]+/gi, "-")}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function registerClusterRun(runId, context = {}) {
  if (!runId) return;
  clusterRunContexts.set(runId, {
    ...context,
    categories: [],
    partialApplied: false,
  });
  activeClusterRunId = runId;
}

function unregisterClusterRun(runId) {
  if (!runId) return;
  clusterRunContexts.delete(runId);
  if (activeClusterRunId === runId) activeClusterRunId = "";
}

function mergeCategoryNames(current, incoming) {
  const seen = new Set();
  const out = [];
  for (const name of [...(current || []), ...(incoming || [])]) {
    const label = cleanLabel(name);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out.slice(0, 12);
}

async function cachePartialClusterPlan(context, msg) {
  if (!context?.allowPartialPlan || !Array.isArray(msg.categories) || !msg.categories.length) return null;
  context.categories = mergeCategoryNames(context.categories, msg.categories);
  if (!context.categories.length) return null;
  const labels = assignToCategories("", context.items.length, context.categories, context.items);
  if (!labels.filter(Boolean).length) return null;
  const groups = groupPlanFromLabels(context.items, labels);
  const plan = await storeAiPlan(
    context.windowId,
    context.items,
    groups,
    labels,
    context.settings,
    Date.now() - (context.startedAt || Date.now()),
    {
      partial: true,
      partialChunk: msg.chunk || 0,
      partialChunks: msg.chunks || 0,
      categories: context.categories,
    }
  );
  await setAiTaskStatus({
    active: !context.applyPartial,
    phase: context.applyPartial ? "partial-apply" : "partial-ready",
    message: `Partial AI plan ready after chunk ${msg.chunk || 0}/${msg.chunks || 0} (${groups.length} groups, ${labels.filter(Boolean).length}/${context.items.length} tabs)`,
    progress: Math.min(0.9, 0.3 + ((msg.chunk || 0) / Math.max(1, msg.chunks || 1)) * 0.55),
    durationMs: Date.now() - (context.startedAt || Date.now()),
    groups: groups.length,
    labels: labels.filter(Boolean).length,
    tabs: context.items.length,
    partial: true,
    partialChunk: msg.chunk || 0,
    partialChunks: msg.chunks || 0,
  });
  if (context.applyPartial && !context.partialApplied && Array.isArray(context.tabs) && context.tabs.length) {
    context.partialApplied = true;
    await addDebugLog("ai-plan-partial-apply-start", {
      windowId: context.windowId,
      chunk: msg.chunk || 0,
      chunks: msg.chunks || 0,
      groups: groups.length,
      labels: labels.filter(Boolean).length,
    });
    const stats = await assignClusterLabelsToTabs(context.tabs, labels, context.settings, context.windowId, {
      cacheLabels: false,
      logType: "cluster-assign-partial-ai-plan",
      progressStatus: {
        phase: "partial-apply",
        start: 0.28,
        end: 0.52,
      },
      stopGeneration: context.stopGeneration,
    });
    await orderGroups(context.windowId, context.settings.organizeMethod);
    await applyFocusAndOrder(context.windowId, context.settings);
    await addDebugLog("ai-plan-partial-applied", {
      windowId: context.windowId,
      chunk: msg.chunk || 0,
      groups: groups.length,
      labels: labels.filter(Boolean).length,
      groupedTabs: stats.groupedTabs,
      actualGroups: stats.actualGroups,
    });
  }
  return plan;
}

async function handleClusterProgress(msg) {
  const runId = msg.runId || "";
  const context = runId ? clusterRunContexts.get(runId) : null;
  if (runId && activeClusterRunId && runId !== activeClusterRunId && !context) return;
  const chunk = msg.chunk || 0;
  const chunks = msg.chunks || 1;
  const progress = Math.min(0.85, 0.25 + (chunk / Math.max(1, chunks)) * 0.45);
  let message = msg.merging
    ? `Merging category suggestions (${msg.totalTabs || 0} tabs)`
    : `Running clustering prompt chunk ${chunk}/${chunks} (${msg.tabs || 0} tabs)`;
  if (msg.completed) {
    const count = Array.isArray(msg.categories) ? msg.categories.length : 0;
    message = `Chunk ${chunk}/${chunks} ready - partial AI plan cached (${count} categories)`;
  }
  await setAiTaskStatus({
    active: true,
    phase: context?.phase || "precompute",
    message,
    progress,
    tabs: msg.totalTabs || undefined,
    chunk,
    chunks,
    runId: runId || undefined,
  });
  if (msg.completed) await cachePartialClusterPlan(context, msg);
}

async function askLocal(domain, title) {
  const status = await getAiStatus();
  if (status.state !== "ready") return null; // don't block tabs on a multi-GB download
  await ensureOffscreen();
  const resp = await sendToOffscreen({ type: "ai-categorize", domain, title }, 60000);
  return resp?.label ? cleanLabel(resp.label) : null;
}

async function askLocalBatch(items) {
  const status = await getAiStatus();
  if (status.state !== "ready") return items.map(() => null);
  await ensureOffscreen();
  const resp = await sendToOffscreen({ type: "ai-categorize-batch", items }, 90000);
  const labels = resp?.labels || [];
  return items.map((_, i) => (labels[i] ? cleanLabel(labels[i]) : null));
}

// One chat completion against the configured cloud provider. Returns text|null.
async function cloudChat(prompt, maxTokens, cloud, temperature = 0) {
  const controller = new AbortController();
  activeAiAbortController = controller;
  try {
    if (cloud.provider === "anthropic") {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": cloud.apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: cloud.model || "claude-haiku-4-5-20251001",
          max_tokens: maxTokens,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).content?.[0]?.text ?? null;
    }
    const base = (cloud.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${cloud.apiKey}` },
      body: JSON.stringify({
        model: cloud.model || "gpt-4o-mini",
        max_tokens: maxTokens,
        temperature,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()).choices?.[0]?.message?.content ?? null;
  } catch (e) {
    if (e?.name === "AbortError") {
      await addDebugLog("cloud-ai-aborted", { provider: cloud.provider || "openai-compatible" });
    } else {
      console.warn("Cloud AI failed:", e.message);
      await addDebugLog("cloud-ai-error", { provider: cloud.provider || "openai-compatible", error: e?.message || String(e) });
    }
    return null;
  } finally {
    if (activeAiAbortController === controller) activeAiAbortController = null;
  }
}

async function askCloudBatch(items, cloud) {
  if (!cloud.apiKey) return items.map(() => null);
  const text = await cloudChat(batchCategorizationPrompt(items), 16 + items.length * 8, cloud);
  return parseBatchReply(text, items.length);
}

// ---- holistic clustering (the "few broad groups" pass) ----
async function clusterLocal(items, guidance) {
  const status = await getAiStatus();
  if (status.state !== "ready") return items.map(() => null);
  await ensureOffscreen();
  const resp = await sendToOffscreen({ type: "ai-cluster", items, guidance, runId: makeClusterRunId("cluster") }, 240000);
  if (resp?.error) throw new Error(resp.error);
  const labels = resp?.labels || items.map(() => null);
  await addDebugLog("ai-cluster-output", {
    labels: labels.filter(Boolean).length,
    raw: String(resp?.raw || "").slice(0, 800),
  });
  return labels;
}

function directGroupPlan(items, label) {
  const clean = cleanLabel(label);
  return clean ? [{ name: clean, tabIds: items.map((it) => it.id).filter((id) => Number.isInteger(id)) }] : [];
}

function guidanceGroupNames(guidance) {
  const out = [];
  for (const match of String(guidance || "").matchAll(/"([^"]{2,48})"/g)) {
    const label = cleanLabel(match[1]);
    if (label && !out.some((item) => item.toLowerCase() === label.toLowerCase())) out.push(label);
  }
  return out.slice(0, 10);
}

function preferredGuidanceName(preferred, fallback, aliases = []) {
  const wanted = [fallback, ...aliases].map((item) => item.toLowerCase());
  return (
    preferred.find((item) => wanted.some((want) => item.toLowerCase() === want || item.toLowerCase().includes(want))) ||
    fallback
  );
}

function desiredFallbackGroupLimit(guidance) {
  const text = String(guidance || "");
  const range = text.match(/(?:aim\s+for|about)\s+(\d+)\s*[-–]\s*(\d+)/i);
  if (range) return Math.max(3, Math.min(10, Number(range[2]) || 8));
  const single = text.match(/(?:aim\s+for|about)\s+(\d+)/i);
  if (single) return Math.max(3, Math.min(10, Number(single[1]) || 8));
  return 8;
}

function broadFallbackLabel(item, settings, preferred) {
  const heuristic = heuristicCategory(item.url, settings.customRules, {});
  const site = siteNameFromUrl(item.url) || "";
  const signal = [item.domain, item.title, item.url, heuristic.label, site].join(" ").toLowerCase();

  if (/\b(tailscale|router|gateway|firewall|pfsense|opnsense|unifi|ubiquiti|cloudflare|dns|technitium|portainer|network|switch|vpn|lan|wan|192\.168|10\.0|172\.16)\b/.test(signal)) {
    return preferredGuidanceName(preferred, "Networking & Infrastructure", ["Networking", "Infrastructure"]);
  }
  if (/\b(proxmox|vps|server|hosting|hostinger|linode|digitalocean|hetzner|aws|azure|cloud console|kubernetes|docker|nas|synology|truenas|home assistant|grafana)\b/.test(signal)) {
    return preferredGuidanceName(preferred, "Servers & Hosting", ["Servers", "Hosting"]);
  }
  if (/\b(chatgpt|openai|claude|anthropic|gemini|perplexity|openrouter|deepmind|huggingface|copilot|llm|ai tools?)\b/.test(signal)) {
    return preferredGuidanceName(preferred, "AI Tools", ["AI"]);
  }

  const source = String(heuristic.label || "").toLowerCase();
  if (["dev", "cloud"].includes(source)) return "Development";
  if (["work", "email", "social"].includes(source)) return "Communication & Work";
  if (["news", "learning", "reference", "search"].includes(source)) return "Research & Reference";
  if (["video", "music", "gaming"].includes(source)) return "Media";
  if (["shopping", "finance", "travel"].includes(source)) return heuristic.label;
  return "General Workspace";
}

function capFallbackLabels(labels, maxGroups) {
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (groups.length <= maxGroups) return labels;

  const keep = new Set(groups.slice(0, maxGroups - 1).map(([label]) => label));
  const spill = "General Workspace";
  return labels.map((label) => (keep.has(label) ? label : spill));
}

function ruleFallbackPlan(items, settings) {
  const guidance = effectiveClusterGuidance(settings);
  const preferred = guidanceGroupNames(guidance);
  const maxGroups = desiredFallbackGroupLimit(guidance);
  const rawLabels = items.map((item) => broadFallbackLabel(item, settings, preferred));
  const labels = capFallbackLabels(rawLabels, maxGroups).map((label) => cleanLabel(label) || "General Workspace");
  return {
    groups: groupPlanFromLabels(items, labels),
    labels,
    parser: "broad-rules-fallback",
  };
}

function normalizeGroupPlan(items, groups) {
  const normalized = Array.isArray(groups) ? groups : [];
  const labels = labelsFromGroupPlan(items, normalized);
  return { groups: normalized, labels };
}

function planFromRawGroupReply(items, raw, groups = []) {
  let parsedGroups = Array.isArray(groups) ? groups : [];
  let labels = labelsFromGroupPlan(items, parsedGroups);
  let parser = "json";
  if (!labels.filter(Boolean).length) {
    labels = parseLabelLinesForItems(raw, items);
    parsedGroups = groupPlanFromLabels(items, labels);
    parser = "label-lines";
  }
  return { groups: parsedGroups, labels, parser };
}

async function clusterLocalPlan(items, guidance, opts = {}) {
  const status = await getAiStatus();
  if (status.state !== "ready") return { groups: [], labels: items.map(() => null), raw: "" };
  await ensureOffscreen();
  const runId = opts.runId || makeClusterRunId("cluster-plan");
  if (opts.context) registerClusterRun(runId, opts.context);
  let resp;
  try {
    resp = await sendToOffscreen({ type: "ai-cluster", items, guidance, runId }, 600000);
  } finally {
    if (opts.context) unregisterClusterRun(runId);
  }
  if (resp?.error) throw new Error(resp.error);
  const raw = resp?.raw || "";
  const parsed = planFromRawGroupReply(items, raw, Array.isArray(resp?.groups) ? resp.groups : parseGroupPlan(raw, items));
  const { groups, labels } = parsed;
  const parser = resp?.parser || parsed.parser;
  await addDebugLog("ai-cluster-output", {
    mode: "group-plan",
    parser,
    groups: groups.length,
    labels: labels.filter(Boolean).length,
    raw: String(raw || "").slice(0, 800),
  });
  return { groups, labels, raw, parser };
}

async function clusterCloudPlan(items, cloud, guidance) {
  if (!cloud.apiKey) return { groups: [], labels: items.map(() => null), raw: "" };
  let raw = await cloudChat(clusterGroupPlanPrompt(items, guidance), 256 + items.length * 24, cloud, 0);
  let { groups, labels, parser } = planFromRawGroupReply(items, raw, parseGroupPlan(raw, items));
  if (!labels.filter(Boolean).length) {
    const rawCategories = await cloudChat(clusterCategoriesPrompt(items, guidance), 200, cloud, 0.3);
    const categories = parseCategoryList(rawCategories);
    let rawAssign = "";
    if (categories.length) {
      rawAssign = await cloudChat(clusterAssignPrompt(items, categories), 16 + items.length * 8, cloud, 0);
      labels = assignToCategories(rawAssign, items.length, categories, items);
      groups = groupPlanFromLabels(items, labels);
    }
    parser = categories.length ? "two-step" : "two-step-empty";
    raw = [
      "GROUP PLAN ATTEMPT:",
      raw || "",
      "",
      "CATEGORY FALLBACK:",
      rawCategories || "",
      "",
      "ASSIGN FALLBACK:",
      rawAssign || "",
    ].join("\n");
  }
  await addDebugLog("ai-cluster-output", {
    mode: "group-plan",
    parser,
    groups: groups.length,
    labels: labels.filter(Boolean).length,
    raw: String(raw || "").slice(0, 800),
  });
  return { groups, labels, raw: raw || "", parser };
}

async function clusterCloud(items, cloud, guidance) {
  if (!cloud.apiKey) return items.map(() => null);
  const cats = parseCategoryList(await cloudChat(clusterCategoriesPrompt(items, guidance), 200, cloud, 0.3));
  if (!cats.length) return items.map(() => null);
  return assignToCategories(
    await cloudChat(clusterAssignPrompt(items, cats), 16 + items.length * 8, cloud, 0),
    items.length,
    cats,
    items
  );
}

function planSignature(windowId, items, settings) {
  return JSON.stringify({
    windowId,
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
    guidance: effectiveClusterGuidance(settings),
    tabs: items.map((it) => `${it.id}:${it.url}`),
  });
}

async function getAiPlanCache() {
  const { aiClusterPlans } = await chrome.storage.local.get("aiClusterPlans");
  return aiClusterPlans && typeof aiClusterPlans === "object" && !Array.isArray(aiClusterPlans)
    ? aiClusterPlans
    : {};
}

async function clearStoredAiPlans(windowId = null) {
  if (windowId === null || windowId === undefined) {
    await chrome.storage.local.remove(["lastAiClusterPlan", "aiClusterPlans"]);
    return;
  }
  const key = String(windowId);
  const plans = await getAiPlanCache();
  delete plans[key];
  const { lastAiClusterPlan } = await chrome.storage.local.get("lastAiClusterPlan");
  const patch = { aiClusterPlans: plans };
  if (lastAiClusterPlan?.windowId === windowId) patch.lastAiClusterPlan = null;
  await chrome.storage.local.set(patch);
}

function currentAiModel(settings) {
  return settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model;
}

function suppressAiPrecompute(ms = 15000, reason = "extension-tab-work") {
  const until = Date.now() + ms;
  if (until <= aiPrecomputeSuppressedUntil) return;
  aiPrecomputeSuppressedUntil = until;
  aiPrecomputeSuppressionReason = reason;
  addDebugLog("ai-plan-auto-suppressed-window", { reason, ms }).catch(() => {});
}

function isAutoPrecomputeSuppressed() {
  return Date.now() < aiPrecomputeSuppressedUntil;
}

function maybeLogSuppressedPrecompute(reason) {
  const now = Date.now();
  if (now - aiPrecomputeSuppressedLogAt < 2500) return;
  aiPrecomputeSuppressedLogAt = now;
  addDebugLog("ai-plan-schedule-suppressed", {
    reason,
    suppressReason: aiPrecomputeSuppressionReason,
    remainingMs: Math.max(0, aiPrecomputeSuppressedUntil - now),
  }).catch(() => {});
}

function planSettingsMatch(candidate, settings) {
  if (!candidate || !settings?.ai) return false;
  const provider = settings.ai.provider;
  const model = currentAiModel(settings);
  const guidance = effectiveClusterGuidance(settings);
  if (candidate.provider && candidate.provider !== provider) return false;
  if (candidate.model && candidate.model !== model) return false;
  if (Object.prototype.hasOwnProperty.call(candidate, "guidance") && candidate.guidance !== guidance) return false;
  try {
    const parsed = JSON.parse(candidate.signature || "{}");
    if (parsed.provider && parsed.provider !== provider) return false;
    if (parsed.model && parsed.model !== model) return false;
    if (Object.prototype.hasOwnProperty.call(parsed, "guidance") && parsed.guidance !== guidance) return false;
  } catch {}
  return true;
}

function sameTabIdSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const set = new Set(a.map((id) => Number(id)).filter((id) => Number.isInteger(id)));
  if (set.size !== b.length) return false;
  return b.every((id) => set.has(Number(id)));
}

function tabIdsFromPlan(candidate) {
  if (Array.isArray(candidate?.tabIds)) return candidate.tabIds.map((id) => Number(id)).filter((id) => Number.isInteger(id));
  const ids = [];
  for (const group of candidate?.groups || []) {
    for (const id of group?.tabIds || []) {
      const n = Number(id);
      if (Number.isInteger(n)) ids.push(n);
    }
  }
  return ids;
}

function alignedLabelsFromPlan(candidate, items) {
  const labelById = {};
  if (candidate?.labelByTabId && typeof candidate.labelByTabId === "object") {
    for (const [id, label] of Object.entries(candidate.labelByTabId)) {
      const clean = cleanLabel(label);
      if (clean) labelById[Number(id)] = clean;
    }
  }
  for (const group of candidate?.groups || []) {
    const label = cleanLabel(group?.name);
    if (!label) continue;
    for (const id of group?.tabIds || []) {
      const n = Number(id);
      if (Number.isInteger(n) && !labelById[n]) labelById[n] = label;
    }
  }
  const aligned = items.map((item) => labelById[Number(item.id)] || "");
  if (aligned.filter(Boolean).length) return aligned;
  const storedIds = Array.isArray(candidate?.tabIds) ? candidate.tabIds.map((id) => Number(id)) : [];
  const currentIds = items.map((item) => Number(item.id));
  const sameOrder = storedIds.length === currentIds.length && storedIds.every((id, index) => id === currentIds[index]);
  if (sameOrder && Array.isArray(candidate?.labels) && candidate.labels.length === items.length) return candidate.labels;
  return [];
}

function normalizeStoredAiPlan(candidate, windowId, items, settings, signature) {
  if (!candidate || !Array.isArray(candidate.groups) || !planSettingsMatch(candidate, settings)) return null;
  if (candidate.windowId !== undefined && Number(candidate.windowId) !== Number(windowId)) return null;
  if (candidate.signature === signature) {
    if (!Array.isArray(candidate.labels) || candidate.labels.length !== items.length) return null;
    return candidate;
  }
  const currentIds = items.map((item) => Number(item.id));
  if (!sameTabIdSet(tabIdsFromPlan(candidate), currentIds)) return null;
  const labels = alignedLabelsFromPlan(candidate, items);
  if (!labels.length || labels.length !== items.length) return null;
  return { ...candidate, labels, tabs: items.length, softMatched: true };
}

async function getStoredAiPlan(windowId, items, settings) {
  const { lastAiClusterPlan } = await chrome.storage.local.get("lastAiClusterPlan");
  const plans = await getAiPlanCache();
  const cached = plans[String(windowId)];
  const signature = planSignature(windowId, items, settings);
  for (const candidate of [cached, lastAiClusterPlan]) {
    const plan = normalizeStoredAiPlan(candidate, windowId, items, settings, signature);
    if (!plan) continue;
    if (plan.softMatched) {
      await addDebugLog("ai-plan-soft-cache-hit", {
        windowId,
        tabs: items.length,
        planTabs: candidate.tabs,
        groups: Array.isArray(candidate.groups) ? candidate.groups.length : 0,
      });
    }
    return plan;
  }
  return null;
}

async function waitForStoredAiPlan(windowId, items, settings) {
  if (!precomputePlanPromise || precomputeKey !== planSignature(windowId, items, settings)) return null;
  await addDebugLog("ai-plan-wait", { tabs: items.length });
  await setAiTaskStatus({
    active: true,
    phase: "waiting",
    message: `Waiting for AI plan (${items.length} tabs)`,
    progress: 0.7,
    tabs: items.length,
  });
  await precomputePlanPromise.catch(() => null);
  return getStoredAiPlan(windowId, items, settings);
}

async function storeAiPlan(windowId, items, groups, labels, settings, durationMs, opts = {}) {
  const plans = await getAiPlanCache();
  const at = Date.now();
  const plan = {
    id: `${windowId}-${at}-${Math.random().toString(36).slice(2, 8)}`,
    at,
    durationMs,
    windowId,
    signature: planSignature(windowId, items, settings),
    provider: settings.ai.provider,
    model: currentAiModel(settings),
    guidance: effectiveClusterGuidance(settings),
    tabIds: items.map((item) => item.id),
    labelByTabId: Object.fromEntries(items.map((item, index) => [item.id, labels[index] || ""])),
    groups,
    labels,
    tabs: items.length,
    partial: !!opts.partial,
    partialChunk: opts.partialChunk || 0,
    partialChunks: opts.partialChunks || 0,
    readyToApply: labels.filter(Boolean).length > 0,
    categories: Array.isArray(opts.categories) ? opts.categories.slice(0, 12) : undefined,
  };
  const key = String(windowId);
  const nextPlans = { ...plans, [key]: plan };
  const oldestKeys = Object.entries(nextPlans)
    .sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0))
    .slice(AI_PLAN_CACHE_LIMIT)
    .map(([oldKey]) => oldKey);
  oldestKeys.forEach((oldKey) => delete nextPlans[oldKey]);
  await chrome.storage.local.set({ lastAiClusterPlan: plan, aiClusterPlans: nextPlans });
  await addDebugLog(plan.partial ? "ai-plan-partial-ready" : "ai-plan-ready", {
    windowId,
    tabs: items.length,
    groups: groups.length,
    labels: labels.filter(Boolean).length,
    durationMs,
    provider: plan.provider,
    model: plan.model,
    partial: plan.partial,
    partialChunk: plan.partialChunk,
    partialChunks: plan.partialChunks,
  });
  if (!plan.partial) suppressAiPrecompute(15000, "plan-ready");
  return plan;
}

function scheduleAiPrecompute(reason = "scheduled") {
  if (reason === "tab-updated" && isAutoPrecomputeSuppressed()) {
    maybeLogSuppressedPrecompute(reason);
    return;
  }
  clearTimeout(precomputeTimer);
  precomputeTimer = setTimeout(() => {
    precomputeTimer = null;
    if (precomputePlanPromise) {
      precomputePendingReason = reason;
      return;
    }
    precomputePlanPromise = precomputeAiPlan(reason)
      .catch((e) => addDebugLog("ai-plan-error", { reason, error: e?.message || String(e) }))
      .finally(() => {
        precomputePlanPromise = null;
        if (precomputePendingReason) {
          const nextReason = precomputePendingReason;
          precomputePendingReason = "";
          scheduleAiPrecompute(nextReason);
        }
      });
  }, 750);
}

async function canShowPrecomputeStatus(reason) {
  if (reason === "manual-options-button") return true;
  try {
    const { aiTaskStatus } = await chrome.storage.local.get("aiTaskStatus");
    const phase = aiTaskStatus?.phase || "";
    const active = !!aiTaskStatus?.active;
    const recentlyFinished = aiTaskStatus?.updatedAt && Date.now() - aiTaskStatus.updatedAt < 10 * 60 * 1000;
    const foregroundPhases = new Set([
      "diagnose",
      "diagnose-apply",
      "organize",
      "interim",
      "applying",
      "window-queue",
      "applied",
      "diagnosed",
      "stale",
      "error",
    ]);
    if (active && foregroundPhases.has(phase)) return false;
    if (!active && recentlyFinished && foregroundPhases.has(phase)) return false;
  } catch {}
  return true;
}

async function precomputeAiPlan(reason, targetWindowId = null, opts = {}) {
  const settings = await getSettings();
  if (!settings.enabled || !settings.ai.enabled) return;
  const status = await getAiStatus();
  const aiReady =
    settings.ai.provider === "cloud"
      ? !!settings.ai.cloud.apiKey
      : status.state === "ready" && status.model === settings.ai.localModel;
  if (!aiReady) return;

  const windowId = targetWindowId ?? (await focusedWindowId());
  const tabs = (await chrome.tabs.query({ windowId })).filter((t) => !t.pinned && /^https?:/.test(t.url || ""));
  if (!tabs.length) return;
  const items = tabsToPromptItems(tabs);
  const key = planSignature(windowId, items, settings);
  const forceRun = reason === "manual-options-button";
  const storedPlan = !forceRun ? await getStoredAiPlan(windowId, items, settings) : null;
  if (storedPlan) {
    await addDebugLog("ai-plan-cache-hit", {
      reason,
      windowId,
      tabs: storedPlan.tabs,
      ageMs: Date.now() - storedPlan.at,
      partial: !!storedPlan.partial,
    });
    await setAiTaskStatus({
      active: false,
      phase: storedPlan.partial ? "partial-ready" : "ready",
      message: `${storedPlan.partial ? "Partial" : "Cached"} AI plan ready (${storedPlan.groups?.length || 0} groups, ${(storedPlan.labels || []).filter(Boolean).length}/${items.length} tabs)`,
      progress: 1,
      durationMs: storedPlan.durationMs || 0,
      groups: storedPlan.groups?.length || 0,
      labels: (storedPlan.labels || []).filter(Boolean).length,
      tabs: items.length,
      partial: !!storedPlan.partial,
      readyToApply: (storedPlan.labels || []).filter(Boolean).length > 0,
    });
    return storedPlan;
  }
  if (!forceRun && precomputeKey === key) return;
  precomputeKey = key;
  const startedAt = Date.now();
  const stopGeneration = currentAiStopGeneration();
  const runId = makeClusterRunId(reason);
  let showStatus = Object.prototype.hasOwnProperty.call(opts, "showStatus")
    ? !!opts.showStatus
    : await canShowPrecomputeStatus(reason);
  await addDebugLog("ai-plan-start", { reason, windowId, tabs: items.length, provider: settings.ai.provider });
  if (showStatus) {
    await setAiTaskStatus({
      active: true,
      phase: "precompute",
      message: `Running clustering prompt for window ${windowId} (${items.length} tabs)`,
      progress: 0.2,
      reason,
      provider: settings.ai.provider,
      model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
      windowId,
      tabs: items.length,
      runId,
    });
  }
  try {
    const guidance = effectiveClusterGuidance(settings);
    const aiPlan = settings.ai.provider === "cloud"
      ? await clusterCloudPlan(items, settings.ai.cloud, guidance)
      : await clusterLocalPlan(items, guidance, {
          runId,
          context: {
            windowId,
            items,
            tabs,
            settings,
            startedAt,
            phase: "precompute",
            allowPartialPlan: true,
            applyPartial: false,
            stopGeneration,
          },
        });
    if (aiWorkStopped(stopGeneration)) {
      await addDebugLog("ai-plan-stopped", { reason, windowId, tabs: items.length });
      return null;
    }
    let { groups, labels } = aiPlan;
    let usedRuleFallback = false;
    if (!labels.filter(Boolean).length) {
      const fallback = ruleFallbackPlan(items, settings);
      groups = fallback.groups;
      labels = fallback.labels;
      usedRuleFallback = labels.filter(Boolean).length > 0;
      if (usedRuleFallback) {
        await addDebugLog("ai-plan-rules-fallback", {
          windowId,
          tabs: items.length,
          groups: groups.length,
          parser: aiPlan.parser || "",
          raw: String(aiPlan.raw || "").slice(0, 800),
        });
      }
    }
    if (!labels.filter(Boolean).length) {
      await clearStoredAiPlans(windowId);
      await addDebugLog("ai-plan-empty", {
        windowId,
        tabs: items.length,
        parser: aiPlan.parser || "",
        raw: String(aiPlan.raw || "").slice(0, 800),
      });
      showStatus = showStatus && (await canShowPrecomputeStatus(reason));
      if (showStatus) {
        await setAiTaskStatus({
          active: false,
          phase: "empty",
          message: `AI returned no parseable group plan for window ${windowId}`,
          progress: 1,
          durationMs: Date.now() - startedAt,
          groups: 0,
          labels: 0,
          tabs: items.length,
        });
      }
      return null;
    }
    const dominant = usedRuleFallback || directClusterLabelFromGuidance(guidance)
      ? null
      : dominantAiPlanWarning(labels, items.length);
    if (dominant) {
      await addDebugLog("ai-plan-dominant-warning", { ...dominant, windowId, reason });
    }
    const plan = await storeAiPlan(windowId, items, groups, labels, settings, Date.now() - startedAt);
    showStatus = showStatus && (await canShowPrecomputeStatus(reason));
    if (showStatus) {
      await setAiTaskStatus({
        active: false,
        phase: "ready",
        message: `${usedRuleFallback ? "Prompt profile" : "AI"} plan ready (${groups.length} groups, ${labels.filter(Boolean).length}/${items.length} tabs)`,
        progress: 1,
        durationMs: Date.now() - startedAt,
        groups: groups.length,
        labels: labels.filter(Boolean).length,
        partial: false,
      });
    }
    return plan;
  } finally {
    precomputeKey = "";
  }
}

async function precomputeOtherWindowPlans(primaryWindowId) {
  const startedAt = Date.now();
  const stopGeneration = currentAiStopGeneration();
  const windowIds = (await normalWindowIdsPrimaryFirst(primaryWindowId)).filter((id) => id !== primaryWindowId);
  const results = [];
  await addDebugLog("ai-cache-other-windows-start", { primaryWindowId, windows: windowIds.length });
  if (!windowIds.length) return { windowsProcessed: 0, cachedWindows: 0, tabs: 0, durationMs: 0 };
  for (let i = 0; i < windowIds.length; i++) {
    if (aiWorkStopped(stopGeneration)) {
      await addDebugLog("ai-cache-other-windows-stopped", {
        primaryWindowId,
        processed: i,
        totalWindows: windowIds.length,
      });
      break;
    }
    const windowId = windowIds[i];
    await setAiTaskStatus({
      active: true,
      phase: "precompute",
      message: `Caching AI plan for other window ${i + 1}/${windowIds.length} (window ${windowId})`,
      progress: 0.74 + Math.min(0.2, (i / Math.max(1, windowIds.length)) * 0.2),
      windowId,
      windowsProcessed: i,
      totalWindows: windowIds.length,
    });
    const plan = await precomputeAiPlan("cache-other-window", windowId, { showStatus: false });
    if (plan) {
      results.push(plan);
      await addDebugLog("ai-cache-other-window-ready", {
        windowId,
        tabs: plan.tabs,
        groups: Array.isArray(plan.groups) ? plan.groups.length : 0,
        labels: Array.isArray(plan.labels) ? plan.labels.filter(Boolean).length : 0,
      });
    }
  }
  const summary = {
    windowsProcessed: windowIds.length,
    cachedWindows: results.length,
    tabs: results.reduce((sum, plan) => sum + (Number(plan.tabs) || 0), 0),
    durationMs: Date.now() - startedAt,
  };
  await addDebugLog("ai-cache-other-windows-complete", summary);
  return summary;
}

// Some user prompts are concrete commands rather than model guidance. Handle the
// common "put/group all tabs under/called/named X" case deterministically so it
// works even when the local model is not loaded.
function directClusterLabelFromGuidance(guidance) {
  const text = String(guidance || "").trim();
  if (!text) return null;
  const patterns = [
    /\b(?:put|group|place|move)\s+(?:all\s+)?(?:tabs?|everything)\s+(?:under|into|in|to)\s+(?:a\s+)?(?:tab\s+)?group\s+(?:called|named)?\s*["']?([^"'\n.]+)["']?/i,
    /\b(?:put|group|place|move)\s+(?:all\s+)?(?:tabs?|everything)\s+(?:as|under|into|to)\s*["']?([^"'\n.]+)["']?/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const label = cleanLabel(match?.[1]);
    if (label) return label;
  }
  return null;
}

async function loadLocalModel(modelId) {
  await clearStoredAiPlans();
  precomputeKey = "";
  await addDebugLog("model-load-requested", { model: modelId });
  await setAiStatus({ state: "loading", progress: 0, message: "Starting…", model: modelId });
  await ensureOffscreen();
  await sendToOffscreen({ type: "ai-load", model: modelId });
}

async function unloadLocalModel() {
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
  await setAiStatus({ state: "idle", progress: 0, message: "", model: "" });
}

// ---------------- grouping core ----------------
async function handleNewTab(tab) {
  const settings = await getSettings();
  if (!settings.enabled || !settings.instantGroup || tab.pinned || tab.groupId !== -1) return;
  // A brand-new / blank / internal tab goes straight into the System group.
  // Real web pages are grouped by category once they finish loading (placeTab).
  if (isSystemUrl(tab.pendingUrl || tab.url || "")) {
    await groupIntoSystem(tab, settings);
  }
}

// Put a browser-internal tab into the single shared "System" group.
async function groupIntoSystem(tab, settings, attempt = 0) {
  settings = settings || (await getSettings());
  if (!settings.enabled || tab.pinned) return;
  try {
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
    const sys = groups.find((g) => (g.title || "").toLowerCase() === "system");
    const groupId = sys ? await groupTabs([tab.id], sys.id) : await groupTabs([tab.id]);
    if (groupId == null) throw new Error("group failed");
    await chrome.tabGroups.update(groupId, { title: SYSTEM_TITLE, color: "grey" });
    try { await chrome.tabGroups.move(groupId, { index: -1 }); } catch {}
    // focus standalone-opened new tabs (Ctrl+T / "+"), leave background opens alone
    if (!tab.openerTabId) {
      try { await chrome.tabs.update(tab.id, { active: true }); } catch {}
    }
    await applyFocusAndOrder(tab.windowId, settings);
  } catch (e) {
    if (attempt < 2) {
      setTimeout(() => {
        chrome.tabs.get(tab.id)
          .then((t) => groupIntoSystem(t, settings, attempt + 1))
          .catch(() => {});
      }, 150);
    }
  }
}

// labelMode: "auto" | "domain" | "ai".  opts.manual = full re-organize ("Group My
// Tabs"); automatic calls leave tabs that already live in a real group untouched.
async function placeTab(tab, settings, labelMode = "auto", opts = {}) {
  settings = settings || (await getSettings());
  if (!settings.enabled || !settings.autoGroup || tab.pinned) return;
  if (!/^https?:/.test(tab.url || "")) return;

  const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
  const cur = tab.groupId !== -1 ? groups.find((g) => g.id === tab.groupId) : null;
  const curTitle = (cur?.title || "").toLowerCase();
  const shared = curTitle === "system" || curTitle === "duplicates";
  const transient = tab.groupId === -1 || shared;

  // Automatic placement must NOT pull a tab out of a real group the user put it in
  // (e.g. opening "+" inside a group). Only loose tabs and the transient
  // System/Duplicates groups get auto-organized. Manual "Group My Tabs" does all.
  if (!opts.manual && !transient) return;

  const forceAI =
    !!opts.manual &&
    (labelMode === "ai" ||
      (labelMode === "auto" && settings.organizeMethod === "prediction" && settings.ai.enabled));
  const domainOnly = labelMode === "domain";

  const label = await resolveLabel(tab.url, tab.title, settings, { forceAI, domainOnly, manual: !!opts.manual });
  if (!label) return;
  if (curTitle === label.toLowerCase()) return; // already in the correct group

  const color = colorForLabel(label);
  const target = label.toLowerCase();
  const match = groups.find((g) => (g.title || "").toLowerCase() === target && g.id !== tab.groupId);

  try {
    if (match) {
      // merge this tab into the existing category group
      await groupTabs([tab.id], match.id);
      await chrome.tabGroups.update(match.id, { color });
    } else if (tab.groupId !== -1) {
      const siblings = await chrome.tabs.query({ groupId: tab.groupId });
      if (!shared && siblings.length === 1) {
        // tab sits alone in its own group — just (re)name it
        await chrome.tabGroups.update(tab.groupId, { title: label, color });
      } else {
        // tab is leaving System/Duplicates or a multi-tab group — move it out
        const groupId = await groupTabs([tab.id]);
        if (groupId != null) await chrome.tabGroups.update(groupId, { title: label, color });
      }
    } else {
      const groupId = await groupTabs([tab.id]);
      if (groupId != null) await chrome.tabGroups.update(groupId, { title: label, color });
    }
  } catch {}

  await applyFocusAndOrder(tab.windowId, settings);
}

// chrome.tabs.group occasionally throws under bulk load (tab busy/moving), which
// would leave the tab loose. Retry once before giving up.
async function groupTabs(tabIds, groupId) {
  const ids = tabIds.filter((id) => Number.isInteger(id));
  if (!ids.length) return null;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const opts = groupId !== undefined && groupId !== null
        ? { tabIds: ids, groupId }
        : { tabIds: ids };
      return await chrome.tabs.group(opts);
    } catch (e) {
      lastError = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
    }
  }
  throw new Error(lastError?.message || `Unable to group ${ids.length} tab(s)`);
}

// A label from the user's OWN rules (custom keyword or CIDR) — these always win
// over AI clustering so the user keeps deterministic control.
function userRuleLabel(url, settings) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    const hay = (u.hostname + u.pathname).toLowerCase();
    for (const [needle, label] of Object.entries(settings.customRules || {})) {
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && classifyIp(host, { [needle]: label })) return label;
      if (needle && hay.includes(String(needle).toLowerCase())) return label;
    }
    return null;
  } catch {
    return null;
  }
}

async function assignTabToGroup(tab, label, windowId, opts = {}) {
  const color = colorForLabel(label);
  const groups = await chrome.tabGroups.query({ windowId });
  const match = groups.find((g) => (g.title || "").toLowerCase() === label.toLowerCase());
  if (match && match.id === tab.groupId) return; // already in the right group
  try {
    if (match) {
      await groupTabs([tab.id], match.id);
      await chrome.tabGroups.update(match.id, { color });
    } else {
      const gid = await groupTabs([tab.id]);
      if (gid != null) await chrome.tabGroups.update(gid, { title: label, color });
    }
    if (opts.cache !== false) await cacheSet(domainOf(tab.url), label);
  } catch {}
}

async function countGroupedTabs(tabs, windowId) {
  let groupedTabs = 0;
  const groupIds = new Set();
  for (const tab of tabs) {
    try {
      const fresh = await chrome.tabs.get(tab.id);
      if (fresh.groupId !== -1) {
        groupedTabs++;
        groupIds.add(fresh.groupId);
      }
    } catch {}
  }
  const groups = await chrome.tabGroups.query({ windowId });
  const actualGroups = groups.filter((g) => groupIds.has(g.id)).length;
  return { groupedTabs, actualGroups };
}

async function moveLabeledTabsOneByOne(labelTabs, label, color, windowId) {
  let groupId = null;
  let ops = 0;
  const errors = [];
  try {
    const groups = await chrome.tabGroups.query({ windowId });
    const match = groups.find((g) => (g.title || "").toLowerCase() === label.toLowerCase());
    if (match) groupId = match.id;
  } catch (e) {
    errors.push(`query groups: ${e?.message || String(e)}`);
  }

  for (const tab of labelTabs) {
    try {
      const fresh = await chrome.tabs.get(tab.id);
      if (fresh.groupId === groupId && groupId !== null) continue;
      groupId = await groupTabs([fresh.id], groupId);
      if (groupId === null || groupId === undefined) throw new Error("No group id returned");
      await chrome.tabGroups.update(groupId, { title: label, color });
      ops++;
      await new Promise((r) => setTimeout(r, 40));
    } catch (e) {
      errors.push(`${domainOf(tab.url) || tab.id}: ${e?.message || String(e)}`);
    }
  }
  return { ops, errors };
}

async function assignClusterLabelsToTabs(tabs, labels, settings, windowId, opts = {}) {
  suppressAiPrecompute(30000, opts.logType || "assign-cluster-labels");
  const stopGeneration = Object.prototype.hasOwnProperty.call(opts, "stopGeneration")
    ? opts.stopGeneration
    : currentAiStopGeneration();
  const directLabel = opts.directLabel || null;
  const fallbackToSite = opts.fallbackToSite !== false;
  const cacheLabels = opts.cacheLabels !== false;
  const logType = opts.logType || "cluster-assign";
  const byLabel = new Map();
  for (let i = 0; i < tabs.length; i++) {
    // A direct "all tabs under X" prompt wins for this manual run. Otherwise,
    // user rules win; then the AI cluster; then the site name as a last resort.
    const label = cleanLabel(
      directLabel ||
      userRuleLabel(tabs[i].url, settings) ||
      labels?.[i] ||
      (fallbackToSite ? siteNameFromUrl(tabs[i].url) : null)
    );
    if (label) {
      const key = label.toLowerCase();
      if (!byLabel.has(key)) byLabel.set(key, { label, tabs: [] });
      byLabel.get(key).tabs.push(tabs[i]);
    }
  }

  let groupOps = 0;
  const groupErrors = [];
  const totalGroups = byLabel.size;
  let appliedTabs = 0;
  let appliedGroups = 0;
  for (const { label, tabs: labelTabs } of byLabel.values()) {
    if (aiWorkStopped(stopGeneration)) {
      const actual = await countGroupedTabs(tabs, windowId);
      const stats = {
        tabs: tabs.length,
        groups: byLabel.size,
        aiLabels: (labels || []).filter(Boolean).length,
        groupOps,
        groupErrors,
        ...actual,
        stopped: true,
      };
      await addDebugLog(`${logType}-stopped`, stats);
      return stats;
    }
    const color = colorForLabel(label);
    const tabIds = labelTabs.map((t) => t.id).filter((id) => Number.isInteger(id));
    if (!tabIds.length) continue;
    if (opts.progressStatus) {
      await setAiTaskStatus({
        active: true,
        phase: opts.progressStatus.phase || "applying",
        message: `Applying "${label}" (${appliedGroups + 1}/${totalGroups} groups)`,
        progress: Math.min(0.98, (opts.progressStatus.start ?? 0.55) + ((appliedGroups / Math.max(1, totalGroups)) * ((opts.progressStatus.end ?? 0.95) - (opts.progressStatus.start ?? 0.55)))),
        groups: appliedGroups,
        totalGroups,
        appliedTabs,
        tabs: tabs.length,
        labels: (labels || []).filter(Boolean).length,
      });
    }
    try {
      const groups = await chrome.tabGroups.query({ windowId });
      const match = groups.find((g) => (g.title || "").toLowerCase() === label.toLowerCase());
      const groupId = await groupTabs(tabIds, match?.id);
      if (groupId !== null && groupId !== undefined) {
        await chrome.tabGroups.update(groupId, { title: label, color });
        groupOps++;
      }
    } catch (e) {
      groupErrors.push(`${label} batch: ${e?.message || String(e)}`);
      const fallback = await moveLabeledTabsOneByOne(labelTabs, label, color, windowId);
      groupOps += fallback.ops;
      groupErrors.push(...fallback.errors.map((msg) => `${label}: ${msg}`));
    }
    if (!directLabel && cacheLabels) {
      for (const tab of labelTabs) await cacheSet(domainOf(tab.url), label);
    }
    appliedTabs += tabIds.length;
    appliedGroups++;
    if (opts.progressStatus) {
      await setAiTaskStatus({
        active: true,
        phase: opts.progressStatus.phase || "applying",
        message: `Applied "${label}" (${appliedGroups}/${totalGroups} groups)`,
        progress: Math.min(0.99, (opts.progressStatus.start ?? 0.55) + ((appliedGroups / Math.max(1, totalGroups)) * ((opts.progressStatus.end ?? 0.95) - (opts.progressStatus.start ?? 0.55)))),
        groups: appliedGroups,
        totalGroups,
        appliedTabs,
        tabs: tabs.length,
        labels: (labels || []).filter(Boolean).length,
      });
    }
  }
  await new Promise((r) => setTimeout(r, 150));
  let actual = await countGroupedTabs(tabs, windowId);
  if (actual.groupedTabs < tabs.length) {
    for (const { label, tabs: labelTabs } of byLabel.values()) {
      const loose = [];
      for (const tab of labelTabs) {
        try {
          const fresh = await chrome.tabs.get(tab.id);
          if (fresh.groupId === -1) loose.push(tab);
        } catch {}
      }
      if (!loose.length) continue;
      const fallback = await moveLabeledTabsOneByOne(loose, label, colorForLabel(label), windowId);
      groupOps += fallback.ops;
      groupErrors.push(...fallback.errors.map((msg) => `${label} verify: ${msg}`));
    }
    await new Promise((r) => setTimeout(r, 150));
    actual = await countGroupedTabs(tabs, windowId);
  }
  const stats = {
    tabs: tabs.length,
    groups: byLabel.size,
    aiLabels: (labels || []).filter(Boolean).length,
    groupOps,
    groupErrors,
    ...actual,
  };
  await addDebugLog(logType, stats);
  return stats;
}

async function fastInterimLabels(tabs, settings) {
  const cache = await getCache();
  return tabs.map((tab) => {
    const domain = domainOf(tab.url);
    const rule = userRuleLabel(tab.url, settings);
    if (rule) return rule;
    if (domain && cache[domain]) return cleanLabel(cache[domain]) || cache[domain];
    const h = heuristicCategory(tab.url, settings.customRules, {});
    return h?.label || null;
  });
}

// Holistic AI organize: send every web tab to the model at once and let it sort
// them into a few broad workspaces (this is what makes the result look like a
// human-curated set of groups instead of one-group-per-site).
async function aiClusterOrganize(windowId, settings, runGeneration) {
  const startedAt = Date.now();
  const stopGeneration = currentAiStopGeneration();
  const all = await chrome.tabs.query({ windowId });
  for (const t of all) {
    if (!t.pinned && isSystemUrl(t.url || "")) await groupIntoSystem(t, settings);
  }
  const webTabs = all.filter((t) => !t.pinned && /^https?:/.test(t.url || ""));
  if (!webTabs.length) return;

  const items = tabsToPromptItems(webTabs);
  const guidance = effectiveClusterGuidance(settings);
  const directLabel = directClusterLabelFromGuidance(guidance);
  const status = await getAiStatus();
  const canUseModel =
    settings.ai.provider === "cloud"
      ? !!settings.ai.cloud.apiKey
      : status.state === "ready" && status.model === settings.ai.localModel;
  const useDirectFallback = !!directLabel && !canUseModel;
  await addDebugLog("ai-organize-start", {
    tabs: webTabs.length,
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
    customPrompt: !!guidance.trim(),
    directFallback: useDirectFallback,
    clusterMode: "group-plan",
  });
  await setAiTaskStatus({
    active: true,
    phase: "organize",
    message: `Asking the model for a group plan in window ${windowId} (${webTabs.length} tabs)`,
    progress: 0.35,
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
    windowId,
    tabs: webTabs.length,
  });
  let interimStats = null;
  if (!useDirectFallback) {
    try {
      const interimLabels = await fastInterimLabels(webTabs, settings);
      interimStats = await assignClusterLabelsToTabs(webTabs, interimLabels, settings, windowId, {
        cacheLabels: false,
        logType: "cluster-assign-interim",
        progressStatus: {
          phase: "interim",
          start: 0.05,
          end: 0.25,
        },
        stopGeneration,
      });
      await orderGroups(windowId, settings.organizeMethod);
      await applyFocusAndOrder(windowId, settings);
    } catch (e) {
      await addDebugLog("cluster-assign-interim-error", { error: e?.message || String(e) });
    }
    await setAiTaskStatus({
      active: true,
      phase: "organize",
      message: `Asking the model for a group plan in window ${windowId} (${webTabs.length} tabs)`,
      progress: 0.35,
      provider: settings.ai.provider,
      model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
      windowId,
      tabs: webTabs.length,
    });
  }
  let labels;
  let planGroups = [];
  let aiError = "";
  let usedRuleFallback = false;
  try {
    if (useDirectFallback) {
      planGroups = directGroupPlan(items, directLabel);
      labels = labelsFromGroupPlan(items, planGroups);
    } else {
      const plan = (await getStoredAiPlan(windowId, items, settings)) || (await waitForStoredAiPlan(windowId, items, settings));
      if (plan) {
        labels = plan.labels;
        planGroups = plan.groups || [];
        await setAiTaskStatus({
          active: true,
          phase: "applying",
          message: `Applying stored AI plan in window ${windowId} (${plan.labels.filter(Boolean).length}/${webTabs.length} tabs)`,
          progress: 0.58,
          windowId,
          groups: planGroups.length,
          labels: plan.labels.filter(Boolean).length,
          tabs: webTabs.length,
        });
        await addDebugLog("ai-plan-used", {
          windowId,
          tabs: plan.tabs,
          groups: planGroups.length,
          ageMs: Date.now() - plan.at,
          durationMs: plan.durationMs,
        });
      } else {
        const runId = makeClusterRunId("organize");
        const aiPlan = settings.ai.provider === "cloud"
          ? await clusterCloudPlan(items, settings.ai.cloud, guidance)
          : await clusterLocalPlan(items, guidance, {
              runId,
              context: {
                windowId,
                items,
                tabs: webTabs,
                settings,
                startedAt,
                phase: "organize",
                allowPartialPlan: true,
                applyPartial: true,
                stopGeneration,
              },
            });
        planGroups = aiPlan.groups;
        labels = aiPlan.labels;
        if (!labels.filter(Boolean).length) {
          const fallback = ruleFallbackPlan(items, settings);
          planGroups = fallback.groups;
          labels = fallback.labels;
          usedRuleFallback = labels.filter(Boolean).length > 0;
          if (usedRuleFallback) {
            await addDebugLog("ai-organize-rules-fallback", {
              tabs: items.length,
              groups: planGroups.length,
              parser: aiPlan.parser || "",
              raw: String(aiPlan.raw || "").slice(0, 800),
            });
          }
        }
        const dominant = usedRuleFallback || directLabel ? null : dominantAiPlanWarning(labels, items.length);
        if (dominant) {
          await addDebugLog("ai-plan-dominant-warning", { ...dominant, windowId, phase: "organize-generated" });
        }
        await storeAiPlan(windowId, items, planGroups, labels, settings, Date.now() - startedAt);
      }
    }
  } catch (error) {
    aiError = error?.message || String(error || "AI clustering failed");
    const fallback = ruleFallbackPlan(items, settings);
    planGroups = fallback.groups;
    labels = fallback.labels;
    usedRuleFallback = labels.filter(Boolean).length > 0;
    if (usedRuleFallback) {
      await addDebugLog("ai-organize-error-rules-fallback", {
        tabs: items.length,
        groups: planGroups.length,
        error: aiError,
      });
    } else {
      labels = items.map(() => null);
      planGroups = [];
    }
  }

  if (aiWorkStopped(stopGeneration)) {
    await addDebugLog("ai-organize-stopped", {
      windowId,
      tabs: webTabs.length,
      groups: planGroups.length,
      labels: (labels || []).filter(Boolean).length,
    });
    return {
      tabs: webTabs.length,
      groups: interimStats?.groups || 0,
      aiLabels: (labels || []).filter(Boolean).length,
      aiGroups: planGroups.length,
      groupedTabs: interimStats?.groupedTabs || 0,
      actualGroups: interimStats?.actualGroups || 0,
      groupOps: interimStats?.groupOps || 0,
      groupErrors: [],
      aiError: "AI work stopped by user",
      durationMs: Date.now() - startedAt,
      stopped: true,
      usedPrompt: !!guidance.trim(),
    };
  }

  if (!labels.filter(Boolean).length) {
    aiError = aiError || "AI returned no parseable group labels.";
    await addDebugLog("ai-cluster-empty", { tabs: webTabs.length, guidance: !!guidance.trim() });
    await setAiTaskStatus({
      active: false,
      phase: "empty",
      message: aiError,
      progress: 1,
      durationMs: Date.now() - startedAt,
      labels: 0,
    });
    return {
      tabs: webTabs.length,
      groups: interimStats?.groups || 0,
      aiLabels: 0,
      aiGroups: 0,
      groupedTabs: interimStats?.groupedTabs || 0,
      actualGroups: interimStats?.actualGroups || 0,
      groupOps: interimStats?.groupOps || 0,
      groupErrors: [],
      aiError,
      durationMs: Date.now() - startedAt,
      interimGroupedTabs: interimStats?.groupedTabs || 0,
      interimGroups: interimStats?.actualGroups || 0,
      usedPrompt: !!guidance.trim(),
    };
  }

  const dominant = usedRuleFallback || directLabel ? null : dominantAiPlanWarning(labels, webTabs.length);
  if (dominant) {
    await addDebugLog("ai-plan-dominant-warning", { ...dominant, windowId, phase: "before-apply" });
  }

  if (runGeneration !== undefined && (await getTabMutationGeneration()) !== runGeneration) {
    await addDebugLog("ai-organize-stale-skip", {
      startedGeneration: runGeneration,
      currentGeneration: await getTabMutationGeneration(),
      tabs: webTabs.length,
      groups: planGroups.length,
      labels: labels.filter(Boolean).length,
    });
    await setAiTaskStatus({
      active: false,
      phase: "stale",
      message: "Skipped stale AI result because tabs changed",
      progress: 1,
      durationMs: Date.now() - startedAt,
      groups: planGroups.length,
      labels: labels.filter(Boolean).length,
    });
    return {
      tabs: webTabs.length,
      groups: interimStats?.groups || 0,
      aiLabels: labels.filter(Boolean).length,
      aiGroups: planGroups.length,
      groupedTabs: interimStats?.groupedTabs || 0,
      actualGroups: interimStats?.actualGroups || 0,
      groupOps: interimStats?.groupOps || 0,
      groupErrors: [],
      aiError,
      durationMs: Date.now() - startedAt,
      interimGroupedTabs: interimStats?.groupedTabs || 0,
      interimGroups: interimStats?.actualGroups || 0,
      stale: true,
      usedPrompt: !!guidance.trim(),
    };
  }

  const stats = await assignClusterLabelsToTabs(webTabs, labels, settings, windowId, {
    directLabel: useDirectFallback ? directLabel : undefined,
    fallbackToSite: false,
    logType: "cluster-assign-ai-plan",
    progressStatus: {
      phase: "applying",
      start: 0.62,
      end: 0.96,
    },
    stopGeneration,
  });
  await setAiTaskStatus({
    active: false,
    phase: "applied",
    message: `Applied ${planGroups.length || stats.groups} ${usedRuleFallback ? "prompt profile" : "AI"} groups (${labels.filter(Boolean).length}/${webTabs.length} tabs)`,
    progress: 1,
    durationMs: Date.now() - startedAt,
    groups: planGroups.length || stats.groups,
    appliedTabs: stats.groupedTabs,
    tabs: webTabs.length,
    labels: labels.filter(Boolean).length,
  });
  return {
    ...stats,
    aiGroups: planGroups.length || stats.groups,
    aiError,
    durationMs: Date.now() - startedAt,
    interimGroupedTabs: interimStats?.groupedTabs || 0,
    interimGroups: interimStats?.actualGroups || 0,
    usedRuleFallback,
    usedPrompt: !!guidance.trim(),
  };
}

async function normalWindowIdsPrimaryFirst(primaryWindowId) {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  const ids = windows.map((w) => w.id).filter((id) => Number.isInteger(id));
  return [
    primaryWindowId,
    ...ids.filter((id) => id !== primaryWindowId),
  ].filter((id, index, arr) => Number.isInteger(id) && arr.indexOf(id) === index);
}

function mergeAiWindowStats(results, startedAt) {
  const base = {
    tabs: 0,
    groups: 0,
    aiLabels: 0,
    aiGroups: 0,
    groupedTabs: 0,
    actualGroups: 0,
    groupOps: 0,
    groupErrors: [],
    aiError: "",
    durationMs: Date.now() - startedAt,
    interimGroupedTabs: 0,
    interimGroups: 0,
    usedRuleFallback: false,
    usedPrompt: false,
    windowsProcessed: results.length,
  };
  for (const result of results) {
    if (!result) continue;
    for (const key of ["tabs", "groups", "aiLabels", "aiGroups", "groupedTabs", "actualGroups", "groupOps", "interimGroupedTabs", "interimGroups"]) {
      base[key] += Number(result[key]) || 0;
    }
    if (Array.isArray(result.groupErrors)) base.groupErrors.push(...result.groupErrors);
    if (result.aiError) base.aiError = base.aiError ? `${base.aiError}; ${result.aiError}` : result.aiError;
    base.usedRuleFallback = base.usedRuleFallback || !!result.usedRuleFallback;
    base.usedPrompt = base.usedPrompt || !!result.usedPrompt;
  }
  return base;
}

async function aiClusterOrganizeAllWindows(primaryWindowId, settings, runGeneration, opts = {}) {
  clearTimeout(precomputeTimer);
  precomputeTimer = null;
  precomputePendingReason = "";
  const startedAt = Date.now();
  const stopGeneration = currentAiStopGeneration();
  const allWindowIds = await normalWindowIdsPrimaryFirst(primaryWindowId);
  const windowIds = opts.skipPrimary ? allWindowIds.filter((id) => id !== primaryWindowId) : allWindowIds;
  const results = [];
  await addDebugLog("ai-organize-all-windows-start", { primaryWindowId, windows: windowIds.length, skipPrimary: !!opts.skipPrimary });
  if (!windowIds.length) return mergeAiWindowStats([], startedAt);
  for (let i = 0; i < windowIds.length; i++) {
    if (aiWorkStopped(stopGeneration)) {
      await addDebugLog("ai-organize-all-windows-stopped", {
        processed: results.length,
        totalWindows: windowIds.length,
      });
      break;
    }
    const id = windowIds[i];
    await setAiTaskStatus({
      active: true,
      phase: "window-queue",
      message: `${opts.skipPrimary ? "AI grouping remaining window" : "AI grouping window"} ${i + 1}/${windowIds.length} (window ${id})`,
      progress: Math.min(0.98, i / Math.max(1, windowIds.length)),
      windowId: id,
      windowsProcessed: i,
      totalWindows: windowIds.length,
    });
    const result = await aiClusterOrganize(id, settings, runGeneration);
    if (result) results.push({ ...result, windowId: id });
    if (result?.stopped) break;
  }
  const merged = mergeAiWindowStats(results, startedAt);
  await setAiTaskStatus({
    active: false,
    phase: aiWorkStopped(stopGeneration) || results.some((result) => result?.stopped) ? "stopped" : "applied",
    message: aiWorkStopped(stopGeneration) || results.some((result) => result?.stopped)
      ? `AI stopped after ${results.length}/${windowIds.length} windows`
      : `AI grouped ${merged.groupedTabs}/${merged.tabs} tabs across ${windowIds.length} windows`,
    progress: 1,
    durationMs: merged.durationMs,
    groups: merged.actualGroups,
    appliedTabs: merged.groupedTabs,
    tabs: merged.tabs,
    labels: merged.aiLabels,
    windowsProcessed: windowIds.length,
    totalWindows: windowIds.length,
  });
  await addDebugLog("ai-organize-all-windows-complete", merged);
  return merged;
}

// opts.labelMode: "auto" | "domain" | "ai"
async function organizeWindow(windowId, opts = {}) {
  const settings = await getSettings();
  if (!settings.enabled) return;
  const labelMode = opts.labelMode || "auto";
  const runGeneration = await bumpTabMutationGeneration(`organize:${labelMode}`);
  await captureSnapshot(windowId);

  const wantAI = labelMode === "ai" || (labelMode === "auto" && settings.organizeMethod === "prediction");
  const directPromptLabel = directClusterLabelFromGuidance(effectiveClusterGuidance(settings));
  const status = await getAiStatus();
  const aiReady =
    settings.ai.enabled &&
    (settings.ai.provider === "cloud"
      ? !!settings.ai.cloud.apiKey
      : status.state === "ready" && status.model === settings.ai.localModel);

  let result = { usedAI: false, wantedAI: wantAI, aiReady };
  if (wantAI && (aiReady || directPromptLabel)) {
    const stats = await aiClusterOrganizeAllWindows(windowId, settings, runGeneration);
    result = { usedAI: aiReady, wantedAI: true, aiReady, ...stats };
  } else {
    const tabs = await chrome.tabs.query({ windowId });
    for (const tab of tabs) {
      if (tab.pinned) continue;
      if (/^https?:/.test(tab.url || "")) await placeTab(tab, settings, labelMode, { manual: true });
      else if (isSystemUrl(tab.url || "")) await groupIntoSystem(tab, settings);
    }
    // Second pass: catch any tab still loose (a first-attempt grouping failure).
    const stragglers = await chrome.tabs.query({ windowId });
    for (const tab of stragglers) {
      if (tab.pinned || tab.groupId !== -1) continue;
      if (/^https?:/.test(tab.url || "")) await placeTab(tab, settings, labelMode, { manual: true });
      else if (isSystemUrl(tab.url || "")) await groupIntoSystem(tab, settings);
    }
  }
  await orderGroups(windowId, settings.organizeMethod);
  await applyFocusAndOrder(windowId, settings);
  try { await chrome.storage.local.set({ lastOrganizeResult: { at: Date.now(), labelMode, ...result } }); } catch {}
  return result;
}

// Reorder groups according to the chosen Organization Method.
// Moving each group to the end in sequence leaves them in that left→right order.
async function orderGroups(windowId, method) {
  const groups = await chrome.tabGroups.query({ windowId });
  if (groups.length < 2) return;

  let ordered = null;
  if (method === "az") {
    ordered = [...groups].sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  } else if (method === "lastAccess") {
    const withTime = [];
    for (const g of groups) {
      const tabs = await chrome.tabs.query({ groupId: g.id });
      const t = tabs.reduce((m, x) => Math.max(m, x.lastAccessed || 0), 0);
      withTime.push({ g, t });
    }
    // oldest → newest, so the most recently used group sits at the end
    ordered = withTime.sort((a, b) => a.t - b.t).map((x) => x.g);
  }
  if (!ordered) return; // category / prediction keep their natural order

  for (const g of ordered) {
    try { await chrome.tabGroups.move(g.id, { index: -1 }); } catch {}
  }
}

// active group repositions + collapse the rest (respecting "Keep open")
async function applyFocusAndOrder(windowId, settings) {
  settings = settings || (await getSettings());
  if (!settings.enabled) return;
  const [active] = await chrome.tabs.query({ active: true, windowId });
  const activeGroupId = active ? active.groupId : -1;

  if (settings.moveActiveToEnd && activeGroupId !== -1) {
    const index = settings.repositionDirection === "start" ? 0 : -1;
    try { await chrome.tabGroups.move(activeGroupId, { index }); } catch {}
  }
  if (settings.focusMode) {
    const keep = new Set((settings.keepOpenTitles || []).map((t) => t.toLowerCase()));
    const groups = await chrome.tabGroups.query({ windowId });
    for (const g of groups) {
      const kept = g.title && keep.has(g.title.toLowerCase());
      const collapse = g.id !== activeGroupId && !kept;
      if (g.collapsed !== collapse) {
        try { await chrome.tabGroups.update(g.id, { collapsed: collapse }); } catch {}
      }
    }
  }
}

// ---------------- "Keep open" helpers ----------------
async function getActiveGroupInfo(windowId) {
  const [active] = await chrome.tabs.query({ active: true, windowId });
  if (!active || active.groupId === -1) return { title: null, kept: false };
  try {
    const g = await chrome.tabGroups.get(active.groupId);
    const settings = await getSettings();
    const kept = (settings.keepOpenTitles || []).some(
      (t) => t.toLowerCase() === (g.title || "").toLowerCase()
    );
    return { title: g.title || "Untitled", kept };
  } catch {
    return { title: null, kept: false };
  }
}

async function getPopupGroups(windowId) {
  const [groups, tabs] = await Promise.all([
    chrome.tabGroups.query({ windowId }),
    chrome.tabs.query({ windowId }),
  ]);
  const counts = new Map();
  const firstIndex = new Map();
  const active = tabs.find((tab) => tab.active);
  for (const tab of tabs) {
    if (tab.groupId === -1) continue;
    counts.set(tab.groupId, (counts.get(tab.groupId) || 0) + 1);
    firstIndex.set(tab.groupId, Math.min(firstIndex.get(tab.groupId) ?? tab.index, tab.index));
  }
  return groups
    .map((group) => ({
      id: group.id,
      title: group.title || "",
      color: group.color || "grey",
      collapsed: !!group.collapsed,
      tabCount: counts.get(group.id) || 0,
      active: active?.groupId === group.id,
      index: firstIndex.get(group.id) ?? 9999,
    }))
    .sort((a, b) => a.index - b.index || a.id - b.id);
}

async function updatePopupGroup(groupId, patch = {}) {
  if (!Number.isInteger(groupId)) throw new Error("No tab group selected.");
  const allowed = {};
  if (Object.prototype.hasOwnProperty.call(patch, "collapsed")) allowed.collapsed = !!patch.collapsed;
  if (Object.prototype.hasOwnProperty.call(patch, "title")) {
    const title = cleanLabel(patch.title);
    if (!title) throw new Error("Group name is empty.");
    allowed.title = title;
    allowed.color = colorForLabel(title);
  }
  if (!Object.keys(allowed).length) return { ok: true };
  await chrome.tabGroups.update(groupId, allowed);
  return { ok: true };
}

async function newTabInPopupGroup(windowId, groupId) {
  if (!Number.isInteger(groupId)) throw new Error("No tab group selected.");
  await chrome.tabGroups.update(groupId, { collapsed: false });
  const tab = await chrome.tabs.create({ windowId, active: true });
  await groupTabs([tab.id], groupId);
  await chrome.tabGroups.update(groupId, { collapsed: false });
  return { ok: true, tabId: tab.id };
}

async function toggleKeepOpen(windowId) {
  const info = await getActiveGroupInfo(windowId);
  if (!info.title) return info;
  const settings = await getSettings();
  let list = settings.keepOpenTitles || [];
  if (info.kept) list = list.filter((t) => t.toLowerCase() !== info.title.toLowerCase());
  else list = [...list, info.title];
  await saveSettings({ keepOpenTitles: list });
  await applyFocusAndOrder(windowId);
  return { title: info.title, kept: !info.kept };
}

async function ungroupAll(windowId) {
  await bumpTabMutationGeneration("ungroup-all");
  await captureSnapshot(windowId);
  const groups = await chrome.tabGroups.query({ windowId });
  for (const g of groups) {
    const tabs = await chrome.tabs.query({ groupId: g.id });
    try { await chrome.tabs.ungroup(tabs.map((t) => t.id)); } catch {}
  }
}

// ---------------- undo (one-level snapshot before a bulk action) ----------------
// Records which group each tab belonged to. Kept until the next bulk action
// replaces it, or the user undoes back to it.
async function captureSnapshot(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const groups = await chrome.tabGroups.query({ windowId });
  const gmap = new Map(groups.map((g) => [g.id, g]));
  const snap = tabs
    .filter((t) => !t.pinned)
    .map((t) => ({
      tabId: t.id,
      title: t.groupId !== -1 ? gmap.get(t.groupId)?.title ?? "" : null,
      color: t.groupId !== -1 ? gmap.get(t.groupId)?.color ?? "grey" : null,
    }));
  await chrome.storage.local.set({ lastSnapshot: { windowId, tabs: snap } });
}

async function hasSnapshot() {
  const { lastSnapshot } = await chrome.storage.local.get("lastSnapshot");
  return !!lastSnapshot;
}

async function restoreSnapshot() {
  const { lastSnapshot } = await chrome.storage.local.get("lastSnapshot");
  if (!lastSnapshot) return { ok: false };
  await bumpTabMutationGeneration("restore-snapshot");
  const { windowId, tabs } = lastSnapshot;
  const current = await chrome.tabs.query({ windowId });
  const existing = new Set(current.map((t) => t.id));

  // flatten everything first for a clean, exact restore
  const grouped = current.filter((t) => !t.pinned && t.groupId !== -1).map((t) => t.id);
  if (grouped.length) { try { await chrome.tabs.ungroup(grouped); } catch {} }

  // rebuild the previous groups by title
  const byTitle = new Map();
  for (const t of tabs) {
    if (!existing.has(t.tabId) || t.title === null) continue;
    if (!byTitle.has(t.title)) byTitle.set(t.title, { ids: [], color: t.color || "grey" });
    byTitle.get(t.title).ids.push(t.tabId);
  }
  for (const [title, { ids, color }] of byTitle) {
    try {
      const gid = await chrome.tabs.group({ tabIds: ids });
      await chrome.tabGroups.update(gid, { title, color });
    } catch {}
  }
  await chrome.storage.local.remove("lastSnapshot");
  await applyFocusAndOrder(windowId);
  return { ok: true };
}

// ---------------- duplicate tabs ----------------
const DUPLICATES_TITLE = "Duplicates";

// mode "url": exact page (origin + path + query, ignoring #hash) — two YouTube
// videos differ by ?v=, so they are NOT duplicates.
// mode "domain": same website counts as a duplicate (the traditional behaviour).
function dupKey(url, mode) {
  try {
    const u = new URL(url);
    if (mode === "domain") return u.hostname.replace(/^www\./, "");
    return (u.origin + u.pathname + u.search).replace(/\/$/, "");
  } catch {
    return null;
  }
}

async function findDuplicates(windowId, mode) {
  mode = mode || (await getSettings()).duplicateMode || "url";
  const tabs = await chrome.tabs.query({ windowId });
  const seen = new Set();
  const dupes = [];
  for (const tab of tabs) {
    if (tab.pinned || !/^https?:/.test(tab.url || "")) continue;
    const key = dupKey(tab.url, mode);
    if (!key) continue;
    if (seen.has(key)) dupes.push(tab.id);
    else seen.add(key);
  }
  if (!dupes.length) return { count: 0 };
  await bumpTabMutationGeneration("find-duplicates");
  await captureSnapshot(windowId);
  try {
    const groupId = await chrome.tabs.group({ tabIds: dupes });
    await chrome.tabGroups.update(groupId, { title: DUPLICATES_TITLE, color: "grey" });
    try { await chrome.tabGroups.move(groupId, { index: -1 }); } catch {}
  } catch {}
  return { count: dupes.length, mode };
}

async function getDebugState(windowId) {
  const [settings, aiStatus] = await Promise.all([getSettings(), getAiStatus()]);
  const [tabs, groups, stored] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
    chrome.storage.local.get(["lastOrganizeResult", "lastExtensionError", "debugLogs", "lastAiClusterPlan", "aiClusterPlans", "aiTaskStatus"]),
  ]);
  const windowPlan = stored.aiClusterPlans?.[String(windowId)] || stored.lastAiClusterPlan || null;
  const groupById = new Map(groups.map((g) => [g.id, g]));
  return {
    version: chrome.runtime.getManifest().version,
    windowId,
    settings: {
      enabled: settings.enabled,
      autoGroup: settings.autoGroup,
      instantGroup: settings.instantGroup,
      focusMode: settings.focusMode,
      organizeMethod: settings.organizeMethod,
      aiEnabled: settings.ai.enabled,
      aiProvider: settings.ai.provider,
      localModel: settings.ai.localModel,
      customPrompt: baseClusterGuidance(settings) !== defaultPromptForMethod(settings.organizeMethod),
    },
    aiStatus,
    aiTaskStatus: stored.aiTaskStatus || null,
    counts: {
      tabs: tabs.length,
      webTabs: tabs.filter((t) => /^https?:/.test(t.url || "")).length,
      groupedTabs: tabs.filter((t) => t.groupId !== -1).length,
      ungroupedTabs: tabs.filter((t) => t.groupId === -1).length,
      groups: groups.length,
    },
    groups: groups.map((g) => ({
      id: g.id,
      title: g.title || "",
      color: g.color,
      collapsed: g.collapsed,
    })),
    tabs: tabs.slice(0, 80).map((t) => ({
      id: t.id,
      active: !!t.active,
      pinned: !!t.pinned,
      groupId: t.groupId,
      groupTitle: groupById.get(t.groupId)?.title || "",
      url: t.url || t.pendingUrl || "",
      title: t.title || "",
    })),
    lastOrganizeResult: stored.lastOrganizeResult || null,
    lastExtensionError: stored.lastExtensionError || null,
    lastAiClusterPlan: windowPlan ? {
      at: windowPlan.at,
      durationMs: windowPlan.durationMs,
      tabs: windowPlan.tabs,
      groups: Array.isArray(windowPlan.groups)
        ? windowPlan.groups.length
        : 0,
      groupNames: Array.isArray(windowPlan.groups)
        ? windowPlan.groups.map((g) => `${g.name || "Unnamed"} (${Array.isArray(g.tabIds) ? g.tabIds.length : 0})`).slice(0, 20)
        : [],
      labels: Array.isArray(windowPlan.labels)
        ? windowPlan.labels.filter(Boolean).length
        : 0,
      partial: !!windowPlan.partial,
      partialChunk: windowPlan.partialChunk || 0,
      partialChunks: windowPlan.partialChunks || 0,
      provider: windowPlan.provider,
      model: windowPlan.model,
      windowId: windowPlan.windowId,
    } : null,
    aiClusterPlanWindows: stored.aiClusterPlans && typeof stored.aiClusterPlans === "object"
      ? Object.keys(stored.aiClusterPlans).length
      : 0,
    debugLogs: Array.isArray(stored.debugLogs) ? stored.debugLogs : [],
  };
}

async function runGroupingSelfTest(windowId) {
  const result = {
    version: chrome.runtime.getManifest().version,
    windowId,
    createdTabId: null,
    groupId: null,
    grouped: false,
    cleanedUp: false,
    error: "",
  };
  try {
    const tab = await chrome.tabs.create({ windowId, url: "about:blank", active: false });
    result.createdTabId = tab.id;
    await new Promise((r) => setTimeout(r, 250));
    result.groupId = await groupTabs([tab.id]);
    if (result.groupId === null || result.groupId === undefined) throw new Error("No group id returned");
    await chrome.tabGroups.update(result.groupId, { title: "FTG Debug Test", color: "grey" });
    await new Promise((r) => setTimeout(r, 150));
    const fresh = await chrome.tabs.get(tab.id);
    result.grouped = fresh.groupId !== -1;
  } catch (e) {
    result.error = e?.message || String(e);
  } finally {
    if (result.createdTabId !== null && result.createdTabId !== undefined) {
      try {
        await chrome.tabs.remove(result.createdTabId);
        result.cleanedUp = true;
      } catch (e) {
        result.cleanupError = e?.message || String(e);
      }
    }
  }
  await addDebugLog("grouping-self-test", result);
  return result;
}

// ---------------- window helpers ----------------
async function focusedWindowId() {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    return w.id;
  } catch {
    return chrome.windows.WINDOW_ID_CURRENT;
  }
}

// ---------------- event wiring ----------------
chrome.runtime.onInstalled.addListener((details) => { runInstallMigrations(details); });

// Every tab opened outside a group gets its own group immediately — no boot
// suppression, because the MV3 service worker wakes/sleeps constantly and any
// such guard would wrongly skip real new tabs right after a wake.
chrome.tabs.onCreated.addListener((tab) => {
  handleNewTab(tab);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && /^https?:/.test(tab.url || "")) {
    placeTab(tab);
  }
});

chrome.tabs.onActivated.addListener(async ({ windowId }) => {
  await applyFocusAndOrder(windowId);
});

chrome.commands.onCommand.addListener(async (command) => {
  const windowId = await focusedWindowId();
  if (command === "organize-now") {
    await organizeWindow(windowId);
  } else if (command === "toggle-focus") {
    const s = await getSettings();
    const next = !s.focusMode;
    await saveSettings({ focusMode: next });
    if (next) await applyFocusAndOrder(windowId);
  }
});

// ---------------- messaging (popup, options, offscreen) ----------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // progress events emitted by the offscreen document
  if (msg?.from === "offscreen") {
    if (msg.type === "progress") setAiStatus({ state: "loading", progress: msg.progress ?? 0, message: msg.text || "" });
    else if (msg.type === "cluster-progress") {
      handleClusterProgress(msg);
    }
    else if (msg.type === "loaded") {
      setAiStatus({ state: "ready", progress: 1, message: "Model ready", model: msg.model });
      addDebugLog("model-loaded", { model: msg.model });
    }
    else if (msg.type === "error") {
      setAiStatus({ state: "error", message: msg.error || "Failed to load" });
      addDebugLog("model-load-error", { error: msg.error || "Failed to load" });
    }
    return; // no response needed
  }
  if (msg?.target === "offscreen") return; // not for us

  (async () => {
    const windowId = await focusedWindowId();
    switch (msg.type) {
      case "getState":
        sendResponse({
          settings: await getSettings(),
          aiStatus: await getAiStatus(),
          aiTaskStatus: (await chrome.storage.local.get("aiTaskStatus")).aiTaskStatus || null,
        });
        break;
      case "getPopupState":
        sendResponse({
          settings: await getSettings(),
          aiStatus: await getAiStatus(),
          activeGroup: await getActiveGroupInfo(windowId),
          groups: await getPopupGroups(windowId),
          canUndo: await hasSnapshot(),
        });
        break;
      case "undo":
        sendResponse(await restoreSnapshot());
        break;
      case "saveSettings":
        sendResponse({ ok: true, settings: await saveSettings(msg.settings) });
        break;
      case "organize":
        sendResponse({ ok: true, ...(await organizeWindow(windowId, { labelMode: msg.labelMode || "auto" })) });
        break;
      case "toggleKeepOpen":
        sendResponse({ ok: true, activeGroup: await toggleKeepOpen(windowId) });
        break;
      case "group-update":
        sendResponse(await updatePopupGroup(Number(msg.groupId), msg.patch || {}));
        break;
      case "group-new-tab":
        sendResponse(await newTabInPopupGroup(windowId, Number(msg.groupId)));
        break;
      case "applyFocus":
        await applyFocusAndOrder(windowId);
        sendResponse({ ok: true });
        break;
      case "ungroupAll":
        await ungroupAll(windowId);
        sendResponse({ ok: true });
        break;
      case "findDuplicates":
        sendResponse({ ok: true, ...(await findDuplicates(windowId, msg.mode)) });
        break;
      case "debug-state":
        sendResponse({ ok: true, debug: await getDebugState(windowId) });
        break;
      case "debug-group-test":
        sendResponse({ ok: true, test: await runGroupingSelfTest(windowId) });
        break;
      case "debug-clear":
        await chrome.storage.local.remove(["lastOrganizeResult", "lastExtensionError", "debugLogs", "lastAiClusterPlan", "aiClusterPlans", "aiTaskStatus"]);
        sendResponse({ ok: true });
        break;
      case "clearCache":
        await chrome.storage.local.remove("domainCategoryCache");
        sendResponse({ ok: true });
        break;
      case "ai-load":
        await loadLocalModel(msg.model);
        sendResponse({ ok: true });
        break;
      case "ai-precompute-now": {
        const plan = await precomputeAiPlan("manual-options-button");
        sendResponse({
          ok: true,
          message: plan ? "AI plan ready." : "No AI plan created. Check AI activity or Debug for the reason.",
          plan: plan ? {
            groups: Array.isArray(plan.groups) ? plan.groups.length : 0,
            labels: Array.isArray(plan.labels) ? plan.labels.filter(Boolean).length : 0,
            tabs: plan.tabs || 0,
            durationMs: plan.durationMs || 0,
          } : null,
        });
        break;
      }
      case "ai-unload":
        await unloadLocalModel();
        sendResponse({ ok: true });
        break;
      case "ai-stop": {
        const stopped = await stopAiFeatures("Stopped by user");
        sendResponse({ ok: true, ...stopped });
        break;
      }
      case "ai-test": {
        const s = await getSettings();
        const label = await askAI("espn.com", "ESPN - Sports", s).catch((e) => ({ error: e.message }));
        sendResponse(typeof label === "string" || label === null ? { ok: true, label } : { ok: false, error: label?.error });
        break;
      }
      case "ai-diagnose": {
        const s = await getSettings();
        const status = await getAiStatus();
        const targetWindowId = Number.isInteger(msg.windowId) ? msg.windowId : windowId;
        const requestedPlanId = typeof msg.planId === "string" ? msg.planId : "";
        const tabs = (await chrome.tabs.query({ windowId: targetWindowId })).filter(
          (t) => !t.pinned && /^https?:/.test(t.url || "")
        );
        const testedTabs = msg.apply ? tabs : tabs.slice(0, 40);
        const items = tabsToPromptItems(testedTabs);
        const info = {
          enabled: s.ai.enabled,
          provider: s.ai.provider,
          status: status.state,
          model: status.model || s.ai.localModel,
          customPrompt: baseClusterGuidance(s) !== defaultPromptForMethod(s.organizeMethod),
          tabs: items.length,
          windowId: targetWindowId,
        };
        const guidance = effectiveClusterGuidance(s);
        const directPromptLabel = directClusterLabelFromGuidance(guidance);
        const diagnoseAiReady =
          s.ai.provider === "cloud"
            ? !!s.ai.cloud.apiKey
            : status.state === "ready" && status.model === s.ai.localModel;
        const useDirectFallback = !!directPromptLabel && !diagnoseAiReady;
        if (useDirectFallback) info.directPromptLabel = directPromptLabel;
        if (!s.ai.enabled) { info.error = "AI is turned off."; sendResponse({ ok: true, info }); break; }
        if (!items.length) { info.error = "No web tabs in this window to test."; sendResponse({ ok: true, info }); break; }
        const diagnoseStartedAt = Date.now();
        const diagnoseStopGeneration = currentAiStopGeneration();
        let planForApply = null;
        await setAiTaskStatus({
          active: true,
          phase: msg.apply ? "diagnose-apply" : "diagnose",
          message: `${msg.apply ? "Applying" : "Testing"} AI grouping in window ${targetWindowId} (${items.length} tabs)`,
          progress: msg.apply ? 0.3 : 0.25,
          provider: s.ai.provider,
          model: s.ai.provider === "local" ? s.ai.localModel : s.ai.cloud.model,
          windowId: targetWindowId,
          tabs: items.length,
        });
        try {
          const storedPlan = await getStoredAiPlan(targetWindowId, items, s);
          if (msg.apply && storedPlan && (!requestedPlanId || storedPlan.id === requestedPlanId)) {
            planForApply = storedPlan;
            info.reusedPlan = true;
            info.planAgeMs = Date.now() - storedPlan.at;
            info.planId = storedPlan.id || "";
            info.planWindowId = storedPlan.windowId;
            info.categories = (storedPlan.groups || []).map((group) => group.name).filter(Boolean);
            info.labels = storedPlan.labels;
            await addDebugLog("ai-diagnose-apply-plan-used", {
              windowId: targetWindowId,
              planId: storedPlan.id || "",
              tabs: storedPlan.tabs,
              groups: Array.isArray(storedPlan.groups) ? storedPlan.groups.length : 0,
              labels: storedPlan.labels.filter(Boolean).length,
              ageMs: info.planAgeMs,
            });
          } else if (msg.apply) {
            const plans = await getAiPlanCache();
            const availablePlans = Object.values(plans)
              .filter((plan) => plan && typeof plan === "object")
              .map((plan) => ({
                id: plan.id || "",
                windowId: plan.windowId,
                tabs: plan.tabs,
                ageMs: plan.at ? Date.now() - plan.at : null,
              }));
            info.error = requestedPlanId
              ? "The cached AI plan from Test clustering is no longer current for that window. Run Test clustering again, then Apply."
              : "No current AI plan is cached for this window. Run Test clustering first, then Apply.";
            await addDebugLog("ai-diagnose-apply-no-plan", {
              windowId: targetWindowId,
              requestedPlanId,
              tabs: items.length,
              availablePlans,
            });
          } else if (useDirectFallback) {
            info.categories = [directPromptLabel];
            info.labels = items.map(() => directPromptLabel);
          } else if (s.ai.provider === "cloud") {
            if (!s.ai.cloud.apiKey) info.error = "No cloud API key set.";
            else {
              info.raw1 = await cloudChat(clusterCategoriesPrompt(items, guidance), 200, s.ai.cloud, 0.3);
              info.categories = parseCategoryList(info.raw1);
              if (info.categories?.length) {
                info.raw2 = await cloudChat(clusterAssignPrompt(items, info.categories), 16 + items.length * 8, s.ai.cloud, 0);
                info.labels = assignToCategories(info.raw2, items.length, info.categories, items);
              }
            }
          } else if (status.state !== "ready") {
            info.error = "Model is not loaded/ready — load it in the panel above first.";
          } else {
            await ensureOffscreen();
            const resp = await sendToOffscreen({ type: "ai-cluster-debug", items, guidance }, 240000);
            Object.assign(info, resp || {});
          }
          if (aiWorkStopped(diagnoseStopGeneration)) {
            info.error = "AI work stopped by user.";
            await addDebugLog("ai-diagnose-stopped", { windowId: targetWindowId, tabs: items.length });
          }
          if (!info.error && Array.isArray(info.labels) && !planForApply) {
            const planGroups = useDirectFallback
              ? directGroupPlan(items, directPromptLabel)
              : groupPlanFromLabels(items, info.labels);
            planForApply = await storeAiPlan(targetWindowId, items, planGroups, info.labels, s, Date.now() - diagnoseStartedAt);
            info.planStored = true;
            info.planId = planForApply.id || "";
            info.planWindowId = planForApply.windowId;
          }
          const diagnosticLabels = Array.isArray(info.labels) ? info.labels.filter(Boolean).length : 0;
          const diagnosticGroups = Array.isArray(info.labels)
            ? new Set(info.labels.filter(Boolean).map((label) => String(label).toLowerCase())).size
            : 0;
          if (msg.apply && !info.error && Array.isArray(info.labels)) {
            clearTimeout(precomputeTimer);
            precomputeTimer = null;
            precomputePendingReason = "";
            const applyStartedAt = Date.now();
            await captureSnapshot(targetWindowId);
            const applied = await assignClusterLabelsToTabs(testedTabs, info.labels, s, targetWindowId, {
              directLabel: useDirectFallback ? directPromptLabel : undefined,
              stopGeneration: diagnoseStopGeneration,
            });
            await orderGroups(targetWindowId, s.organizeMethod);
            await applyFocusAndOrder(targetWindowId, s);
            info.applied = true;
            info.appliedTabs = applied.groupedTabs;
            info.appliedGroups = applied.actualGroups;
            info.groups = applied.groups;
            info.groupOps = applied.groupOps;
            info.groupErrors = applied.groupErrors || [];
            info.durationMs = Date.now() - applyStartedAt;
            await addDebugLog("ai-diagnose-apply", {
              tabs: applied.tabs,
              groupedTabs: applied.groupedTabs,
              actualGroups: applied.actualGroups,
              groups: applied.groups,
              groupOps: applied.groupOps,
              groupErrors: applied.groupErrors,
              customPrompt: !!guidance.trim(),
              directFallback: useDirectFallback,
              durationMs: info.durationMs,
            });
            await chrome.storage.local.set({
              lastOrganizeResult: {
                at: Date.now(),
                labelMode: "ai",
                usedAI: diagnoseAiReady && !useDirectFallback,
                wantedAI: true,
                aiReady: diagnoseAiReady,
                usedPrompt: !!guidance.trim(),
                ...applied,
              },
            });
            await setAiTaskStatus({
              active: true,
              phase: "applied",
              message: `Applied stored plan in window ${targetWindowId} (${applied.actualGroups} groups, ${applied.groupedTabs}/${items.length} tabs); caching other windows only`,
              progress: 0.72,
              durationMs: Date.now() - diagnoseStartedAt,
              windowId: targetWindowId,
              groups: applied.actualGroups,
              labels: diagnosticLabels,
              appliedTabs: applied.groupedTabs,
              tabs: items.length,
            });
            const otherWindows = await precomputeOtherWindowPlans(targetWindowId);
            info.cachedOtherWindows = otherWindows.cachedWindows || 0;
            info.otherWindowsChecked = otherWindows.windowsProcessed || 0;
            info.otherWindowTabsCached = otherWindows.tabs || 0;
            await setAiTaskStatus({
              active: false,
              phase: "applied",
              message: `Applied current window only; cached ${info.cachedOtherWindows}/${info.otherWindowsChecked} other window plans`,
              progress: 1,
              durationMs: Date.now() - diagnoseStartedAt,
              groups: info.appliedGroups,
              labels: diagnosticLabels,
              appliedTabs: info.appliedTabs,
              tabs: items.length,
              cachedWindows: info.cachedOtherWindows,
              windowsProcessed: 1,
              totalWindows: 1 + info.otherWindowsChecked,
            });
          } else {
            await setAiTaskStatus({
              active: false,
              phase: info.error ? "error" : "diagnosed",
              message: info.error || `Diagnostic assigned ${diagnosticLabels}/${items.length} tabs into ${diagnosticGroups} groups`,
              progress: 1,
              durationMs: Date.now() - diagnoseStartedAt,
              groups: diagnosticGroups,
              labels: diagnosticLabels,
              tabs: items.length,
            });
          }
        } catch (e) {
          info.error = e?.message || String(e);
          await setAiTaskStatus({
            active: false,
            phase: "error",
            message: info.error,
            progress: 1,
            durationMs: Date.now() - diagnoseStartedAt,
            labels: 0,
            tabs: items.length,
          });
        }
        sendResponse({ ok: true, info });
        break;
      }
      default:
        sendResponse({ ok: false, error: "unknown message" });
    }
  })().catch(async (error) => {
    const message = error?.message || String(error || "Background message failed");
    console.error("Focus Tab Groups message failed:", msg?.type, error);
    try {
      await chrome.storage.local.set({
        lastExtensionError: { at: Date.now(), type: msg?.type || "unknown", message },
      });
    } catch {}
    try {
      sendResponse({ ok: false, error: message });
    } catch {}
  });
  return true; // async
});
