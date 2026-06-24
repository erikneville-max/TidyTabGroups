// Offscreen host for the local in-browser LLM (WebLLM / WebGPU).
// background.js spawns this document, tells it which model to load, and forwards
// categorization requests. All heavy lifting happens here, off the service worker.

import { CreateMLCEngine } from "./lib/web-llm.js";
import {
  categorizationPrompt,
  batchCategorizationPrompt,
  clusterPrompt,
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
} from "./categorize.js";

let engine = null;
let loadingModel = null;
let llmQueue = Promise.resolve();

function post(msg) {
  chrome.runtime.sendMessage({ from: "offscreen", ...msg });
}

// WebLLM engines are happier when chat completions are serialized. The options
// diagnostics and popup grouping can be clicked back-to-back, so queue local
// inference work instead of letting two completions collide.
function runLlmTask(task) {
  const next = llmQueue.catch(() => {}).then(task);
  llmQueue = next.catch(() => {});
  return next;
}

// A lost GPU device / freed instance means the model can no longer run. Drop the
// engine so the extension falls back to rules, and surface a clear message.
function handleEngineError(e) {
  const msg = e?.message || String(e);
  if (/device was lost|external instance|gpu|adapter|out of memory|oom/i.test(msg)) {
    engine = null;
    loadingModel = null;
    post({
      type: "error",
      error: "GPU device lost — try a smaller model (Qwen2.5 1.5B or Gemma 2 2B), close GPU-heavy tabs, then reload the model.",
    });
    return true;
  }
  return false;
}

// WebLLM can emit internal promise rejections when the GPU device drops out.
// Convert those into our clean error status instead of console "Uncaught" spam.
self.addEventListener("unhandledrejection", (ev) => {
  if (handleEngineError(ev.reason)) ev.preventDefault();
});

async function loadModel(modelId, attempt = 0) {
  if (loadingModel === modelId && engine) return;
  loadingModel = modelId;
  engine = null;
  try {
    if (!navigator.gpu) {
      throw new Error("WebGPU not available in this browser. Try Chrome 121+ with hardware acceleration on.");
    }
    engine = await CreateMLCEngine(modelId, {
      initProgressCallback: (p) => {
        // p = { progress: 0..1, text: "Fetching param..." }
        post({ type: "progress", progress: p.progress ?? 0, text: p.text || "" });
      },
    });
    post({ type: "loaded", model: modelId });
  } catch (e) {
    engine = null;
    // Downloads sometimes fail on the first try (network hiccup, CDN). WebLLM
    // caches the shards it already pulled, so a retry resumes rather than restarts.
    if (attempt < 2) {
      post({ type: "progress", progress: 0, text: `Download failed — retrying (${attempt + 2}/3)…` });
      await new Promise((r) => setTimeout(r, 1500));
      return loadModel(modelId, attempt + 1);
    }
    loadingModel = null;
    post({ type: "error", error: e?.message || String(e) });
  }
}

async function categorize(domain, title) {
  if (!engine) return null;
  return runLlmTask(async () => {
    if (!engine) return null;
    try {
    const prompt = categorizationPrompt(domain, title);
    const reply = await engine.chat.completions.create({
      messages: [{ role: "user", content: prompt }],
      max_tokens: 12,
      temperature: 0,
    });
    return cleanLabel(reply.choices?.[0]?.message?.content);
  } catch (e) {
    handleEngineError(e);
    return null;
  }
  });
}

// Classify many sites in a single inference — much faster than one call per tab.
async function categorizeBatch(items) {
  if (!engine || !items?.length) return (items || []).map(() => null);
  return runLlmTask(async () => {
    if (!engine) return (items || []).map(() => null);
    try {
    const prompt = batchCategorizationPrompt(items);
    const reply = await engine.chat.completions.create({
      messages: [{ role: "user", content: prompt }],
      max_tokens: 16 + items.length * 8,
      temperature: 0,
    });
    return parseBatchReply(reply.choices?.[0]?.message?.content, items.length);
  } catch (e) {
    handleEngineError(e);
    return items.map(() => null);
  }
  });
}

