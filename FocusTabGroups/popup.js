// Popup controller.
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
let state = null;

function groupTitle(group) {
  return group?.title || "Untitled";
}

const MODEL_NAMES = {
  "gemma3-1b-it-q4f16_1-MLC": "Gemma 3 1B",
  "Llama-3.2-1B-Instruct-q4f16_1-MLC": "Llama 3.2 1B",
  "Qwen2.5-1.5B-Instruct-q4f16_1-MLC": "Qwen2.5 1.5B",
  "gemma-2-2b-it-q4f16_1-MLC": "Gemma 2 2B",
  "Llama-3.2-3B-Instruct-q4f16_1-MLC": "Llama 3.2 3B",
  "Hermes-3-Llama-3.2-3B-q4f16_1-MLC": "Hermes 3 3B",
  "Qwen2.5-3B-Instruct-q4f16_1-MLC": "Qwen2.5 3B",
  "Phi-4-mini-instruct-q4f16_1-MLC": "Phi-4 Mini",
  "Qwen3.5-4B-q4f16_1-MLC": "Qwen3.5 4B",
  "Mistral-7B-Instruct-v0.3-q4f16_1-MLC": "Mistral 7B",
  "Qwen2.5-7B-Instruct-q4f16_1-MLC": "Qwen2.5 7B",
  "Llama-3.1-8B-Instruct-q4f16_1-MLC": "Llama 3.1 8B",
};
function modelName(s) {
  if (s.settings.ai.provider === "cloud") return s.settings.ai.cloud.model || "cloud model";
  const id = s.aiStatus.model || s.settings.ai.localModel;
  return MODEL_NAMES[id] || id || "AI";
}

function aiReady(s) {
  if (!s.settings.ai.enabled) return false;
  if (s.settings.ai.provider === "cloud") return !!s.settings.ai.cloud.apiKey;
  return s.aiStatus.state === "ready" && s.aiStatus.model === s.settings.ai.localModel;
}

function hasClusterPrompt(s) {
  const prompts = s.settings.prompts || {};
  const method = s.settings.organizeMethod || "category";
  const ref = prompts.selectedByMethod?.[method] || `default:${method}`;
  return (
    !!prompts.cluster?.trim() ||
    !!prompts.byMethod?.[method]?.trim() ||
    ref.startsWith("custom:")
  );
}

function showResult(text, ok) {
  const el = $("result");
  el.textContent = text;
  el.classList.remove("hidden");
  el.classList.toggle("ok", !!ok);
}

function groupingFailureText(r) {
  if (!r?.tabs || r.groupedTabs) return "";
  const firstError = r.groupErrors?.[0] ? ` ${r.groupErrors[0]}` : "";
  return `Labels were made, but Edge grouped 0/${r.tabs} tabs.${firstError}`;
}

async function refresh() {
  try {
  state = await send({ type: "getPopupState" });
  if (!state?.settings) throw new Error("Background worker returned no settings.");
  const s = state.settings;

  $("enabled").checked = !!s.enabled;
  $("focusMode").checked = !!s.focusMode;

  document.querySelectorAll(".seg-pill").forEach((p) =>
    p.classList.toggle("active", p.dataset.method === s.organizeMethod)
  );

  // Primary button: before AI is loaded it groups by domain/rules only; once a
  // model is ready it uses the AI and shows which model.
  const ready = aiReady(state);
  if (ready) {
    $("groupTabsTitle").textContent = "✨ Group My Tabs";
    $("groupTabsSub").textContent = `AI loaded · Using ${modelName(state)}`;
  } else if (hasClusterPrompt(state)) {
    $("groupTabsTitle").textContent = "⊞ Group My Tabs";
    $("groupTabsSub").textContent = "Using saved prompt";
  } else {
    $("groupTabsTitle").textContent = "⊞ Group My Tabs";
    $("groupTabsSub").textContent = "By domain & rules";
  }
  hideHint();

  const ag = state.activeGroup || {};
  $("keepOpen").checked = !!ag.kept;
  $("keepLabel").textContent = ag.title ? `Keep "${ag.title}" open` : "Keep open";
  $("keepOpen").disabled = !ag.title;

  $("undo").classList.toggle("hidden", !state.canUndo);
  renderGroups(state.groups || []);
  } catch (error) {
    showFatalError(error);
  }
}

