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
  networkRules: {         // "CIDR = Label" for raw IPs; one line per tab group
    "10.0.0.0/8": "Local Network",
    "172.16.0.0/12": "Local Network",
    "192.168.0.0/16": "Local Network",
    "100.64.0.0/10": "Tailscale",
  },
  prompts: { cluster: "" }, // "" = use built-in clustering guidance
  ai: {
    enabled: false,
    provider: "local",    // "local" | "cloud"
    localModel: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    cloud: { provider: "openai", apiKey: "", model: "", baseUrl: "" },
  },
};

const GROUP_COLORS = ["blue", "cyan", "green", "yellow", "orange", "red", "pink", "purple"];
const SYSTEM_TITLE = "System";
const DEBUG_LOG_LIMIT = 60;
let precomputeTimer = null;
let precomputeKey = "";
let precomputePlanPromise = null;
let precomputePendingReason = "";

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
  } catch {}
}

function rejectDominantAiPlan(labels, tabCount) {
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
  await chrome.storage.local.set({ settings: next });
  if (
    Object.prototype.hasOwnProperty.call(partial, "ai") ||
    Object.prototype.hasOwnProperty.call(partial, "prompts")
  ) {
    await chrome.storage.local.remove("lastAiClusterPlan");
    const localModelChanged =
      Object.prototype.hasOwnProperty.call(partial, "ai") &&
      partial.ai &&
      Object.prototype.hasOwnProperty.call(partial.ai, "localModel") &&
      partial.ai.localModel !== current.ai.localModel;
    if (localModelChanged) {
      await setAiStatus({ state: "idle", progress: 0, message: "Model changed - load the selected model.", model: "" });
    }
    scheduleAiPrecompute("settings-changed");
  }
  return next;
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

// ---------------- AI status (shared with Options UI) ----------------
async function setAiStatus(patch) {
  const { aiStatus } = await chrome.storage.local.get("aiStatus");
  const next = { state: "idle", progress: 0, message: "", model: "", ...(aiStatus || {}), ...patch };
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
  if (opts.domainOnly) return classifyIp(domain, settings.networkRules) || siteNameFromUrl(url);

  const cache = await getCache();
  // Re-clean cached labels on read so improvements (e.g. stripping "125.101 — ",
  // or collapsing IPs to a network label) apply to already-learned sites.
  if ((opts.manual || opts.forceAI) && cache[domain]) {
    const c = cleanLabel(cache[domain]) || cache[domain];
    return classifyIp(c, settings.networkRules) || c;
  }

  const h = heuristicCategory(url, settings.customRules, settings.networkRules);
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
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen.createDocument({
      url: "offscreen.html",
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
  try {
    if (cloud.provider === "anthropic") {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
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
    console.warn("Cloud AI failed:", e.message);
    return null;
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
  const resp = await sendToOffscreen({ type: "ai-cluster", items, guidance }, 240000);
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

async function clusterLocalPlan(items, guidance) {
  const status = await getAiStatus();
  if (status.state !== "ready") return { groups: [], labels: items.map(() => null), raw: "" };
  await ensureOffscreen();
  const resp = await sendToOffscreen({ type: "ai-cluster", items, guidance }, 600000);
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
      labels = assignToCategories(rawAssign, items.length, categories);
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
    cats
  );
}

function planSignature(windowId, items, settings) {
  return JSON.stringify({
    windowId,
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
    guidance: settings.prompts?.cluster || "",
    tabs: items.map((it) => `${it.id}:${it.url}`),
  });
}

async function getStoredAiPlan(windowId, items, settings) {
  const { lastAiClusterPlan } = await chrome.storage.local.get("lastAiClusterPlan");
  const signature = planSignature(windowId, items, settings);
  if (!lastAiClusterPlan || lastAiClusterPlan.signature !== signature) return null;
  if (!Array.isArray(lastAiClusterPlan.labels) || lastAiClusterPlan.labels.length !== items.length) return null;
  if (!Array.isArray(lastAiClusterPlan.groups)) return null;
  return lastAiClusterPlan;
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

async function storeAiPlan(windowId, items, groups, labels, settings, durationMs) {
  const plan = {
    at: Date.now(),
    durationMs,
    windowId,
    signature: planSignature(windowId, items, settings),
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
    groups,
    labels,
    tabs: items.length,
  };
  await chrome.storage.local.set({ lastAiClusterPlan: plan });
  await addDebugLog("ai-plan-ready", {
    tabs: items.length,
    groups: groups.length,
    labels: labels.filter(Boolean).length,
    durationMs,
    provider: plan.provider,
    model: plan.model,
  });
  return plan;
}

function scheduleAiPrecompute(reason = "scheduled") {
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

async function precomputeAiPlan(reason) {
  const settings = await getSettings();
  if (!settings.enabled || !settings.ai.enabled) return;
  const status = await getAiStatus();
  const aiReady =
    settings.ai.provider === "cloud"
      ? !!settings.ai.cloud.apiKey
      : status.state === "ready" && status.model === settings.ai.localModel;
  if (!aiReady) return;

  const windowId = await focusedWindowId();
  const tabs = (await chrome.tabs.query({ windowId })).filter((t) => !t.pinned && /^https?:/.test(t.url || ""));
  if (!tabs.length) return;
  const items = tabs.map((t) => ({
    id: t.id,
    url: t.url || "",
    domain: domainOf(t.url),
    title: (t.title || "").slice(0, 80),
  }));
  const key = planSignature(windowId, items, settings);
  const forceRun = reason === "manual-options-button";
  if (!forceRun && precomputeKey === key) return;
  precomputeKey = key;
  const startedAt = Date.now();
  await addDebugLog("ai-plan-start", { reason, tabs: items.length, provider: settings.ai.provider });
  await setAiTaskStatus({
    active: true,
    phase: "precompute",
    message: `Running clustering prompt (${items.length} tabs)`,
    progress: 0.2,
    reason,
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
    tabs: items.length,
  });
  try {
    const aiPlan = settings.ai.provider === "cloud"
      ? await clusterCloudPlan(items, settings.ai.cloud, settings.prompts?.cluster || "")
      : await clusterLocalPlan(items, settings.prompts?.cluster || "");
    const { groups, labels } = aiPlan;
    if (!labels.filter(Boolean).length) {
      await chrome.storage.local.remove("lastAiClusterPlan");
      await addDebugLog("ai-plan-empty", {
        tabs: items.length,
        parser: aiPlan.parser || "",
        raw: String(aiPlan.raw || "").slice(0, 800),
      });
      await setAiTaskStatus({
        active: false,
        phase: "empty",
        message: "AI returned no parseable group plan",
        progress: 1,
        durationMs: Date.now() - startedAt,
        groups: 0,
        labels: 0,
        tabs: items.length,
      });
      return null;
    }
    const rejected = directClusterLabelFromGuidance(settings.prompts?.cluster)
      ? null
      : rejectDominantAiPlan(labels, items.length);
    if (rejected) {
      await chrome.storage.local.remove("lastAiClusterPlan");
      await addDebugLog("ai-plan-rejected", rejected);
      await setAiTaskStatus({
        active: false,
        phase: "rejected",
        message: `Rejected AI plan: "${rejected.label}" covered ${rejected.count}/${rejected.total} tabs`,
        progress: 1,
        durationMs: Date.now() - startedAt,
        labels: labels.filter(Boolean).length,
      });
      return null;
    }
    const plan = await storeAiPlan(windowId, items, groups, labels, settings, Date.now() - startedAt);
    await setAiTaskStatus({
      active: false,
      phase: "ready",
      message: `AI plan ready (${groups.length} groups, ${labels.filter(Boolean).length}/${items.length} tabs)`,
      progress: 1,
      durationMs: Date.now() - startedAt,
      groups: groups.length,
      labels: labels.filter(Boolean).length,
    });
    return plan;
  } finally {
    precomputeKey = "";
  }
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
  await chrome.storage.local.remove("lastAiClusterPlan");
  precomputeKey = "";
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
    const hay = (u.hostname + u.pathname).toLowerCase();
    for (const [needle, label] of Object.entries(settings.customRules || {})) {
      if (needle && hay.includes(String(needle).toLowerCase())) return label;
    }
    return classifyIp(u.hostname.replace(/^www\./, ""), settings.networkRules);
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
    const h = heuristicCategory(tab.url, settings.customRules, settings.networkRules);
    return h?.label || null;
  });
}

// Holistic AI organize: send every web tab to the model at once and let it sort
// them into a few broad workspaces (this is what makes the result look like a
// human-curated set of groups instead of one-group-per-site).
async function aiClusterOrganize(windowId, settings, runGeneration) {
  const startedAt = Date.now();
  const all = await chrome.tabs.query({ windowId });
  for (const t of all) {
    if (!t.pinned && isSystemUrl(t.url || "")) await groupIntoSystem(t, settings);
  }
  const webTabs = all.filter((t) => !t.pinned && /^https?:/.test(t.url || ""));
  if (!webTabs.length) return;

  const items = webTabs.map((t) => ({
    id: t.id,
    url: t.url || "",
    domain: domainOf(t.url),
    title: (t.title || "").slice(0, 80),
  }));
  const guidance = settings.prompts?.cluster || "";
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
    message: `Asking the model for a group plan (${webTabs.length} tabs)`,
    progress: 0.35,
    provider: settings.ai.provider,
    model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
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
      });
      await orderGroups(windowId, settings.organizeMethod);
      await applyFocusAndOrder(windowId, settings);
    } catch (e) {
      await addDebugLog("cluster-assign-interim-error", { error: e?.message || String(e) });
    }
    await setAiTaskStatus({
      active: true,
      phase: "organize",
      message: `Asking the model for a group plan (${webTabs.length} tabs)`,
      progress: 0.35,
      provider: settings.ai.provider,
      model: settings.ai.provider === "local" ? settings.ai.localModel : settings.ai.cloud.model,
      tabs: webTabs.length,
    });
  }
  let labels;
  let planGroups = [];
  let aiError = "";
  try {
    if (useDirectFallback) {
      planGroups = directGroupPlan(items, directLabel);
      labels = labelsFromGroupPlan(items, planGroups);
    } else {
      const plan = (await getStoredAiPlan(windowId, items, settings)) || (await waitForStoredAiPlan(windowId, items, settings));
      if (plan) {
        labels = plan.labels;
        planGroups = plan.groups || [];
        await addDebugLog("ai-plan-used", {
          tabs: plan.tabs,
          groups: planGroups.length,
          ageMs: Date.now() - plan.at,
          durationMs: plan.durationMs,
        });
      } else {
        const aiPlan = settings.ai.provider === "cloud"
          ? await clusterCloudPlan(items, settings.ai.cloud, guidance)
          : await clusterLocalPlan(items, guidance);
        planGroups = aiPlan.groups;
        labels = aiPlan.labels;
        const rejected = directLabel ? null : rejectDominantAiPlan(labels, items.length);
        if (rejected) {
          await addDebugLog("ai-plan-rejected", rejected);
          throw new Error(`AI plan rejected: "${rejected.label}" covered ${rejected.count}/${rejected.total} tabs.`);
        }
        await storeAiPlan(windowId, items, planGroups, labels, settings, Date.now() - startedAt);
      }
    }
  } catch (error) {
    aiError = error?.message || String(error || "AI clustering failed");
    labels = items.map(() => null);
    planGroups = [];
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

  const dominant = directLabel ? null : rejectDominantAiPlan(labels, webTabs.length);
  if (dominant) {
    aiError = `AI plan rejected: "${dominant.label}" covered ${dominant.count}/${dominant.total} tabs.`;
    await chrome.storage.local.remove("lastAiClusterPlan");
    await addDebugLog("ai-plan-rejected", dominant);
    await setAiTaskStatus({
      active: false,
      phase: "rejected",
      message: aiError,
      progress: 1,
      durationMs: Date.now() - startedAt,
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
      usedPrompt: !!guidance.trim(),
    };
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
  });
  await setAiTaskStatus({
    active: false,
    phase: "applied",
    message: `Applied ${planGroups.length || stats.groups} AI groups (${labels.filter(Boolean).length}/${webTabs.length} tabs)`,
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
    usedPrompt: !!guidance.trim(),
  };
}

// opts.labelMode: "auto" | "domain" | "ai"
async function organizeWindow(windowId, opts = {}) {
  const settings = await getSettings();
  if (!settings.enabled) return;
  const labelMode = opts.labelMode || "auto";
  const runGeneration = await bumpTabMutationGeneration(`organize:${labelMode}`);
  await captureSnapshot(windowId);

  const wantAI = labelMode === "ai" || (labelMode === "auto" && settings.organizeMethod === "prediction");
  const directPromptLabel = directClusterLabelFromGuidance(settings.prompts?.cluster);
  const status = await getAiStatus();
  const aiReady =
    settings.ai.enabled &&
    (settings.ai.provider === "cloud"
      ? !!settings.ai.cloud.apiKey
      : status.state === "ready" && status.model === settings.ai.localModel);

  let result = { usedAI: false, wantedAI: wantAI, aiReady };
  if (wantAI && (aiReady || directPromptLabel)) {
    const stats = await aiClusterOrganize(windowId, settings, runGeneration);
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
    chrome.storage.local.get(["lastOrganizeResult", "lastExtensionError", "debugLogs", "lastAiClusterPlan", "aiTaskStatus"]),
  ]);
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
      customPrompt: !!settings.prompts?.cluster?.trim(),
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
    lastAiClusterPlan: stored.lastAiClusterPlan ? {
      at: stored.lastAiClusterPlan.at,
      durationMs: stored.lastAiClusterPlan.durationMs,
      tabs: stored.lastAiClusterPlan.tabs,
      groups: Array.isArray(stored.lastAiClusterPlan.groups)
        ? stored.lastAiClusterPlan.groups.length
        : 0,
      groupNames: Array.isArray(stored.lastAiClusterPlan.groups)
        ? stored.lastAiClusterPlan.groups.map((g) => `${g.name || "Unnamed"} (${Array.isArray(g.tabIds) ? g.tabIds.length : 0})`).slice(0, 20)
        : [],
      labels: Array.isArray(stored.lastAiClusterPlan.labels)
        ? stored.lastAiClusterPlan.labels.filter(Boolean).length
        : 0,
      provider: stored.lastAiClusterPlan.provider,
      model: stored.lastAiClusterPlan.model,
      windowId: stored.lastAiClusterPlan.windowId,
    } : null,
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
chrome.runtime.onInstalled.addListener(() => { saveSettings({}); });

// Every tab opened outside a group gets its own group immediately — no boot
// suppression, because the MV3 service worker wakes/sleeps constantly and any
// such guard would wrongly skip real new tabs right after a wake.
chrome.tabs.onCreated.addListener((tab) => {
  handleNewTab(tab);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && /^https?:/.test(tab.url || "")) {
    placeTab(tab);
    scheduleAiPrecompute("tab-updated");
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
    else if (msg.type === "loaded") {
      setAiStatus({ state: "ready", progress: 1, message: "Model ready", model: msg.model });
      scheduleAiPrecompute("model-loaded");
    }
    else if (msg.type === "error") setAiStatus({ state: "error", message: msg.error || "Failed to load" });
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
        await chrome.storage.local.remove(["lastOrganizeResult", "lastExtensionError", "debugLogs", "lastAiClusterPlan", "aiTaskStatus"]);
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
      case "ai-test": {
        const s = await getSettings();
        const label = await askAI("espn.com", "ESPN - Sports", s).catch((e) => ({ error: e.message }));
        sendResponse(typeof label === "string" || label === null ? { ok: true, label } : { ok: false, error: label?.error });
        break;
      }
      case "ai-diagnose": {
        const s = await getSettings();
        const status = await getAiStatus();
        const tabs = (await chrome.tabs.query({ windowId })).filter(
          (t) => !t.pinned && /^https?:/.test(t.url || "")
        );
        const items = tabs.slice(0, 40).map((t) => ({ domain: domainOf(t.url), title: (t.title || "").slice(0, 80) }));
        const testedTabs = tabs.slice(0, items.length);
        const info = {
          enabled: s.ai.enabled,
          provider: s.ai.provider,
          status: status.state,
          model: status.model || s.ai.localModel,
          customPrompt: !!s.prompts?.cluster?.trim(),
          tabs: items.length,
        };
        const guidance = s.prompts?.cluster || "";
        const directPromptLabel = directClusterLabelFromGuidance(guidance);
        const diagnoseAiReady =
          s.ai.provider === "cloud"
            ? !!s.ai.cloud.apiKey
            : status.state === "ready" && status.model === s.ai.localModel;
        const useDirectFallback = !!directPromptLabel && !diagnoseAiReady;
        if (useDirectFallback) info.directPromptLabel = directPromptLabel;
        if (!s.ai.enabled) { info.error = "AI is turned off."; sendResponse({ ok: true, info }); break; }
        if (!items.length) { info.error = "No web tabs in this window to test."; sendResponse({ ok: true, info }); break; }
        try {
          if (useDirectFallback) {
            info.categories = [directPromptLabel];
            info.labels = items.map(() => directPromptLabel);
          } else if (s.ai.provider === "cloud") {
            if (!s.ai.cloud.apiKey) info.error = "No cloud API key set.";
            else {
              info.raw1 = await cloudChat(clusterCategoriesPrompt(items, guidance), 200, s.ai.cloud, 0.3);
              info.categories = parseCategoryList(info.raw1);
              if (info.categories?.length) {
                info.raw2 = await cloudChat(clusterAssignPrompt(items, info.categories), 16 + items.length * 8, s.ai.cloud, 0);
                info.labels = assignToCategories(info.raw2, items.length, info.categories);
              }
            }
          } else if (status.state !== "ready") {
            info.error = "Model is not loaded/ready — load it in the panel above first.";
          } else {
            await ensureOffscreen();
            const resp = await sendToOffscreen({ type: "ai-cluster-debug", items, guidance }, 240000);
            Object.assign(info, resp || {});
          }
          if (msg.apply && !info.error && Array.isArray(info.labels)) {
            const applyStartedAt = Date.now();
            await captureSnapshot(windowId);
            const applied = await assignClusterLabelsToTabs(testedTabs, info.labels, s, windowId, {
              directLabel: useDirectFallback ? directPromptLabel : undefined,
            });
            await orderGroups(windowId, s.organizeMethod);
            await applyFocusAndOrder(windowId, s);
            info.applied = true;
            info.appliedTabs = applied.groupedTabs;
            info.appliedGroups = applied.actualGroups;
            info.groups = applied.groups;
            info.groupOps = applied.groupOps;
            info.groupErrors = applied.groupErrors;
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
          }
        } catch (e) {
          info.error = e?.message || String(e);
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
