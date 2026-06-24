// Options controller. Talks to the service worker; reflects live AI status.
import { DEFAULT_CLUSTER_GUIDANCE } from "./categorize.js";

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

// What each local model is good at + how heavy it is. Bigger = better at
// clustering tabs into a few broad groups, but more likely to hit "GPU device lost".
const MODEL_INFO = {
  "gemma3-1b-it-q4f16_1-MLC":
    "Newest small model (~0.7 GB). Fast labeling, light clustering. Good when memory is tight.",
  "Llama-3.2-1B-Instruct-q4f16_1-MLC":
    "Tiny and fast (~0.9 GB). Decent labels, limited clustering.",
  "Qwen2.5-1.5B-Instruct-q4f16_1-MLC":
    "Safe default (~1.6 GB). Good speed/memory balance and least likely to crash the GPU; okay labels, limited clustering.",
  "gemma-2-2b-it-q4f16_1-MLC":
    "Lightweight, reliable general labeler (~1.9 GB). Modest clustering.",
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
function renderModelInfo() {
  const el = $("modelInfo");
  if (el) el.textContent = MODEL_INFO[$("localModel").value] || "";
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
  $("localModel").value = settings.ai.localModel;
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

  // network grouping (IP rules, same format as custom rules)
  $("networkRules").value = rulesToText(settings.networkRules);
  $("saveNetworkRules").addEventListener("click", onSaveNetwork);

  // custom rules
  $("customRules").value = rulesToText(settings.customRules);
  $("saveRules").addEventListener("click", onSaveRules);

  // clustering prompt (advanced)
  $("clusterPrompt").value = settings.prompts?.cluster?.trim() ? settings.prompts.cluster : DEFAULT_CLUSTER_GUIDANCE;
  $("clusterPrompt").addEventListener("input", queuePromptSave);
  $("savePrompt").addEventListener("click", onSavePrompt);
  $("resetPrompt").addEventListener("click", onResetPrompt);
  $("runAiPromptNow").addEventListener("click", onRunAiPromptNow);

  $("testCluster").addEventListener("click", onTestCluster);
  $("applyCluster").addEventListener("click", onApplyCluster);
  $("refreshDebug").addEventListener("click", refreshDebug);
  $("runGroupTest").addEventListener("click", runGroupTest);
  $("saveDebugTxt").addEventListener("click", saveDebugTxt);
  $("copyDebug").addEventListener("click", copyDebug);
  $("clearDebug").addEventListener("click", clearDebug);

  reflectEnabled();
  reflectProvider(settings.ai.provider);
  reflectCloudProvider(c.provider);
  render(state.aiStatus);
  renderAiTaskStatus(state.aiTaskStatus);
  startAiTaskTicker();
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
  $("aiBody").classList.toggle("disabled", !$("aiEnabled").checked);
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
  await send({ type: "ai-load", model }, 10000);
}

async function onLoadModel() {
  await saveAi({ localModel: $("localModel").value });
  render({ state: "loading", progress: 0, message: "Starting…" });
  await send({ type: "ai-load", model: $("localModel").value });
}

async function onRunAiPromptNow() {
  const btn = $("runAiPromptNow");
  const out = $("runAiPromptStatus");
  btn.disabled = true;
  out.textContent = "Starting prompt run...";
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
    btn.disabled = false;
  }
}

