// Shared categorization engine.
// Strategy: a fast, offline keyword map handles the common web (ESPN -> Sports,
// GitHub -> Dev, ...). Unknown sites fall back to the site's own name, OR — when
// the user has turned on AI in Options — get a smart 1-2 word label from a local
// or cloud LLM (that path lives in background.js / offscreen.js).

// keyword (matched anywhere in hostname) -> category label
export const CATEGORY_RULES = [
  // Sports
  [["espn", "nfl", "nba", "mlb", "nhl", "fifa", "uefa", "bleacherreport", "sports", "athletic", "skysports", "cbssports"], "Sports"],
  // News
  [["cnn", "bbc", "nytimes", "reuters", "apnews", "washingtonpost", "guardian", "wsj", "bloomberg", "news", "npr", "aljazeera"], "News"],
  // Email
  [["gmail", "mail.google", "outlook", "proton", "yahoo.mail", "fastmail", "icloud.com/mail"], "Email"],
  // Social
  [["twitter", "x.com", "facebook", "instagram", "reddit", "linkedin", "tiktok", "threads", "mastodon", "bsky", "snapchat"], "Social"],
  // Video
  [["youtube", "netflix", "hulu", "disneyplus", "vimeo", "twitch", "primevideo", "max.com", "peacock"], "Video"],
  // Music / Audio
  [["spotify", "soundcloud", "pandora", "music.apple", "music.youtube", "bandcamp", "tidal", "audible"], "Music"],
  // Shopping
  [["amazon", "ebay", "etsy", "walmart", "target", "bestbuy", "aliexpress", "shopify", "wayfair", "costco"], "Shopping"],
  // Dev
  [["github", "gitlab", "bitbucket", "stackoverflow", "stackexchange", "npmjs", "dev.to", "developer.mozilla", "mdn", "codepen", "vercel", "netlify", "readthedocs"], "Dev"],
  // Work / Docs
  [["docs.google", "drive.google", "sheets.google", "notion", "slack", "asana", "trello", "atlassian", "jira", "confluence", "monday.com", "clickup", "airtable", "figma", "office.com", "sharepoint"], "Work"],
  // Finance
  [["chase", "bankofamerica", "wellsfargo", "paypal", "fidelity", "robinhood", "schwab", "vanguard", "mint", "coinbase", "americanexpress", "capitalone"], "Finance"],
  // Travel
  [["expedia", "booking.com", "airbnb", "tripadvisor", "kayak", "united.com", "delta.com", "southwest", "marriott", "hilton", "vrbo"], "Travel"],
  // AI
  [["chat.openai", "chatgpt", "claude.ai", "anthropic", "gemini.google", "bard", "perplexity", "huggingface", "midjourney", "poe.com", "copilot.microsoft"], "AI"],
  // Learning
  [["coursera", "udemy", "khanacademy", "edx", "duolingo", "brilliant", "skillshare", "pluralsight", "codecademy"], "Learning"],
  // Reference
  [["wikipedia", "wiktionary", "britannica", "wolframalpha", "archive.org"], "Reference"],
  // Search
  [["google.com/search", "bing.com", "duckduckgo", "ecosia", "startpage"], "Search"],
  // Cloud / Infra
  [["aws.amazon", "console.aws", "portal.azure", "cloud.google", "digitalocean", "cloudflare", "heroku"], "Cloud"],
  // Gaming
  [["steampowered", "epicgames", "roblox", "ign", "twitch.tv/directory", "playstation", "xbox", "nintendo"], "Gaming"],
];

// "https://mail.google.com/..." -> "google" -> "Google"
function titleCase(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// Default network-grouping rules, edited as "CIDR = Label" lines like custom
// rules. Each line is one tab group.
export const DEFAULT_NETWORK_RULES = {
  "10.0.0.0/8": "Local Network",
  "172.16.0.0/12": "Local Network",
  "192.168.0.0/16": "Local Network",
  "100.64.0.0/10": "Tailscale",
};

function ipToInt(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const o = Number(part);
    if (!Number.isInteger(o) || o < 0 || o > 255) return null;
    n = n * 256 + o;
  }
  return n >>> 0;
}

// Is `ip` inside `cidr` (e.g. "10.0.0.0/8")? A bare IP with no /bits means /32.
function inCidr(ip, cidr) {
  const slash = cidr.indexOf("/");
  const range = slash === -1 ? cidr : cidr.slice(0, slash);
  const bits = slash === -1 ? 32 : parseInt(cidr.slice(slash + 1), 10);
  const ipInt = ipToInt(ip), rangeInt = ipToInt(range);
  if (ipInt === null || rangeInt === null || isNaN(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipInt & mask) >>> 0) === ((rangeInt & mask) >>> 0);
}