function renderGroups(groups) {
  const list = $("groupList");
  const meta = $("groupsMeta");
  if (!list || !meta) return;
  const totalTabs = groups.reduce((sum, group) => sum + (Number(group.tabCount) || 0), 0);
  meta.textContent = groups.length ? `${groups.length} groups · ${totalTabs} tabs` : "No groups";
  list.textContent = "";
  if (!groups.length) {
    const empty = document.createElement("div");
    empty.className = "group-empty";
    empty.textContent = "Run Group My Tabs to create groups.";
    list.appendChild(empty);
    return;
  }
  for (const group of groups) {
    const row = document.createElement("div");
    row.className = "group-row";

    const chip = document.createElement("button");
    chip.className = "group-chip";
    chip.type = "button";
    chip.dataset.groupId = String(group.id);
    chip.dataset.color = group.color || "grey";
    chip.dataset.active = group.active ? "true" : "false";
    chip.title = `${groupTitle(group)} · ${group.tabCount || 0} tab${group.tabCount === 1 ? "" : "s"}`;

    const twisty = document.createElement("span");
    twisty.className = "twisty";
    twisty.textContent = group.collapsed ? "▶" : "▼";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = groupTitle(group);
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = String(group.tabCount || 0);
    chip.append(twisty, name, count);
    chip.addEventListener("click", () => updateGroup(group.id, { collapsed: !group.collapsed }));

    const add = document.createElement("button");
    add.className = "group-action";
    add.type = "button";
    add.title = `New tab in ${groupTitle(group)}`;
    add.textContent = "+";
    add.addEventListener("click", () => addTabToGroup(group.id));

    const rename = document.createElement("button");
    rename.className = "group-action";
    rename.type = "button";
    rename.title = `Rename ${groupTitle(group)}`;
    rename.textContent = "✎";
    rename.addEventListener("click", () => renameGroup(group));

    row.append(chip, add, rename);
    list.appendChild(row);
  }
}

async function updateGroup(groupId, patch) {
  try {
    await send({ type: "group-update", groupId, patch }, 10000);
    await refresh();
  } catch (error) {
    showResult(error?.message || "Could not update group", false);
  }
}

async function addTabToGroup(groupId) {
  try {
    await send({ type: "group-new-tab", groupId }, 10000);
    await refresh();
  } catch (error) {
    showResult(error?.message || "Could not add tab", false);
  }
}

async function renameGroup(group) {
  const title = prompt("Group name", groupTitle(group));
  if (title === null) return;
  const clean = title.trim();
  if (!clean) return;
  await updateGroup(group.id, { title: clean });
}

