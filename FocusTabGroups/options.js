// Options controller. Talks to the service worker; reflects live AI status.
import { DEFAULT_PROMPT_PROFILES, defaultPromptForMethod } from "./categorize.js";

const send = (msg, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    const timer = timeoutMs
      ? setTimeout(() => reject(new Error(`Timed out waiting for ${msg.type}`)), timeoutMs)
      : null;
    chrome.runtime.sendMessage(msg, (r) => {
      if (timer) clearTimeout(timer);
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else if (r === undefined) reject(new Error(`No response for ${msg.type}`));
      else resolve(r);
    });
  });

const $ = (id) => document.getElementById(id);
let settings = null;
let lastDebugText = "";
let promptSaveTimer = null;
let currentAiTaskStatus = null;
let aiTaskTicker = null;
let pendingDiagnosticPlan = null;
let liveDebugLines = [];
let liveDebugPaused = false;
let liveDebugSyncTimer = null;
let lastLiveAiStatusKey = "";
let lastLiveAiTaskKey = "";
let lastLivePlanKey = "";
let lastLiveResultKey = "";
let lastLiveErrorKey = "";
let seenStoredDebugLogs = new Set();
let currentAiStatus = null;
const LIVE_DEBUG_LIMIT = 300;

const METHOD_LABELS = {
  category: "Category",
  lastAccess: "Last access",
  prediction: "Prediction",
  az: "A-Z",
};

// What each local model is good at + how heavy it is. Bigger = better at
// clustering tabs into a few broad groups, but more likely to hit "GPU device lost".
const MODEL_INFO = {
  "Llama-3.2-1B-Instruct-q4f16_1-MLC":
    "Tiny and fast (~0.9 GB). Decent labels, limited clustering.",
  "Qwen2.5-1.5B-Instruct-q4f16_1-MLC":
    "Safe default (~1.6 GB). Good speed/memory balance and least likely to crash the GPU; okay labels, limited clustering.",
  "Llama-3.2-3B-Instruct-q4f16_1-MLC":
    "Best clustering for a small model (~2.3 GB). Start here if you want broad, theme-based groups.",
  "Hermes-3-Llama-3.2-3B-q4f16_1-MLC":
    "Llama 3.2 tuned to follow instructions/formats tightly (~2.3 GB). Strong, consistent clustering.",
  "Qwen2.5-3B-Instruct-q4f16_1-MLC":
    "Strong all-rounder (~2.5 GB). Good clustering; heaviest of the 'usually fits' tier.",
  "Phi-4-mini-instruct-q4f16_1-MLC":
    "Great at tricky/ambiguous grouping and reasoning (~3.4 GB). Heavier — needs a decent GPU.",
  "Qwen3.5-4B-q4f16_1-MLC":
    "Codex pick for local tab grouping (~3.9 GB). Newer Qwen model with stronger instruction following; needs a decent GPU.",
  "Mistral-7B-Instruct-v0.3-q4f16_1-MLC":
    "Excellent clustering (~4.6 GB). Needs a strong GPU — may hit 'device lost' on laptops.",
  "Qwen2.5-7B-Instruct-q4f16_1-MLC":
    "Top clustering quality (~5.1 GB). Needs a strong, dedicated GPU.",
  "Llama-3.1-8B-Instruct-q4f16_1-MLC":
    "Top-tier clustering (~5.0 GB). Needs a strong, dedicated GPU.",
};

const RETIRED_LOCAL_MODELS = new Set([
  "gemma3-1b-it-q4f16_1-MLC",
  "gemma-2-2b-it-q4f16_1-MLC",
]);
const RETIRED_MODEL_FALLBACK = "Hermes-3-Llama-3.2-3B-q4f16_1-MLC";

function renderModelInfo() {
  const el = $("modelInfo");
  if (el) el.textContent = MODEL_INFO[$("localModel").value] || "";
}

async function normalizeLocalModelSelection() {
  const select = $("localModel");
  const configured = settings.ai.localModel;
  const hasConfigured = [...select.options].some((option) => option.value === configured);
  if (hasConfigured) {
    select.value = configured;
    return;
  }
  const fallback = RETIRED_LOCAL_MODELS.has(configured)
    ? RETIRED_MODEL_FALLBACK
    : "Qwen2.5-1.5B-Instruct-q4f16_1-MLC";
  select.value = fallback;
  await saveAi({ localModel: fallback });
}