// Returns a configured label for a raw IP host, or null. Rules are checked top to
// bottom, first match wins. Each pattern is a CIDR (or a bare IP).
export function classifyIp(host, networkRules = DEFAULT_NETWORK_RULES) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(host))) return null;
  for (const [pattern, label] of Object.entries(networkRules || {})) {
    if (!label || typeof label !== "string") continue;
    const p = String(pattern).trim();
    if (p && inCidr(host, p)) return label;
  }
  return null;
}
export function siteNameFromUrl(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.replace(/^www\./, "");
    if (!host) return null;
    // raw IPs are named by the network rules in heuristicCategory; here just keep them
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return host;
    const parts = host.split(".").filter(Boolean);
    // single-label internal host (e.g. "eclnpve01", "wolfstack") -> capitalize it
    if (parts.length <= 1) return titleCase(parts[0] || host);
    // pick the registrable label (second-to-last for x.co.uk, else first-of-last-two)
    const tlds3 = new Set(["co.uk", "com.au", "co.jp", "co.nz", "com.br", "co.in"]);
    const lastTwo = parts.slice(-2).join(".");
    const name = tlds3.has(lastTwo) && parts.length >= 3 ? parts[parts.length - 3] : parts[parts.length - 2] || parts[0];
    return titleCase(name);
  } catch {
    return null;
  }
}

// Returns { label, source } where source is "rule" | "site" | null.
export function heuristicCategory(url, customRules = {}, networkRules = DEFAULT_NETWORK_RULES) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return { label: null, source: null };
    const host = u.hostname.replace(/^www\./, "");
    const haystack = (u.hostname + u.pathname).toLowerCase();

    // 1) user-defined overrides win (domain substring -> label)
    for (const [needle, label] of Object.entries(customRules)) {
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && classifyIp(host, { [needle]: label })) {
        return { label, source: "rule" };
      }
      if (needle && haystack.includes(needle.toLowerCase())) {
        return { label, source: "rule" };
      }
    }
    // 2) configured IP ranges (private / Tailscale) — these are deterministic rules
    const ipLabel = classifyIp(host, networkRules);
    if (ipLabel) return { label: ipLabel, source: "rule" };
    // 3) built-in keyword rules
    for (const [needles, label] of CATEGORY_RULES) {
      if (needles.some((n) => haystack.includes(n))) {
        return { label, source: "rule" };
      }
    }
    // 4) no category match -> use the site's own name
    const name = siteNameFromUrl(url);
    return { label: name, source: name ? "site" : null };
  } catch {
    return { label: null, source: null };
  }
}

// Prompt used for both local and cloud LLMs. Kept tiny for speed.
// Asks for a short, human "workspace" name (broad, but can be descriptive).
export function categorizationPrompt(domain, title) {
  return (
    `Give a short, human workspace name (1-3 words) for the kind of site below.\n` +
    `Examples: "Sports", "Dev Tools", "Network & Infrastructure", ` +
    `"Learning & Research", "Lab & Server Management", "Finance".\n` +
    `Group broadly. If it's an internal tool, app, or server, use its product or ` +
    `company name only. IGNORE IP addresses, ports, and instance numbers so every ` +
    `instance of the same app shares ONE name (e.g. Technitium DNS on any IP -> ` +
    `"Technitium DNS"). If the site belongs to a known vendor or product family, use ` +
    `that vendor/brand (e.g. community.ui.com and a UniFi controller -> "UniFi"). ` +
    `Never answer "Unknown".\n` +
    `Website: ${domain}\n` +
    (title ? `Page title: ${title}\n` : "") +
    `Reply with ONLY the name.`
  );
}

// Labels that mean "I don't know" — reject these so we fall back to the site name
// instead of dumping unrelated tabs into one "Unknown" group.
const JUNK_LABELS = new Set([
  "unknown", "other", "others", "misc", "miscellaneous", "none", "n/a", "na",
  "uncategorized", "uncategorised", "category", "website", "webpage", "web",
  "site", "page", "login", "general", "internet", "untitled", "default",
]);