function showFatalError(error) {
  const message = error?.message || String(error || "Unknown error");
  document.body.innerHTML = `
    <header>
      <div class="brand"><span class="logo">◎</span> Focus Tab Groups</div>
    </header>
    <section class="card">
      <h2>Extension not responding</h2>
      <p class="result">${escapeHtml(message)}</p>
      <p class="ai-hint">Reload Focus Tab Groups at chrome://extensions, then open the popup again.</p>
    </section>
    <footer><a href="#" id="openOptionsFallback">Settings…</a></footer>`;
  const link = $("openOptionsFallback");
  if (link) link.addEventListener("click", (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showHint(html) {
  const el = $("aiHint");
  el.innerHTML = html;
  el.classList.remove("hidden");
  const link = $("hintOpen");
  if (link) link.addEventListener("click", (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
}
function hideHint() { $("aiHint").classList.add("hidden"); }

async function runOrganize(btn, labelMode, busyText) {
  const original = btn.textContent;
  btn.textContent = busyText;
  btn.disabled = true;
  try {
    await send({ type: "organize", labelMode }, 120000);
    showResult("Done ✓", true);
    await refresh();
  } catch (error) {
    showResult(error?.message || "Organize failed", false);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

// ---- bindings ----
$("enabled").addEventListener("change", async () => {
  await send({ type: "saveSettings", settings: { enabled: $("enabled").checked } });
  await send({ type: "applyFocus" });
});
$("focusMode").addEventListener("change", async () => {
  await send({ type: "saveSettings", settings: { focusMode: $("focusMode").checked } });
  await send({ type: "applyFocus" });
});

document.querySelectorAll(".seg-pill").forEach((pill) => {
  pill.addEventListener("click", async () => {
    await send({ type: "saveSettings", settings: { organizeMethod: pill.dataset.method } });
    await refresh();
  });
});

$("groupTabs").addEventListener("click", async () => {
  // domain/rules until a model is ready or a saved prompt needs the prompt path
  const labelMode = aiReady(state) || hasClusterPrompt(state) ? "ai" : "auto";
  const title = $("groupTabsTitle");
  const original = title.textContent;
  title.textContent = labelMode === "ai" ? "✨ Working…" : "Organizing…";
  const startedAt = Date.now();
  const timers = [];
  const clearTimers = () => timers.splice(0).forEach((timer) => clearTimeout(timer));
  showResult(labelMode === "ai" ? "Local AI is grouping tabs…" : "Grouping is running…", true);
  if (labelMode === "ai") {
    timers.push(setTimeout(() => showResult("Still working — local models can take a minute on 20+ tabs.", true), 12000));
    timers.push(setTimeout(() => showResult("Still working — keep this window open; grouping will apply when the model finishes.", true), 35000));
    timers.push(setTimeout(() => showResult("Still working — the local model is slow but the job is still waiting for a result.", true), 75000));
  }
  $("groupTabs").disabled = true;
  let r;
  try {
    r = await send({ type: "organize", labelMode }, labelMode === "ai" ? 300000 : 30000);
    if (r?.ok === false) throw new Error(r.error || "Group My Tabs failed");
  } catch (error) {
    clearTimers();
    showResult(error?.message || "Group My Tabs failed", false);
    $("groupTabs").disabled = false;
    title.textContent = original;
    return;
  }
  clearTimers();
  $("groupTabs").disabled = false;
  title.textContent = original;

  if (labelMode === "ai") {
    const seconds = Math.max(1, Math.round(((r?.durationMs || (Date.now() - startedAt)) / 1000)));
    const groupingFailure = groupingFailureText(r);
    if (groupingFailure) {
      showResult(groupingFailure, false);
    } else if (r?.usedRuleFallback) {
      showResult(`Applied prompt profile: ${r.groups} group${r.groups === 1 ? "" : "s"} in ${seconds}s ✓`, true);
    } else if (r?.usedPrompt) {
      showResult(`Applied prompt profile: ${r.groups} group${r.groups === 1 ? "" : "s"} in ${seconds}s ✓`, true);
    } else if (r?.aiError) {
      showResult(`AI failed: ${r.aiError}. Grouped by site instead.`, false);
    } else if (!r?.usedAI) {
      showResult("AI not ready — grouped by site. Load a model in Settings.", false);
    } else if (r.aiLabels === 0) {
      showResult("AI returned nothing (model crashed?) — grouped by site. Check Settings status.", false);
    } else if (r.tabs && r.groups > Math.max(4, r.tabs * 0.6)) {
      showResult(`Made ${r.groups} groups from ${r.tabs} tabs — narrow. Try a bigger or cloud model.`, false);
    } else {
      showResult(`Grouped ${r.groupedTabs ?? r.tabs} tabs into ${r.actualGroups ?? r.groups} workspaces in ${seconds}s ✓`, true);
    }
  } else {
    showResult("Grouped by site & rules ✓", true);
  }
  await refresh();
});

$("orgDomain").addEventListener("click", (e) => runOrganize(e.currentTarget, "domain", "Organizing…"));

// "Find Duplicates" expands two choices; picking one runs that mode.
$("findDupes").addEventListener("click", () => {
  $("dupOptions").classList.toggle("hidden");
});
document.querySelectorAll("#dupOptions [data-mode]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    $("dupOptions").classList.add("hidden");
    try {
      const r = await send({ type: "findDuplicates", mode: btn.dataset.mode }, 30000);
      if (r?.count > 0) showResult(`Grouped ${r.count} duplicate tab${r.count > 1 ? "s" : ""}`, true);
      else showResult("No duplicates found", false);
      await refresh();
    } catch (error) {
      showResult(error?.message || "Duplicate check failed", false);
    }
  });
});

$("keepOpen").addEventListener("change", async () => {
  const r = await send({ type: "toggleKeepOpen" });
  if (r?.activeGroup) $("keepOpen").checked = !!r.activeGroup.kept;
});

$("undo").addEventListener("click", async (e) => {
  e.preventDefault();
  const r = await send({ type: "undo" });
  showResult(r?.ok ? "Reverted to previous grouping" : "Nothing to undo", !!r?.ok);
  await refresh();
});
$("ungroup").addEventListener("click", async (e) => { e.preventDefault(); await send({ type: "ungroupAll" }); showResult("Ungrouped all", true); await refresh(); });
$("resetCache").addEventListener("click", async (e) => {
  e.preventDefault();
  await send({ type: "clearCache" });
  showResult("Cleared learned names — re-organize to relabel", true);
});
$("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("openOptions2").addEventListener("click", (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

chrome.storage.onChanged.addListener((c, area) => { if (area === "local" && c.aiStatus) refresh(); });
if (chrome.tabGroups) {
  chrome.tabGroups.onCreated?.addListener(refresh);
  chrome.tabGroups.onUpdated?.addListener(refresh);
  chrome.tabGroups.onRemoved?.addListener(refresh);
  chrome.tabGroups.onMoved?.addListener(refresh);
}
chrome.tabs.onCreated?.addListener(refresh);
chrome.tabs.onRemoved?.addListener(refresh);
chrome.tabs.onMoved?.addListener(refresh);
chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.groupId !== undefined || changeInfo.title || changeInfo.url) refresh();
});

refresh();