function render(status) {
  if (!status) return;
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
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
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
  apply.classList.add("hidden");
  apply.disabled = true;
  apply.textContent = "Apply AI groups";
  out.classList.remove("hidden");
  out.textContent = "Running... (this calls the model twice; large/local models can take a bit)";
  let r;
  try {
    r = await send({ type: "ai-diagnose" }, 180000);
  } catch (error) {
    out.textContent = `ERROR: ${error?.message || String(error)}`;
    return;
  }
  const i = r?.info || {};
  const lines = [];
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
      lines.push("");
      lines.push("Diagnostic only - no tabs were changed yet. Click Apply AI groups to update the tab strip.");
      if (assigned > 0) {
        apply.classList.remove("hidden");
        apply.disabled = false;
        apply.textContent = `Apply ${assigned} AI groups`;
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
  out.textContent = `${out.textContent}\n\nApplying AI groups to the current window...`;
  const startedAt = Date.now();
  const timers = [
    setTimeout(() => { out.textContent = `${out.textContent}\nStill working - local models can take a minute on 20+ tabs.`; }, 12000),
    setTimeout(() => { out.textContent = `${out.textContent}\nStill working - waiting for the local model/grouping result.`; }, 35000),
  ];
  const clearTimers = () => timers.splice(0).forEach((timer) => clearTimeout(timer));
  try {
    const r = await send({ type: "ai-diagnose", apply: true }, 300000);
    clearTimers();
    if (r?.ok === false) throw new Error(r.error || "Apply failed");
    const i = r?.info || {};
    if (i.error) throw new Error(i.error);
    const assigned = Array.isArray(i.labels) ? i.labels.filter(Boolean).length : 0;
    const groups = i.appliedGroups ?? i.groups ?? 0;
    const appliedTabs = i.appliedTabs ?? 0;
    const seconds = Math.max(1, Math.round(((i.durationMs || (Date.now() - startedAt)) / 1000)));
    out.textContent = `${out.textContent}\nAPPLIED - ${appliedTabs}/${i.tabs ?? assigned} tabs are now in ${groups} groups. (${seconds}s)`;
    out.textContent = `${out.textContent}\nGrouping API calls: ${i.groupOps ?? 0}`;
    if (i.groupErrors?.length) {
      out.textContent = `${out.textContent}\nGrouping errors:\n  - ${i.groupErrors.join("\n  - ")}`;
    }
    if (!appliedTabs) {
      apply.disabled = false;
      apply.textContent = "Try apply again";
    } else {
      apply.textContent = "Applied";
    }
  } catch (error) {
    clearTimers();
    out.textContent = `${out.textContent}\nERROR applying groups: ${error?.message || String(error)}`;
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
  try {
    const r = await send({ type: "debug-state" }, 15000);
    if (r?.ok === false) throw new Error(r.error || "Debug state failed");
    lastDebugText = formatDebugReport(r.debug || {});
    out.textContent = lastDebugText;
  } catch (error) {
    lastDebugText = `ERROR loading debug info: ${error?.message || String(error)}`;
    out.textContent = lastDebugText;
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
    $("debugOut").textContent = "Cleared debug logs.";
  }
}

// ---------- clustering prompt ----------
async function onSavePrompt() {
  clearTimeout(promptSaveTimer);
  await send({ type: "saveSettings", settings: { prompts: { cluster: $("clusterPrompt").value } } });
  flashPrompt("Saved ✓");
}
async function onResetPrompt() {
  clearTimeout(promptSaveTimer);
  $("clusterPrompt").value = DEFAULT_CLUSTER_GUIDANCE;
  await send({ type: "saveSettings", settings: { prompts: { cluster: "" } } });
  flashPrompt("Reset to default");
}
function queuePromptSave() {
  clearTimeout(promptSaveTimer);
  $("promptSaved").textContent = "Saving...";
  promptSaveTimer = setTimeout(async () => {
    try {
      await send({ type: "saveSettings", settings: { prompts: { cluster: $("clusterPrompt").value } } });
      flashPrompt("Saved ✓");
    } catch (error) {
      $("promptSaved").textContent = `Save failed: ${error?.message || String(error)}`;
    }
  }, 700);
}
function flashPrompt(msg) {
  $("promptSaved").textContent = msg;
  setTimeout(() => ($("promptSaved").textContent = ""), 1800);
}

// ---------- network grouping ----------
async function onSaveNetwork() {
  const rules = textToRules($("networkRules").value);
  await send({ type: "saveSettings", settings: { networkRules: rules } });
  $("networkRules").value = rulesToText(rules);
  $("networkSaved").textContent = "Saved ✓";
  setTimeout(() => ($("networkSaved").textContent = ""), 1800);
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
    if (msg.type === "progress") render({ state: "loading", progress: msg.progress, message: msg.text });
    else if (msg.type === "loaded") render({ state: "ready", progress: 1 });
    else if (msg.type === "error") render({ state: "error", message: msg.error });
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.aiStatus) render(changes.aiStatus.newValue);
  if (area === "local" && changes.aiTaskStatus) renderAiTaskStatus(changes.aiTaskStatus.newValue);
});

init();