// LLMs sometimes wrap the answer in punctuation or a sentence; clean it up.
export function cleanLabel(raw) {
  if (!raw) return null;
  let s = String(raw).trim().split("\n")[0];
  s = s.replace(/^\d+[.)]\s+/, "");                  // strip a leading "1. " from batch replies
  // strip a leading IP / port / instance prefix so "125.101 — Technitium DNS"
  // and "105.101 — Technitium DNS" both collapse to "Technitium DNS"
  s = s.replace(/^[\d.:]+\s*[—–\-]\s*/, "");
  s = s.replace(/^["'`*\s\-:.]+|["'`*\s\-:.]+$/g, "");
  // allow short descriptive names like "Networking & IT Infrastructure"
  const words = s.split(/\s+/).slice(0, 5).join(" ");
  if (!words || words.length > 36) return null;
  const out = words.charAt(0).toUpperCase() + words.slice(1);
  if (JUNK_LABELS.has(out.toLowerCase())) return null;
  return out;
}

// One prompt that categorizes many sites at once — far faster than N calls on a
// local model, so groups don't pop in one-by-one.
export function batchCategorizationPrompt(items) {
  const lines = items
    .map((it, i) => `${i + 1}. ${it.domain}${it.title ? ` — ${it.title}` : ""}`)
    .join("\n");
  return (
    `Give each website below a short, human workspace name (1-3 words). ` +
    `Examples: Sports, Dev Tools, "Network & Infrastructure", "Learning & Research", ` +
    `"Lab & Server Management", Finance, Media. Group broadly. If a site is an internal ` +
    `tool, server, or app, use its product or company name only — IGNORE IP addresses, ` +
    `ports, and instance numbers so every instance shares ONE name. Sites from the same ` +
    `vendor or product family should share the same name (e.g. community.ui.com and a ` +
    `UniFi controller -> "UniFi"). Never answer "Unknown".\n\n` +
    `${lines}\n\n` +
    `Reply with exactly one line per site, in the same order, formatted as ` +
    `"<number>. <Name>". Output nothing else.`
  );
}

// Holistic clustering: the model sees ALL tabs at once and sorts them into a few
// broad workspaces (reusing names), instead of one group per site.
export function clusterPrompt(items, guidance = "") {
  const g = (guidance && guidance.trim()) || (
    `Organize these browser tabs into a SMALL number of broad, useful workspace groups ` +
    `(aim for about 5-9 total — never one group per site). Related sites MUST share a group, e.g.:\n` +
    `- Tailscale, router admin, Cloudflare, pfSense -> "Networking & Infrastructure"\n` +
    `- ChatGPT, OpenRouter, DeepMind, Claude -> "AI Tools"\n` +
    `- a hosting panel, VPS, server dashboards -> "Servers & Hosting"\n` +
    `Use short descriptive names (2-4 words). Reuse the SAME name across related tabs.`
  );
  const lines = items
    .map((it, i) => `${i + 1}. ${it.domain}${it.title ? ` — ${it.title}` : ""}`)
    .join("\n");
  return (
    `${g}\n\n` +
    `Choose concise group names that describe the task or intent, not just the website domain.\n` +
    `Good names look like "Job Search", "Tab Extension", "HomePod Shopping", "Word Help", or "AI Research".\n\n` +
    `Tabs:\n${lines}\n\n` +
    `Return exactly one line per tab, in order, formatted "<number>. <Group Name>". ` +
    `Do not return a category list by itself; every tab number must have a group name. ` +
    `Output nothing else.`
  );
}

function promptSafeText(text) {
  return String(text || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[\r\n]+/g, " ")
    .replace(/["`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// Group-first clustering. This is better for manual "Group My Tabs" because the
// model has to form actual buckets instead of repeating a label for each row.
export function clusterGroupPlanPrompt(items, guidance = "") {
  const g = (guidance && guidance.trim()) || (
    `Organize these browser tabs into a SMALL number of broad, useful workspace groups ` +
    `(aim for about 5-9 total — never one group per site). Related sites MUST share a group, e.g.:\n` +
    `- Tailscale, router admin, Cloudflare, pfSense -> "Networking & Infrastructure"\n` +
    `- ChatGPT, OpenRouter, DeepMind, Claude -> "AI Tools"\n` +
    `- shopping carts, Best Buy, Amazon, product searches -> "Shopping"\n` +
    `Use short descriptive names (2-4 words).`
  );
  const lines = items
    .map((it) => (
      `  - id: ${it.id} | domain: ${promptSafeText(it.domain)} | ` +
      `title: "${promptSafeText(it.title)}" | url: ${promptSafeText(it.url)}` +
      (it.lastAccessRank ? ` | recency: #${it.lastAccessRank}` : "")
    ))
    .join("\n");
  return (
    `${g}\n\n` +
    `Return ONLY valid JSON. No markdown. No explanation.\n` +
    `Format: [{"name":"Group Name","tabIds":[123,456]}]\n\n` +
    `Rules:\n` +
    `- Every id from the tab list must appear in exactly one group.\n` +
    `- Use the numeric id values exactly as shown; do not invent ids.\n` +
    `- Group names should describe the task or intent, not just the website domain.\n` +
    `- Prefer a few useful groups over one huge catch-all group.\n\n` +
    `Tabs:\n${lines}`
  );
}

function extractJsonArray(raw) {
  const text = String(raw || "").trim();
  const codeBlock = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  if (codeBlock) return codeBlock[1].trim();
  const first = text.indexOf("[");
  const last = text.lastIndexOf("]");
  if (first !== -1 && last > first) return text.slice(first, last + 1);
  return text;
}

export function parseGroupPlan(raw, items) {
  const validIds = new Set(items.map((it) => Number(it.id)).filter((id) => Number.isInteger(id)));
  const assigned = new Set();
  let parsed = null;
  try {
    parsed = JSON.parse(extractJsonArray(raw));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const groups = [];
  for (const group of parsed) {
    if (!group || typeof group !== "object") continue;
    const label = cleanLabel(group.name || group.label || group.group || group.title);
    const rawIds = Array.isArray(group.tabIds)
      ? group.tabIds
      : Array.isArray(group.tabs)
        ? group.tabs
        : Array.isArray(group.ids)
          ? group.ids
          : [];
    const tabIds = [];
    for (const rawId of rawIds) {
      const id = typeof rawId === "object" && rawId !== null ? Number(rawId.id) : Number(rawId);
      if (!Number.isInteger(id) || !validIds.has(id) || assigned.has(id)) continue;
      assigned.add(id);
      tabIds.push(id);
    }
    if (label && tabIds.length) groups.push({ name: label, tabIds });
  }

  if (groups.length) {
    const missing = items.map((it) => Number(it.id)).filter((id) => validIds.has(id) && !assigned.has(id));
    if (missing.length) groups.push({ name: "Review", tabIds: missing });
  }
  return groups;
}

export function labelsFromGroupPlan(items, groups) {
  const byId = new Map(items.map((it, index) => [Number(it.id), index]));
  const labels = new Array(items.length).fill(null);
  for (const group of groups || []) {
    const label = cleanLabel(group?.name);
    if (!label || !Array.isArray(group.tabIds)) continue;
    for (const rawId of group.tabIds) {
      const index = byId.get(Number(rawId));
      if (index !== undefined && labels[index] === null) labels[index] = label;
    }
  }
  return labels;
}

export function groupPlanFromLabels(items, labels) {
  const byLabel = new Map();
  for (let i = 0; i < items.length; i++) {
    const label = cleanLabel(labels?.[i]);
    const id = Number(items[i]?.id);
    if (!label || !Number.isInteger(id)) continue;
    const key = label.toLowerCase();
    if (!byLabel.has(key)) byLabel.set(key, { name: label, tabIds: [] });
    byLabel.get(key).tabIds.push(id);
  }
  return [...byLabel.values()];
}

export const ORGANIZE_METHODS = ["category", "lastAccess", "prediction", "az"];

export const DEFAULT_PROMPT_PROFILES = [
  {
    id: "category",
    name: "Category",
    method: "category",
    text:
      `Propose a SHORT list of broad workspace categories (aim for 5-8 total) that ` +
      `together cover ALL the tabs below. Related sites MUST fall under the same category, e.g.:\n` +
      `- Tailscale, router admin, Cloudflare, pfSense -> "Networking & Infrastructure"\n` +
      `- ChatGPT, OpenRouter, DeepMind, Claude -> "AI Tools"\n` +
      `- a hosting panel, VPS, server dashboards -> "Servers & Hosting"\n` +
      `Use short names (2-4 words). Do NOT make a category for a single site.`,
  },
  {
    id: "lastAccess",
    name: "Last Access",
    method: "lastAccess",
    text:
      `Group tabs into a SHORT list of broad workspaces (aim for 5-8 total), with ` +
      `the currently active or recently used work represented as focused groups. ` +
      `Related sites still MUST share one group; do not create one group per site. ` +
      `Use clear names like "Current Work", "AI Tools", "Networking & Infrastructure", ` +
      `"Servers & Hosting", or "Research".`,
  },
  {
    id: "prediction",
    name: "Prediction",
    method: "prediction",
    text:
      `Infer the user's likely tasks or projects from the tabs and organize them ` +
      `into a SHORT list of broad workspace groups (aim for 5-8 total). Prefer intent ` +
      `over domain: group related docs, tools, searches, dashboards, and chats under ` +
      `the same project-like name. Use short names (2-4 words), and avoid vague groups ` +
      `like Misc, Other, or Stuff.`,
  },
  {
    id: "az",
    name: "A-Z",
    method: "az",
    text:
      `Create a SHORT list of broad, alphabetically friendly workspace categories ` +
      `(aim for 5-8 total). Use stable names that will sort cleanly A-Z, such as ` +
      `"AI Tools", "Development", "Finance", "Networking & Infrastructure", ` +
      `"Research", "Servers & Hosting", and "Shopping". Related sites MUST share ` +
      `one group; never make one group per site.`,
  },
];

export const DEFAULT_CLUSTER_GUIDANCE = DEFAULT_PROMPT_PROFILES[0].text;

export function defaultPromptForMethod(method = "category") {
  return (
    DEFAULT_PROMPT_PROFILES.find((profile) => profile.method === method)?.text ||
    DEFAULT_CLUSTER_GUIDANCE
  );
}

// Two-step clustering. Step 1: have the model commit to a SHORT category set.
export function clusterCategoriesPrompt(items, guidance) {
  const g = (guidance && guidance.trim()) || DEFAULT_CLUSTER_GUIDANCE;
  const lines = items
    .map((it, i) => `${i + 1}. ${it.domain}${it.title ? ` — ${it.title}` : ""}`)
    .join("\n");
  return `${g}\n\nTabs:\n${lines}\n\nOutput ONLY the category names, one per line. Nothing else.`;
}

// Step 2: force each tab into ONE of the chosen categories.
export function clusterAssignPrompt(items, categories) {
  const catList = categories.map((c) => `- ${c}`).join("\n");
  const lines = items
    .map((it, i) => `${i + 1}. ${it.domain}${it.title ? ` — ${it.title}` : ""}`)
    .join("\n");
  return (
    `Assign each tab below to EXACTLY ONE of these categories (use the names verbatim, ` +
    `never invent new ones):\n${catList}\n\n` +
    `Tabs:\n${lines}\n\n` +
    `Return exactly one line per tab, in order, formatted "<number>. <Category>". ` +
    `Output nothing else.`
  );
}

// Light cleanup for cluster category names — keeps catch-alls like "General"
// and "Miscellaneous" that the per-site junk filter would otherwise reject.
function lightClean(s) {
  if (!s) return null;
  const raw = String(s).trim();
  if (!raw || /<\/?think>/i.test(raw)) return null;
  if (/^(constraint|task|rule|rules|format|return|output|candidate categories|tabs|related sites|here are)\b/i.test(raw)) return null;
  if (/\b(must|never|exactly|json|markdown|numbering|category names|category list|propose a short list)\b/i.test(raw)) return null;
  let out = raw.replace(/^[-*•\d.)\s]+/, "").trim();
  out = out.replace(/^["'`*:.]+|["'`*:.]+$/g, "").trim();
  if (!out || /^<\/?think>$/i.test(out)) return null;
  if (/^(constraint|task|rule|rules|format|return|output|candidate categories|tabs|here are)\b/i.test(out)) return null;
  const words = out.split(/\s+/).slice(0, 5).join(" ");
  if (!words || words.length > 36) return null;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Turn a category-list reply into a clean, de-duplicated array.
export function parseCategoryList(text) {
  if (!text) return [];
  const out = [];
  let inThinking = false;
  for (const line of String(text).split("\n")) {
    if (/<think>/i.test(line)) {
      inThinking = true;
      continue;
    }
    if (/<\/think>/i.test(line)) {
      inThinking = false;
      continue;
    }
    if (inThinking) continue;
    const c = lightClean(line);
    if (c && !out.some((x) => x.toLowerCase() === c.toLowerCase())) out.push(c);
  }
  return out.slice(0, 12);
}

// Snap a model's assignment back onto the agreed category set (it sometimes drifts).
export function snapToCategory(label, categories) {
  if (!label) return null;
  const ll = label.toLowerCase();
  const exact = categories.find((c) => c.toLowerCase() === ll);
  if (exact) return exact;
  const part = categories.find(
    (c) => c.toLowerCase().includes(ll) || ll.includes(c.toLowerCase())
  );
  return part || label;
}

function categorySignalScore(item, category) {
  const signal = [item?.domain, item?.title, item?.url].join(" ").toLowerCase();
  const c = String(category || "").toLowerCase();
  let score = 0;
  const terms = c
    .split(/[^a-z0-9]+/i)
    .filter((term) => term.length >= 3 && !["and", "the", "for", "tools", "stuff"].includes(term));
  for (const term of terms) {
    if (signal.includes(term)) score += 3;
  }

  const groups = [
    [["network", "infrastructure"], /\b(tailscale|router|gateway|firewall|pfsense|opnsense|unifi|ubiquiti|cloudflare|dns|technitium|vpn|lan|wan|192\.168|10\.0|172\.16)\b/],
    [["ai"], /\b(chatgpt|openai|claude|anthropic|gemini|perplexity|openrouter|deepmind|huggingface|copilot|llm)\b/],
    [["server", "hosting"], /\b(proxmox|vps|server|hosting|hostinger|linode|digitalocean|hetzner|aws|azure|docker|portainer|nas|synology|truenas)\b/],
    [["tailscale"], /\btailscale\b/],
    [["unifi"], /\b(unifi|ubiquiti)\b/],
    [["development", "dev"], /\b(github|gitlab|stackoverflow|npm|code|developer|localhost)\b/],
    [["research", "reference"], /\b(search|google|bing|wikipedia|docs|article|learn|course|reddit)\b/],
    [["shopping"], /\b(amazon|ebay|etsy|walmart|target|bestbuy|shop|cart|product)\b/],
    [["finance"], /\b(bank|chase|fidelity|schwab|vanguard|paypal|coinbase|finance|invoice)\b/],
    [["media", "video"], /\b(youtube|netflix|hulu|twitch|video|music|spotify)\b/],
    [["email", "communication", "work"], /\b(gmail|outlook|mail|slack|teams|zoom|calendar)\b/],
  ];
  for (const [needles, re] of groups) {
    if (needles.some((needle) => c.includes(needle)) && re.test(signal)) score += 12;
  }
  return score;
}

function closestCategoryForItem(item, categories) {
  if (!categories?.length) return null;
  let best = categories[0];
  let bestScore = -1;
  for (const category of categories) {
    const score = categorySignalScore(item, category);
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }
  return best;
}

export function fillMissingCategoryAssignments(items, labels, categories) {
  const out = Array.isArray(labels) ? [...labels] : new Array(items.length).fill(null);
  if (!categories?.length) return out;
  for (let i = 0; i < items.length; i++) {
    if (!out[i]) out[i] = closestCategoryForItem(items[i], categories);
  }
  return out;
}

// Parse step-2 assignments ("3. AI Tools") and snap each onto the category set.
export function assignToCategories(text, count, categories, items = null) {
  const out = new Array(count).fill(null);
  for (const line of String(text || "").split("\n")) {
    const mt = line.match(/^\s*(\d+)[.)]\s*(.+)$/);
    if (mt) {
      const idx = parseInt(mt[1], 10) - 1;
      if (idx >= 0 && idx < count) out[idx] = snapToCategory(lightClean(mt[2]), categories);
    }
  }
  return items ? fillMissingCategoryAssignments(items, out, categories) : out;
}

// Parse a numbered batch reply ("1. Sports\n2. Dev") into an array aligned to count.
export function parseBatchReply(text, count) {
  const out = new Array(count).fill(null);
  if (!text) return out;
  for (const line of String(text).split("\n")) {
    const m = line.match(/^\s*(?:tab\s*)?(\d+)\s*(?:[.)]|[-:—–])\s*(.+)$/i);
    if (m) {
      const idx = parseInt(m[1], 10) - 1;
      if (idx >= 0 && idx < count) out[idx] = cleanLabel(m[2]);
    }
  }
  return out;
}

export function parseLabelLinesForItems(text, items) {
  const out = new Array(items.length).fill(null);
  if (!text) return out;
  const byTabId = new Map(items.map((it, index) => [Number(it.id), index]));
  for (const line of String(text).split("\n")) {
    const m = line.match(/^\s*(?:tab\s*)?(\d+)\s*(?:[.)]|[-:—–])\s*(.+)$/i);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    const byOrder = n >= 1 && n <= items.length ? n - 1 : undefined;
    const byId = byTabId.get(n);
    const idx = byId !== undefined ? byId : byOrder;
    if (idx !== undefined && idx >= 0 && idx < items.length) out[idx] = cleanLabel(m[2]);
  }
  return out;
}