// ---------- load + render ----------
async function init() {
  try {
  const state = await send({ type: "getState" });
  if (!state?.settings) throw new Error("Background worker returned no settings.");
  settings = state.settings;

  document.querySelectorAll(".tab[data-view]").forEach((tab) => {
    tab.addEventListener("click", () => switchView(tab.dataset.view));
  });

  // grouping toggles
  document.querySelectorAll("[data-setting]").forEach((el) => {
    el.checked = !!settings[el.dataset.setting];
    el.addEventListener("change", () => saveTop({ [el.dataset.setting]: el.checked }));
  });

  // AI enable
  $("aiEnabled").checked = !!settings.ai.enabled;
  $("aiEnabled").addEventListener("change", () => {
    saveAi({ enabled: $("aiEnabled").checked });
    reflectEnabled();
  });

  // provider radios
  document.querySelectorAll('input[name="aiProvider"]').forEach((r) => {
    r.checked = r.value === settings.ai.provider;
    r.addEventListener("change", () => {
      if (r.checked) { saveAi({ provider: r.value }); reflectProvider(r.value); }
    });
  });

  // local model
  await normalizeLocalModelSelection();
  renderModelInfo();
  $("localModel").addEventListener("change", onLocalModelChange);
  $("loadModel").addEventListener("click", onLoadModel);
  $("unloadModel").addEventListener("click", async () => { await send({ type: "ai-unload" }); });

  // cloud fields
  const c = settings.ai.cloud;
  $("cloudProvider").value = c.provider;
  $("cloudModel").value = c.model || "";
  $("cloudBaseUrl").value = c.baseUrl || "";
  $("cloudKey").value = c.apiKey || "";
  $("cloudProvider").addEventListener("change", onCloudProviderChange);
  ["cloudModel", "cloudBaseUrl", "cloudKey"].forEach((id) =>
    $(id).addEventListener("change", saveCloud)
  );
  $("testCloud").addEventListener("click", onTestCloud);

  // custom rules
  $("customRules").value = rulesToText(settings.customRules);
  $("saveRules").addEventListener("click", onSaveRules);
  $("includeCustomRules").checked = !!settings.prompts?.includeCustomRules;
  $("includeCustomRules").addEventListener("change", async () => {
    settings = (await send({
      type: "saveSettings",
      settings: { prompts: { includeCustomRules: $("includeCustomRules").checked } },
    })).settings;
    await runAiPromptNow("Custom rule prompt setting changed - rerunning prompt...");
  });

  // clustering prompt profiles (advanced)
  $("promptMethod").value = settings.organizeMethod || "category";
  $("promptMethod").addEventListener("change", renderPromptControls);
  $("promptProfile").addEventListener("change", onPromptProfileChange);
  $("clusterPrompt").addEventListener("input", queuePromptSave);
  $("savePrompt").addEventListener("click", onSavePrompt);
  $("savePromptAs").addEventListener("click", onSavePromptAs);
  $("resetPrompt").addEventListener("click", onResetPrompt);
  $("deletePrompt").addEventListener("click", onDeletePrompt);
  $("viewAiLog").addEventListener("click", onViewAiLog);
  renderPromptControls();

  $("testCluster").addEventListener("click", onTestCluster);
  $("applyCluster").addEventListener("click", onApplyCluster);
  $("stopAi").addEventListener("click", onStopAi);
  $("clearAiProcess").addEventListener("click", clearLiveDebug);
  $("refreshDebug").addEventListener("click", refreshDebug);
  $("runGroupTest").addEventListener("click", runGroupTest);
  $("saveDebugTxt").addEventListener("click", saveDebugTxt);
  $("copyDebug").addEventListener("click", copyDebug);
  $("clearDebug").addEventListener("click", clearDebug);
  $("pauseLiveDebug").addEventListener("click", toggleLiveDebug);
  $("clearLiveDebug").addEventListener("click", clearLiveDebug);

  reflectEnabled();
  reflectProvider(settings.ai.provider);
  reflectCloudProvider(c.provider);
  render(state.aiStatus);
  renderAiTaskStatus(state.aiTaskStatus);
  liveDebug("Options opened", {
    model: settings.ai.localModel,
    provider: settings.ai.provider,
    method: settings.organizeMethod || "category",
  });
  startAiTaskTicker();
  startLiveDebugSync();
  } catch (error) {
    showFatalError(error);
  }
}

function switchView(viewId) {
  document.querySelectorAll(".tab[data-view]").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.view === viewId);
  });
  document.querySelectorAll(".view").forEach((view) => {
    view.classList.toggle("hidden", view.id !== viewId);
    view.classList.toggle("active", view.id === viewId);
  });
  if (viewId === "debugView") refreshDebug();
}

function showFatalError(error) {
  const wrap = document.querySelector(".wrap") || document.body;
  const message = error?.message || String(error || "Unknown error");
  wrap.innerHTML = `
    <section class="card">
      <h2>Focus Tab Groups could not start</h2>
      <p class="muted">The options page could not talk to the extension background worker.</p>
      <pre class="diag">${escapeHtml(message)}</pre>
      <p class="muted small">Open <code>chrome://extensions</code>, reload Focus Tab Groups, then open this page again. If Chrome shows an error under the extension, copy that text.</p>
    </section>`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// ---------- saving ----------
async function saveTop(patch) { settings = (await send({ type: "saveSettings", settings: patch })).settings; }
async function saveAi(patch) { settings = (await send({ type: "saveSettings", settings: { ai: patch } })).settings; }
async function saveCloud() {
  await send({ type: "saveSettings", settings: { ai: { cloud: {
    provider: $("cloudProvider").value,
    model: $("cloudModel").value.trim(),
    baseUrl: $("cloudBaseUrl").value.trim(),
    apiKey: $("cloudKey").value,
  } } } });
}

// ---------- UI reflection ----------
function reflectEnabled() {
  const enabled = $("aiEnabled").checked;
  $("aiBody").classList.toggle("disabled", !enabled);
  const promptProfiles = $("aiPromptProfiles");
  if (promptProfiles) {
    promptProfiles.classList.toggle("disabled", !enabled);
    promptProfiles.classList.toggle("ai-dependent", true);
    promptProfiles.querySelectorAll("select, textarea, button").forEach((el) => {
      el.disabled = !enabled;
    });
  }
}
function reflectProvider(p) {
  $("localPanel").classList.toggle("hidden", p !== "local");
  $("cloudPanel").classList.toggle("hidden", p !== "cloud");
}
const CLOUD_DEFAULTS = {
  openai: { base: "", model: "gpt-4o-mini", showBase: false },
  anthropic: { base: "", model: "claude-haiku-4-5-20251001", showBase: false },
  groq: { base: "https://api.groq.com/openai/v1", model: "llama-3.1-8b-instant", showBase: true },
  custom: { base: "", model: "", showBase: true },
};
function reflectCloudProvider(p) {
  const d = CLOUD_DEFAULTS[p] || CLOUD_DEFAULTS.custom;
  $("baseUrlField").classList.toggle("hidden", !d.showBase);
  if (!$("cloudModel").value) $("cloudModel").placeholder = d.model || "model name";
  if (p === "groq" && !$("cloudBaseUrl").value) $("cloudBaseUrl").value = d.base;
}
async function onCloudProviderChange() {
  reflectCloudProvider($("cloudProvider").value);
  await saveCloud();
}

// ---------- local model load ----------
async function onLocalModelChange() {
  const model = $("localModel").value;
  renderModelInfo();
  render({ state: "loading", progress: 0, message: "Model changed - loading selected model..." });
  await saveAi({ localModel: model, enabled: true, provider: "local" });
  $("aiEnabled").checked = true;
  document.querySelectorAll('input[name="aiProvider"]').forEach((r) => { r.checked = r.value === "local"; });
  reflectEnabled();
  reflectProvider("local");
  try {
    await send({ type: "ai-load", model }, 10000);
    await waitForModelReady(model);
    const out = $("runAiPromptStatus");
    if (out) out.textContent = "Model ready. Click Manual run when you want to build a plan.";
  } catch (error) {
    liveDebug("Model change load did not complete", error?.message || String(error));
    const out = $("runAiPromptStatus");
    if (out) out.textContent = error?.message || "Model load did not complete.";
  }
}

async function onLoadModel() {
  const model = $("localModel").value;
  await saveAi({ localModel: model });
  render({ state: "loading", progress: 0, message: "Starting…" });
  try {
    await send({ type: "ai-load", model });
    await waitForModelReady(model);
    const out = $("runAiPromptStatus");
    if (out) out.textContent = "Model ready. Click Manual run when you want to build a plan.";
  } catch (error) {
    liveDebug("Model load did not complete", error?.message || String(error));
    const out = $("runAiPromptStatus");
    if (out) out.textContent = error?.message || "Model load did not complete.";
  }
}

function waitForModelReady(model, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(listener);
      fn(value);
    };
    const check = (status) => {
      if (status?.state === "ready" && status.model === model) finish(resolve);
      else if (status?.state === "error") finish(reject, new Error(status.message || "Model load failed"));
      else if (status?.state === "idle" && /stopped/i.test(status.message || "")) finish(reject, new Error(status.message));
    };
    const listener = (changes, area) => {
      if (area === "local" && changes.aiStatus) check(changes.aiStatus.newValue);
    };
    const timer = setTimeout(() => finish(reject, new Error("Timed out waiting for model to load")), timeoutMs);
    chrome.storage.onChanged.addListener(listener);
    chrome.storage.local.get("aiStatus").then(({ aiStatus }) => check(aiStatus));
  });
}