async function completeUnlocked(prompt, maxTokens, temperature) {
  const reply = await engine.chat.completions.create({
    messages: [{ role: "user", content: prompt }],
    max_tokens: maxTokens,
    temperature,
  });
  return reply.choices?.[0]?.message?.content;
}

// Fast clustering for the popup button: one model call returns a group plan.
// The Settings diagnostic still uses the slower two-step path so it can show
// proposed categories and raw step output.
async function clusterTabs(items, guidance) {
  if (!items?.length) return { labels: [], groups: [], raw: "" };
  if (!engine) {
    // status said "ready" but the engine is gone (recreated offscreen / lost device)
    post({ type: "error", error: "Model not loaded — open Settings and click Load model again." });
    return { labels: items.map(() => null), groups: [], raw: "" };
  }
  return runLlmTask(async () => {
    if (!engine) return { labels: items.map(() => null), groups: [], raw: "" };
    try {
    let raw = await completeUnlocked(clusterGroupPlanPrompt(items, guidance), 256 + items.length * 24, 0);
    let groups = parseGroupPlan(raw, items);
    let labels = labelsFromGroupPlan(items, groups);
    let parser = "json";
    if (!labels.filter(Boolean).length) {
      labels = parseLabelLinesForItems(raw, items);
      groups = groupPlanFromLabels(items, labels);
      parser = "label-lines";
    }
    if (!labels.filter(Boolean).length) {
      const rawCategories = await completeUnlocked(clusterCategoriesPrompt(items, guidance), 200, 0.3);
      const categories = parseCategoryList(rawCategories);
      let rawAssign = "";
      if (categories.length) {
        rawAssign = await completeUnlocked(clusterAssignPrompt(items, categories), 16 + items.length * 8, 0);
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
    return { labels, groups, raw: raw || "", parser };
  } catch (e) {
    handleEngineError(e);
    return { labels: items.map(() => null), groups: [], raw: "" };
  }
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen") return; // only handle messages aimed at us

  if (msg.type === "ai-load") {
    sendResponse({ started: true });   // ack now; progress streams via post()
    loadModel(msg.model);
    return; // sync response already sent
  }

  if (msg.type === "ai-categorize") {
    categorize(msg.domain, msg.title)
      .then((label) => sendResponse({ label }))
      .catch((e) => sendResponse({ label: null, error: e?.message }));
    return true; // async response
  }

  if (msg.type === "ai-categorize-batch") {
    categorizeBatch(msg.items)
      .then((labels) => sendResponse({ labels }))
      .catch((e) => sendResponse({ labels: [], error: e?.message }));
    return true; // async response
  }

  if (msg.type === "ai-cluster") {
    clusterTabs(msg.items, msg.guidance)
      .then((result) => sendResponse(result && Array.isArray(result.labels) ? result : { labels: result || [], groups: [], raw: "" }))
      .catch((e) => sendResponse({ labels: [], error: e?.message }));
    return true; // async response
  }

  if (msg.type === "ai-cluster-debug") {
    (async () => {
      if (!engine) return sendResponse({ error: "No model is loaded in the offscreen worker (engine is null). Load a model first." });
      try {
        const result = await runLlmTask(async () => {
        if (!engine) return { error: "No model is loaded in the offscreen worker (engine is null). Load a model first." };
        const raw1 = await completeUnlocked(clusterCategoriesPrompt(msg.items, msg.guidance), 200, 0.3);
        const categories = parseCategoryList(raw1);
        let raw2 = null, labels = null;
        if (categories.length >= 1) {
          raw2 = await completeUnlocked(clusterAssignPrompt(msg.items, categories), 16 + msg.items.length * 8, 0);
          labels = assignToCategories(raw2, msg.items.length, categories);
        }
        return { raw1, categories, raw2, labels };
        });
        sendResponse(result);
      } catch (e) {
        handleEngineError(e);
        sendResponse({ error: e?.message || String(e) });
      }
    })();
    return true;
  }
});