async function runAiPromptNow(startMessage = "Manual AI plan run started...") {
  const btn = $("runAiPromptNow");
  const out = $("runAiPromptStatus");
  if (btn) btn.disabled = true;
  out.textContent = startMessage;
  try {
    const res = await send({ type: "ai-precompute-now" }, 600000);
    if (!res?.ok) throw new Error(res?.error || "Prompt run failed");
    if (res.plan) {
      out.textContent = `Plan ready: ${res.plan.groups} groups, ${res.plan.labels}/${res.plan.tabs} tabs.`;
    } else {
      out.textContent = res.message || "No plan created.";
    }
  } catch (error) {
    out.textContent = error?.message || String(error || "Prompt run failed");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function onStopAi() {
  const btn = $("stopAi");
  const out = $("runAiPromptStatus");
  btn.disabled = true;
  liveDebug("Stop AI requested");
  if (out) out.textContent = "Stopping AI work...";
  try {
    const res = await send({ type: "ai-stop" }, 60000);
    if (!res?.ok) throw new Error(res?.error || "Stop failed");
    if (res.aiStatus) render(res.aiStatus);
    if (res.aiTaskStatus) renderAiTaskStatus(res.aiTaskStatus);
    liveDebug("Stop AI complete", res.stopped || {});
    if (out) out.textContent = "AI work stopped.";
  } catch (error) {
    liveDebug("Stop AI failed", error?.message || String(error));
    if (out) out.textContent = error?.message || "Stop failed.";
  } finally {
    updateStopButton();
  }
}

async function onViewAiLog() {
  switchView("debugView");
  await refreshDebug();
  const live = $("liveDebugOut");
  if (live) live.scrollIntoView({ block: "nearest" });
}

function render(status) {
  if (!status) return;
  currentAiStatus = status;
  const badge = $("statusBadge");
  const wrap = $("progressWrap");
  const bar = $("progressBar");
  const text = $("progressText");
  badge.className = "badge";
  const map = { idle: "Idle", loading: "Loading…", ready: "Ready", error: "Error" };
  badge.textContent = map[status.state] || status.state;
  if (status.state === "ready") badge.classList.add("ready");
  else if (status.state === "loading") badge.classList.add("loading");
  else if (status.state === "error") badge.classList.add("error");

  const pct = Math.round((status.progress || 0) * 100);
  wrap.classList.toggle("hidden", status.state !== "loading");
  bar.style.width = pct + "%";
  text.textContent = status.state === "error" ? status.message : (status.state === "loading" ? (status.message || "") + (pct ? ` (${pct}%)` : "") : "");
  updateStopButton();
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

function timestamp(ms = Date.now()) {
  try { return new Date(ms).toLocaleTimeString(); } catch { return String(ms); }
}

function compactJson(value, max = 600) {
  if (value === undefined || value === null) return "";
  let text;
  try { text = typeof value === "string" ? value : JSON.stringify(value); }
  catch { text = String(value); }
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

function summarizeAiTaskStatus(status) {
  if (!status) return "none";
  const parts = [];
  if (status.phase) parts.push(status.phase);
  if (status.active !== undefined) parts.push(status.active ? "active" : "done");
  if (status.message) parts.push(status.message);
  if (status.tabs !== undefined) parts.push(`${status.tabs} tabs`);
  if (status.labels !== undefined) parts.push(`${status.labels} labels`);
  if (status.groups !== undefined) parts.push(`${status.groups} groups`);
  if (status.appliedTabs !== undefined) parts.push(`${status.appliedTabs} applied`);
  if (status.durationMs !== undefined) parts.push(formatDuration(status.durationMs));
  return parts.join(" | ") || compactJson(status);
}

function summarizeAiStatus(status) {
  if (!status) return "none";
  const parts = [status.state || "unknown"];
  if (status.model) parts.push(status.model);
  if (status.progress) parts.push(`${Math.round(status.progress * 100)}%`);
  if (status.message) parts.push(status.message);
  return parts.join(" | ");
}

function summarizePlan(plan) {
  if (!plan) return "none";
  const groups = Array.isArray(plan.groups) ? plan.groups.length : plan.groups;
  const labels = Array.isArray(plan.labels) ? plan.labels.filter(Boolean).length : plan.labels;
  const parts = [];
  if (plan.windowId !== undefined) parts.push(`window ${plan.windowId}`);
  if (plan.tabs !== undefined) parts.push(`${plan.tabs} tabs`);
  if (labels !== undefined) parts.push(`${labels} labels`);
  if (groups !== undefined) parts.push(`${groups} groups`);
  if (plan.durationMs !== undefined) parts.push(formatDuration(plan.durationMs));
  return parts.join(" | ") || compactJson(plan);
}

function summarizeDebugLog(log) {
  if (!log) return "";
  const time = log.at ? `[${timestamp(log.at)}] ` : "";
  return `${time}${log.type || "log"} ${compactJson(log.details, 500)}`.trim();
}

function renderLiveDebug() {
  const out = $("liveDebugOut");
  const processOut = $("aiProcessOut");
  const status = $("liveDebugStatus");
  const processStatus = $("aiProcessStatus");
  const pause = $("pauseLiveDebug");
  const text = liveDebugLines.length ? liveDebugLines.join("\n") : "AI process events will appear here.";
  if (out) {
    out.textContent = text;
    out.scrollTop = out.scrollHeight;
  }
  if (processOut) {
    processOut.textContent = text;
    processOut.scrollTop = processOut.scrollHeight;
  }
  if (status) status.textContent = liveDebugPaused ? `Paused at ${liveDebugLines.length} events` : `${liveDebugLines.length} events`;
  if (processStatus) processStatus.textContent = liveDebugPaused ? `Paused at ${liveDebugLines.length} events` : `${liveDebugLines.length} events`;
  if (pause) pause.textContent = liveDebugPaused ? "Resume live" : "Pause live";
}

function liveDebug(message, details = undefined) {
  if (liveDebugPaused) return;
  const suffix = details === undefined ? "" : ` - ${compactJson(details)}`;
  liveDebugLines.push(`[${timestamp()}] ${message}${suffix}`);
  if (liveDebugLines.length > LIVE_DEBUG_LIMIT) {
    liveDebugLines = liveDebugLines.slice(-LIVE_DEBUG_LIMIT);
  }
  renderLiveDebug();
}

function stableLiveKey(value) {
  return compactJson(value, 2000);
}

function noteLiveAiStatus(status, source = "AI status") {
  const key = stableLiveKey(status || null);
  if (key === lastLiveAiStatusKey) return;
  lastLiveAiStatusKey = key;
  liveDebug(source, summarizeAiStatus(status));
}

function noteLiveAiTaskStatus(status, source = "AI activity") {
  const key = stableLiveKey(status || null);
  if (key === lastLiveAiTaskKey) return;
  lastLiveAiTaskKey = key;
  liveDebug(source, summarizeAiTaskStatus(status));
}

function noteLivePlan(plan, source = "AI plan stored") {
  const key = stableLiveKey(plan || null);
  if (key === lastLivePlanKey) return;
  lastLivePlanKey = key;
  liveDebug(source, summarizePlan(plan));
}

function noteLiveResult(result, source = "Organize result") {
  const key = stableLiveKey(result || null);
  if (key === lastLiveResultKey) return;
  lastLiveResultKey = key;
  liveDebug(source, result);
}

function noteLiveError(error, source = "Extension error") {
  const key = stableLiveKey(error || null);
  if (key === lastLiveErrorKey) return;
  lastLiveErrorKey = key;
  liveDebug(source, error);
}

function storedDebugLogKey(log) {
  if (!log) return "";
  return `${log.at || ""}|${log.type || ""}|${stableLiveKey(log.details || {})}`;
}

function appendStoredDebugLogs(logs = []) {
  if (!Array.isArray(logs)) return;
  for (const log of logs) {
    const key = storedDebugLogKey(log);
    if (!key || seenStoredDebugLogs.has(key)) continue;
    seenStoredDebugLogs.add(key);
    liveDebug("Debug log", summarizeDebugLog(log));
  }
  if (seenStoredDebugLogs.size > LIVE_DEBUG_LIMIT * 3) {
    seenStoredDebugLogs = new Set(logs.slice(-LIVE_DEBUG_LIMIT).map(storedDebugLogKey).filter(Boolean));
  }
}

async function syncLiveDebugFromStorage(source = "sync") {
  try {
    const state = await chrome.storage.local.get([
      "aiStatus",
      "aiTaskStatus",
      "lastAiClusterPlan",
      "lastOrganizeResult",
      "lastExtensionError",
      "debugLogs",
    ]);
    if (state.aiStatus) {
      render(state.aiStatus);
      noteLiveAiStatus(state.aiStatus, source === "initial" ? "AI status snapshot" : "AI status sync");
    }
    if (state.aiTaskStatus) {
      renderAiTaskStatus(state.aiTaskStatus);
      noteLiveAiTaskStatus(state.aiTaskStatus, source === "initial" ? "AI activity snapshot" : "AI activity sync");
    }
    if (state.lastAiClusterPlan) noteLivePlan(state.lastAiClusterPlan);
    if (state.lastOrganizeResult) noteLiveResult(state.lastOrganizeResult);
    if (state.lastExtensionError) noteLiveError(state.lastExtensionError);
    appendStoredDebugLogs(state.debugLogs);
  } catch (error) {
    liveDebug("Live debug sync failed", error?.message || String(error));
  }
}

function startLiveDebugSync() {
  if (liveDebugSyncTimer) clearInterval(liveDebugSyncTimer);
  syncLiveDebugFromStorage("initial");
  liveDebugSyncTimer = setInterval(() => syncLiveDebugFromStorage("sync"), 2500);
}

function toggleLiveDebug() {
  liveDebugPaused = !liveDebugPaused;
  renderLiveDebug();
}

function clearLiveDebug() {
  liveDebugLines = [];
  renderLiveDebug();
}

function appendDiagLine(text) {
  const out = $("diagOut");
  out.textContent = `${out.textContent}\n[${timestamp()}] ${text}`;
}

function renderAiTaskStatus(status) {
  currentAiTaskStatus = status || null;
  const box = $("aiActivity");
  if (!box) return;
  const title = $("aiActivityTitle");
  const time = $("aiActivityTime");
  const bar = $("aiActivityBar");
  const message = $("aiActivityMessage");
  const detail = $("aiActivityDetail");
  const phase = status?.phase || "idle";
  const active = !!status?.active;
  box.className = `ai-activity ${active ? "active" : ""} ${phase}`;
  const progress = Math.max(0, Math.min(1, Number(status?.progress) || 0));
  bar.style.width = `${Math.round(progress * 100)}%`;
  title.textContent = active ? "AI working" : "AI activity";
  const elapsed = active && status?.startedAt
    ? Date.now() - status.startedAt
    : status?.durationMs;
  time.textContent = elapsed ? formatDuration(elapsed) : (active ? "0s" : "Idle");
  message.textContent = status?.message || "No AI job running.";
  const parts = [];
  if (status?.phase) parts.push(status.phase);
  if (status?.totalGroups !== undefined) parts.push(`${status.groups || 0}/${status.totalGroups} groups`);
  else if (status?.groups !== undefined) parts.push(`${status.groups} groups`);
  if (status?.appliedTabs !== undefined && status?.tabs !== undefined) parts.push(`${status.appliedTabs}/${status.tabs} tabs`);
  else if (status?.labels !== undefined && status?.tabs !== undefined) parts.push(`${status.labels}/${status.tabs} tabs planned`);
  else if (status?.tabs !== undefined) parts.push(`${status.tabs} tabs queued`);
  detail.textContent = parts.join(" · ");
  reflectCachedPlanApply(status);
  updateStopButton();
}

function updateStopButton() {
  const btn = $("stopAi");
  if (!btn) return;
  const taskActive = !!currentAiTaskStatus?.active;
  const modelLoading = currentAiStatus?.state === "loading";
  btn.disabled = !(taskActive || modelLoading);
}

function reflectCachedPlanApply(status) {
  const apply = $("applyCluster");
  if (!apply || pendingDiagnosticPlan) return;
  const hasPlan = !!status?.readyToApply || !!status?.partial || ["ready", "partial-ready"].includes(status?.phase || "");
  if (!hasPlan) return;
  const groups = Number(status.groups) || 0;
  apply.classList.remove("hidden");
  apply.disabled = false;
  apply.textContent = status?.partial
    ? `Apply partial AI plan${groups ? ` (${groups})` : ""}`
    : `Apply AI groups${groups ? ` (${groups})` : ""}`;
}

function startAiTaskTicker() {
  if (aiTaskTicker) clearInterval(aiTaskTicker);
  aiTaskTicker = setInterval(() => {
    if (currentAiTaskStatus?.active) renderAiTaskStatus(currentAiTaskStatus);
  }, 1000);
}

// ---------- cloud test ----------
async function onTestCloud() {
  await saveCloud();
  const out = $("testResult");
  out.textContent = "Testing…";
  // ensure provider/enabled set for the test path
  await saveAi({ provider: "cloud", enabled: true });
  $("aiEnabled").checked = true; reflectEnabled();
  const res = await send({ type: "ai-test" }, 60000);
  if (res?.ok) out.textContent = res.label ? `✓ ESPN → "${res.label}"` : "✓ Connected, but no label returned";
  else out.textContent = "✗ " + (res?.error || "failed — check key/model");
}

// ---------- diagnostics ----------
async function onTestCluster() {
  const out = $("diagOut");
  const apply = $("applyCluster");
  pendingDiagnosticPlan = null;
  apply.classList.add("hidden");
  apply.disabled = true;
  apply.textContent = "Apply AI groups";
  out.classList.remove("hidden");
  const startedAt = Date.now();
  out.textContent = `[${timestamp(startedAt)}] Running clustering test...`;
  let r;
  try {
    r = await send({ type: "ai-diagnose" }, 180000);
  } catch (error) {
    out.textContent = `${out.textContent}\n[${timestamp()}] ERROR: ${error?.message || String(error)}`;
    return;
  }
  const i = r?.info || {};
  if (i.planId && Number.isInteger(i.planWindowId)) {
    pendingDiagnosticPlan = { id: i.planId, windowId: i.planWindowId };
  }
  const lines = [];
  lines.push(`[${timestamp(startedAt)}] Started diagnostic`);
  lines.push(`[${timestamp()}] Finished diagnostic in ${formatDuration(Date.now() - startedAt)}`);
  if (i.timings) {
    if (i.timings.startedAt) lines.push(`Model started: ${timestamp(i.timings.startedAt)}`);
    if (i.timings.completedAt) lines.push(`Model finished: ${timestamp(i.timings.completedAt)}`);
    if (i.timings.categoryMs !== undefined) lines.push(`Category prompt: ${formatDuration(i.timings.categoryMs)}`);
    if (i.timings.chunkCount !== undefined) lines.push(`Category chunks: ${i.timings.chunkCount} x max ${i.timings.chunkSize || 10} tabs`);
    if (i.timings.mergeMs !== undefined && i.timings.mergeMs > 0) lines.push(`Category merge: ${formatDuration(i.timings.mergeMs)}`);
    if (i.timings.assignMs !== undefined) lines.push(`Assignment fill: ${formatDuration(i.timings.assignMs)}`);
    if (i.timings.durationMs !== undefined) lines.push(`Model total: ${formatDuration(i.timings.durationMs)}`);
    lines.push("");
  }
  lines.push(`AI enabled:   ${i.enabled}`);
  lines.push(`Provider:     ${i.provider}`);
  lines.push(`Model status: ${i.status}${i.model ? "  (" + i.model + ")" : ""}`);
  lines.push(`Custom prompt: ${i.customPrompt ? "YES (your edited guidance)" : "no (built-in default)"}`);
  lines.push(`Web tabs:     ${i.tabs}`);
  lines.push("");
  if (i.error) {
    lines.push(`ERROR: ${i.error}`);
  } else {
    lines.push(`STEP 1 - categories the model proposed:`);
    lines.push((i.categories && i.categories.length) ? "  - " + i.categories.join("\n  - ") : "  (none - model returned nothing usable)");
    if (i.raw1 !== undefined) { lines.push(""); lines.push(`raw step-1 output:`); lines.push("  " + String(i.raw1 || "").replace(/\n/g, "\n  ")); }
    if (i.labels) {
      const distinct = new Set(i.labels.filter(Boolean).map((x) => x.toLowerCase())).size;
      const assigned = i.labels.filter(Boolean).length;
      lines.push(""); lines.push(`STEP 2 - assigned ${assigned}/${i.tabs} tabs into ${distinct} groups.`);
      if (i.planStored && i.planWindowId !== undefined) {
        lines.push(`Cached plan for window ${i.planWindowId}.`);
      }
      lines.push("");
      lines.push("Diagnostic only - no tabs were changed yet. Click Apply AI groups to update the tab strip.");
      if (assigned > 0) {
        apply.classList.remove("hidden");
        apply.disabled = false;
        apply.textContent = `Apply ${distinct} AI group${distinct === 1 ? "" : "s"}`;
      }
    }
  }
  out.textContent = lines.join("\n");
}

async function onApplyCluster() {
  const out = $("diagOut");
  const apply = $("applyCluster");
  apply.disabled = true;
  apply.textContent = "Applying...";
  out.classList.remove("hidden");
  appendDiagLine("Applying AI groups to the current window...");
  const startedAt = Date.now();
  const timers = [
    setTimeout(() => { appendDiagLine("Still working - local models can take a minute on 20+ tabs."); }, 12000),
    setTimeout(() => { appendDiagLine("Still working - waiting for the local model/grouping result."); }, 35000),
  ];
  const clearTimers = () => timers.splice(0).forEach((timer) => clearTimeout(timer));
  try {
    const msg = {
      type: "ai-diagnose",
      apply: true,
      ...(pendingDiagnosticPlan ? { planId: pendingDiagnosticPlan.id, windowId: pendingDiagnosticPlan.windowId } : {}),
    };
    const r = await send(msg, 300000);
    clearTimers();
    if (r?.ok === false) throw new Error(r.error || "Apply failed");
    const i = r?.info || {};
    if (i.error) throw new Error(i.error);
    const assigned = Array.isArray(i.labels) ? i.labels.filter(Boolean).length : 0;
    const groups = i.appliedGroups ?? i.groups ?? 0;
    const appliedTabs = i.appliedTabs ?? 0;
    const seconds = Math.max(1, Math.round(((i.durationMs || (Date.now() - startedAt)) / 1000)));
    appendDiagLine(`APPLIED - ${appliedTabs}/${i.tabs ?? assigned} tabs are now in ${groups} groups. (${seconds}s)`);
    appendDiagLine(`Grouping API calls: ${i.groupOps ?? 0}`);
    if (i.otherWindowsChecked !== undefined) {
      appendDiagLine(`Other windows: cached ${i.cachedOtherWindows || 0}/${i.otherWindowsChecked || 0} plans; no tabs changed there.`);
    }
    if (i.groupErrors?.length) {
      appendDiagLine(`Grouping errors:\n  - ${i.groupErrors.join("\n  - ")}`);
    }
    if (!appliedTabs) {
      apply.disabled = false;
      apply.textContent = "Try apply again";
    } else {
      apply.textContent = "Applied";
    }
  } catch (error) {
    clearTimers();
    appendDiagLine(`ERROR applying groups: ${error?.message || String(error)}`);
    apply.disabled = false;
    apply.textContent = "Apply AI groups";
  }
}

// ---------- debug ----------
function formatTime(ms) {
  if (!ms) return "";
  try { return new Date(ms).toLocaleString(); } catch { return String(ms); }
}

function formatDebugReport(debug) {
  const lines = [];
  lines.push(`Focus Tab Groups debug report`);
  lines.push(`Generated: ${new Date().toLocaleString()}`);
  lines.push(`Extension version: ${debug.version}`);
  lines.push(`Window ID: ${debug.windowId}`);
  lines.push("");
  lines.push("Settings");
  Object.entries(debug.settings || {}).forEach(([key, value]) => lines.push(`  ${key}: ${value}`));
  lines.push("");
  lines.push("AI status");
  Object.entries(debug.aiStatus || {}).forEach(([key, value]) => lines.push(`  ${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`));
  lines.push("");
  lines.push("AI activity");
  if (debug.aiTaskStatus) {
    Object.entries(debug.aiTaskStatus).forEach(([key, value]) => lines.push(`  ${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`));
  } else {
    lines.push("  (none)");
  }
  lines.push("");
  lines.push("Tab counts");
  Object.entries(debug.counts || {}).forEach(([key, value]) => lines.push(`  ${key}: ${value}`));
  lines.push("");
  lines.push("Groups");
  if (debug.groups?.length) {
    debug.groups.forEach((g) => lines.push(`  ${g.id}: "${g.title}" color=${g.color} collapsed=${g.collapsed}`));
  } else {
    lines.push("  (none)");
  }
  lines.push("");
  lines.push("Last organize result");
  lines.push(debug.lastOrganizeResult ? JSON.stringify(debug.lastOrganizeResult, null, 2) : "  (none)");
  lines.push("");
  lines.push("Last AI precompute plan");
  if (debug.lastAiClusterPlan) {
    lines.push(`  at: ${formatTime(debug.lastAiClusterPlan.at)}`);
    lines.push(`  status: ${debug.lastAiClusterPlan.partial ? `partial (${debug.lastAiClusterPlan.partialChunk || 0}/${debug.lastAiClusterPlan.partialChunks || 0})` : "final"}`);
    lines.push(`  tabs: ${debug.lastAiClusterPlan.tabs}`);
    lines.push(`  groups: ${debug.lastAiClusterPlan.groups || 0}`);
    if (Array.isArray(debug.lastAiClusterPlan.groupNames) && debug.lastAiClusterPlan.groupNames.length) {
      lines.push(`  groupNames:`);
      debug.lastAiClusterPlan.groupNames.forEach((name) => lines.push(`    - ${name}`));
    }
    lines.push(`  labels: ${debug.lastAiClusterPlan.labels}`);
    lines.push(`  durationMs: ${debug.lastAiClusterPlan.durationMs}`);
    lines.push(`  provider: ${debug.lastAiClusterPlan.provider}`);
    lines.push(`  model: ${debug.lastAiClusterPlan.model}`);
    lines.push(`  windowId: ${debug.lastAiClusterPlan.windowId}`);
  } else {
    lines.push("  (none)");
  }
  if (debug.aiClusterPlanWindows !== undefined) {
    lines.push(`  cached plan windows: ${debug.aiClusterPlanWindows}`);
  }
  lines.push("");
  lines.push("Last extension error");
  if (debug.lastExtensionError) {
    lines.push(`  at: ${formatTime(debug.lastExtensionError.at)}`);
    lines.push(`  type: ${debug.lastExtensionError.type}`);
    lines.push(`  message: ${debug.lastExtensionError.message}`);
  } else {
    lines.push("  (none)");
  }
  lines.push("");
  lines.push("Recent logs");
  if (debug.debugLogs?.length) {
    debug.debugLogs.slice(-20).forEach((log) => {
      lines.push(`  ${formatTime(log.at)} ${log.type}`);
      lines.push(`    ${JSON.stringify(log.details)}`);
    });
  } else {
    lines.push("  (none)");
  }
  lines.push("");
  lines.push("Tabs");
  (debug.tabs || []).forEach((t) => {
    lines.push(`  ${t.id} group=${t.groupId} "${t.groupTitle}" active=${t.active} pinned=${t.pinned}`);
    lines.push(`    ${t.title}`);
    lines.push(`    ${t.url}`);
  });
  return lines.join("\n");
}

async function refreshDebug() {
  const out = $("debugOut");
  out.textContent = "Loading debug info...";
  liveDebug("Manual debug refresh started");
  try {
    const r = await send({ type: "debug-state" }, 15000);
    if (r?.ok === false) throw new Error(r.error || "Debug state failed");
    lastDebugText = formatDebugReport(r.debug || {});
    out.textContent = lastDebugText;
    liveDebug("Manual debug refresh finished", {
      tabs: r.debug?.counts?.tabs,
      groups: r.debug?.groups?.length,
      logs: r.debug?.debugLogs?.length,
    });
  } catch (error) {
    lastDebugText = `ERROR loading debug info: ${error?.message || String(error)}`;
    out.textContent = lastDebugText;
    liveDebug("Manual debug refresh failed", error?.message || String(error));
  }
}

async function runGroupTest() {
  const out = $("debugOut");
  out.textContent = `${out.textContent}\n\nRunning grouping self-test...`;
  try {
    const r = await send({ type: "debug-group-test" }, 20000);
    if (r?.ok === false) throw new Error(r.error || "Self-test failed");
    out.textContent = `${out.textContent}\n${JSON.stringify(r.test, null, 2)}`;
    await refreshDebug();
  } catch (error) {
    out.textContent = `${out.textContent}\nERROR running grouping self-test: ${error?.message || String(error)}`;
  }
}

async function copyDebug() {
  if (!lastDebugText) await refreshDebug();
  await navigator.clipboard.writeText(lastDebugText || $("debugOut").textContent || "");
  $("debugOut").textContent = `${$("debugOut").textContent}\n\nCopied debug report.`;
}

async function saveDebugTxt() {
  const out = $("debugOut");
  if (!lastDebugText) await refreshDebug();
  const text = lastDebugText || out.textContent || "";
  const stored = await chrome.storage.local.get("debugReportSaveVersion");
  const nextVersion = Math.max(0, Number(stored.debugReportSaveVersion) || 0) + 1;
  await chrome.storage.local.set({ debugReportSaveVersion: nextVersion });

  const filename = `Focus Tab Groups debug report v${nextVersion}.txt`;
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  out.textContent = `${text}\n\nSaved debug report as ${filename}.`;
}

async function clearDebug() {
  const r = await send({ type: "debug-clear" }, 10000);
  if (r?.ok === false) $("debugOut").textContent = `ERROR clearing debug info: ${r.error || "failed"}`;
  else {
    lastDebugText = "";
    seenStoredDebugLogs = new Set();
    $("debugOut").textContent = "Cleared debug logs.";
    liveDebug("Stored debug logs cleared");
  }
}

// ---------- clustering prompt profiles ----------
function promptState() {
  const prompts = settings.prompts || {};
  return {
    byMethod: prompts.byMethod || {},
    selectedByMethod: prompts.selectedByMethod || {},
    customProfiles: Array.isArray(prompts.customProfiles) ? prompts.customProfiles : [],
  };
}

function selectedPromptRef(method = $("promptMethod").value) {
  return promptState().selectedByMethod[method] || `default:${method}`;
}

function selectedPromptText(method = $("promptMethod").value, ref = selectedPromptRef(method)) {
  const state = promptState();
  if (ref.startsWith("custom:")) {
    const profile = state.customProfiles.find((item) => item.id === ref.slice("custom:".length));
    return profile?.text || "";
  }
  const defaultMethod = ref.startsWith("default:") ? ref.slice("default:".length) : method;
  return state.byMethod[defaultMethod] || settings.prompts?.cluster || defaultPromptForMethod(defaultMethod);
}

function renderPromptControls() {
  clearTimeout(promptSaveTimer);
  const method = $("promptMethod").value;
  const state = promptState();
  const profileSelect = $("promptProfile");
  const currentRef = selectedPromptRef(method);
  profileSelect.innerHTML = "";

  const defaultProfile = DEFAULT_PROMPT_PROFILES.find((profile) => profile.method === method);
  const option = document.createElement("option");
  option.value = `default:${method}`;
  option.textContent = `${defaultProfile?.name || METHOD_LABELS[method]} default`;
  profileSelect.appendChild(option);

  for (const profile of state.customProfiles) {
    const custom = document.createElement("option");
    custom.value = `custom:${profile.id}`;
    custom.textContent = profile.name || "Custom prompt";
    profileSelect.appendChild(custom);
  }

  profileSelect.value = [...profileSelect.options].some((opt) => opt.value === currentRef)
    ? currentRef
    : `default:${method}`;
  $("clusterPrompt").value = selectedPromptText(method, profileSelect.value);
  $("deletePrompt").classList.toggle("hidden", !profileSelect.value.startsWith("custom:"));
  $("promptSaved").textContent = "";
}

async function savePromptSettings(patch) {
  settings = (await send({ type: "saveSettings", settings: { prompts: patch } })).settings;
}

async function onPromptProfileChange() {
  clearTimeout(promptSaveTimer);
  const method = $("promptMethod").value;
  const ref = $("promptProfile").value;
  const nextSelected = { ...promptState().selectedByMethod, [method]: ref };
  await savePromptSettings({ selectedByMethod: nextSelected, cluster: "" });
  renderPromptControls();
  flashPrompt("Profile selected");
  await runAiPromptNow("Prompt profile changed - rerunning prompt...");
}

async function onSavePrompt() {
  clearTimeout(promptSaveTimer);
  const method = $("promptMethod").value;
  const ref = $("promptProfile").value;
  const text = $("clusterPrompt").value.trim();
  const state = promptState();
  if (ref.startsWith("custom:")) {
    const id = ref.slice("custom:".length);
    const customProfiles = state.customProfiles.map((profile) =>
      profile.id === id ? { ...profile, text, method } : profile
    );
    await savePromptSettings({ customProfiles, selectedByMethod: { ...state.selectedByMethod, [method]: ref }, cluster: "" });
  } else {
    await savePromptSettings({
      byMethod: { ...state.byMethod, [method]: text },
      selectedByMethod: { ...state.selectedByMethod, [method]: `default:${method}` },
      cluster: "",
    });
  }
  renderPromptControls();
  flashPrompt("Saved ✓");
  await runAiPromptNow("Prompt saved - rerunning selected model...");
}

async function onSavePromptAs() {
  clearTimeout(promptSaveTimer);
  const state = promptState();
  if (state.customProfiles.length >= 10) {
    flashPrompt("Limit reached: 10 custom prompts");
    return;
  }
  const method = $("promptMethod").value;
  const name = window.prompt("Name this prompt profile", `${METHOD_LABELS[method]} custom`);
  if (!name) return;
  const id = `p${Date.now().toString(36)}`;
  const profile = { id, name: name.trim().slice(0, 40), method, text: $("clusterPrompt").value.trim() };
  const ref = `custom:${id}`;
  await savePromptSettings({
    customProfiles: [...state.customProfiles, profile],
    selectedByMethod: { ...state.selectedByMethod, [method]: ref },
    cluster: "",
  });
  renderPromptControls();
  flashPrompt("Saved as new profile");
  await runAiPromptNow("New prompt saved - rerunning selected model...");
}

async function onDeletePrompt() {
  clearTimeout(promptSaveTimer);
  const ref = $("promptProfile").value;
  if (!ref.startsWith("custom:")) return;
  const id = ref.slice("custom:".length);
  const method = $("promptMethod").value;
  const state = promptState();
  const selectedByMethod = Object.fromEntries(
    Object.entries(state.selectedByMethod).map(([key, value]) => [key, value === ref ? `default:${key}` : value])
  );
  selectedByMethod[method] = `default:${method}`;
  await savePromptSettings({
    customProfiles: state.customProfiles.filter((profile) => profile.id !== id),
    selectedByMethod,
    cluster: "",
  });
  renderPromptControls();
  flashPrompt("Deleted profile");
  await runAiPromptNow("Prompt profile changed - rerunning prompt...");
}

async function onResetPrompt() {
  clearTimeout(promptSaveTimer);
  const method = $("promptMethod").value;
  const state = promptState();
  const byMethod = { ...state.byMethod };
  delete byMethod[method];
  await savePromptSettings({
    byMethod,
    selectedByMethod: { ...state.selectedByMethod, [method]: `default:${method}` },
    cluster: "",
  });
  renderPromptControls();
  flashPrompt("Restored method default");
  await runAiPromptNow("Default restored - rerunning prompt...");
}

function queuePromptSave() {
  clearTimeout(promptSaveTimer);
  $("promptSaved").textContent = "Saving...";
  promptSaveTimer = setTimeout(async () => {
    try {
      await onSavePrompt();
    } catch (error) {
      $("promptSaved").textContent = `Save failed: ${error?.message || String(error)}`;
    }
  }, 700);
}
function flashPrompt(msg) {
  $("promptSaved").textContent = msg;
  setTimeout(() => ($("promptSaved").textContent = ""), 1800);
}

// ---------- custom rules ----------
function rulesToText(obj) {
  return Object.entries(obj || {}).map(([k, v]) => `${k} = ${v}`).join("\n");
}
function textToRules(text) {
  const rules = {};
  text.split("\n").forEach((line) => {
    const m = line.split("=");
    if (m.length >= 2) {
      const key = m[0].trim().toLowerCase();
      const val = m.slice(1).join("=").trim();
      if (key && val) rules[key] = val;
    }
  });
  return rules;
}
async function onSaveRules() {
  const rules = textToRules($("customRules").value);
  await send({ type: "saveSettings", settings: { customRules: rules } });
  $("customRules").value = rulesToText(rules);
  $("rulesSaved").textContent = "Saved ✓";
  setTimeout(() => ($("rulesSaved").textContent = ""), 1800);
}

// ---------- live status from offscreen / storage ----------
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.from === "offscreen") {
    if (msg.type === "progress") {
      render({ state: "loading", progress: msg.progress, message: msg.text });
      liveDebug("Offscreen model progress", `${Math.round((msg.progress || 0) * 100)}% ${msg.text || ""}`.trim());
    } else if (msg.type === "cluster-progress") {
      const label = msg.merging
        ? `merging ${msg.totalTabs || 0} tabs`
        : `chunk ${msg.chunk || 0}/${msg.chunks || 0} (${msg.tabs || 0} tabs)`;
      liveDebug("Offscreen cluster progress", label);
    } else if (msg.type === "loaded") {
      render({ state: "ready", progress: 1 });
      liveDebug("Offscreen model loaded");
    } else if (msg.type === "error") {
      render({ state: "error", message: msg.error });
      liveDebug("Offscreen model error", msg.error);
    }
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.aiStatus) {
    render(changes.aiStatus.newValue);
    noteLiveAiStatus(changes.aiStatus.newValue);
  }
  if (changes.aiTaskStatus) {
    renderAiTaskStatus(changes.aiTaskStatus.newValue);
    noteLiveAiTaskStatus(changes.aiTaskStatus.newValue);
  }
  if (changes.lastAiClusterPlan) {
    noteLivePlan(changes.lastAiClusterPlan.newValue);
  }
  if (changes.lastOrganizeResult) {
    noteLiveResult(changes.lastOrganizeResult.newValue);
  }
  if (changes.lastExtensionError) {
    noteLiveError(changes.lastExtensionError.newValue);
  }
  if (changes.debugLogs) {
    const logs = Array.isArray(changes.debugLogs.newValue) ? changes.debugLogs.newValue : [];
    appendStoredDebugLogs(logs);
  }
});

init();
