// desktop-usage-panel — OpenCode Desktop GUI part.
//
// Adds a "Prism usage" tab to the session side region: summary cards, a
// per-model table with input/output/reasoning/cached tokens, average output
// TPS, average latency and estimated cost, plus a titled totals row. Windows:
// 24h / 7d / 30d / all. Data comes from the proxy's GET /usage endpoint.
//
// Loaded by the desktop from this prebuilt CommonJS bundle:
//   Function("require","module","exports", code)(sharedRequire, module, module.exports)
// `@opencode/plugin/gui` and `solid-js` are provided by the app at runtime.
//
// Plain DOM, no JSX and no build step: the panel builds its nodes once and
// updates them in place.
const { Plugin, Panel, MenuItem, Command, ComposerPill, Registry, Contract } = require("@opencode/plugin/gui");
const { createComponent, createEffect, createSignal, onCleanup } = require("solid-js");
const { insert } = require("solid-js/web");
const catalogRpc = { id: "prism.catalog", events: {}, methods: {
  sync: { input: { type: "object", additionalProperties: false }, output: { type: "array", items: { type: "string" } } },
} };
const schedulingRpc = { id:'prism.scheduling', events:{}, methods:{control:{input:{type:'object',required:['action','session'],properties:{action:{enum:['pause','resume','focus','unfocus']},session:{type:'string'},owner:{type:'string'}},additionalProperties:false},output:{type:'boolean'}}} };
// Mirrors the server's ProxyRpc (index.js): usage, status, keysList, keysUpdate,
// ping all go over this instead of raw fetch to 127.0.0.1, so the panel works
// the same whether it's running alongside the proxy or on a different machine.
// Deliberately absent here too: key reveal stays HTTP-only and loopback-restricted.
const panelObj = { type: "object", additionalProperties: true };
const panelRejected = {
  rejected: {
    type: "object",
    properties: { status: { type: "number" }, error: { type: "string" } },
    required: ["status", "error"],
    additionalProperties: false,
  },
};
const panelRpc = { id: "prism.panel", events: {}, methods: {
  gateways: { input: panelObj, output: panelObj },
  gatewaySave: { input: panelObj, output: panelObj, errors: panelRejected },
  gatewayDelete: { input: panelObj, output: panelObj, errors: panelRejected },
  gatewayModels: { input: panelObj, output: panelObj, errors: panelRejected },
  usage: { input: panelObj, output: panelObj },
  status: { input: panelObj, output: panelObj },
  limits: { input: panelObj, output: panelObj },
  keysList: { input: panelObj, output: panelObj },
  keysUpdate: { input: panelObj, output: panelObj, errors: panelRejected },
  ping: { input: panelObj, output: panelObj },
  pacing: { input: panelObj, output: panelObj },
} };
// RPC goes through ctx.client, which the docs say "changes after the server
// restarts" - but a GUI setup() runs once per Desktop window, and an already
// open window's ctx (captured once at setup time) was observed to stay dead
// after a server-side reload/restart even though ctx.client is read fresh on
// every call below; reopening the panel tab alone doesn't help either, since
// that only reruns render(), not setup(). Falling back to the same raw HTTP
// endpoints this RPC surface replaced keeps the panel working through that,
// without requiring the user to reopen the app. RPC is still tried first and
// is what actually lets the panel work with the proxy on a different machine.
async function httpJson(url, opts) {
  const r = await fetch(url, { cache: "no-store", ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return j;
}

// Live retry & rate state from the proxy's /status, per gateway. The default
// signal (`proxyStatus`) tracks the primary gateway; secondary gateways each
// get their own signal on demand.
const [proxyStatus, setProxyStatus] = createSignal(null);
const [planLimits, setPlanLimits] = createSignal(null);
const gatewayStatusSignals = new Map();
function statusSignalFor(gwId) {
  if (!gwId) return [proxyStatus, setProxyStatus];
  let pair = gatewayStatusSignals.get(gwId);
  if (!pair) {
    pair = createSignal(null);
    gatewayStatusSignals.set(gwId, pair);
  }
  return pair;
}
// Known configured gateways (from plugin options, gateways.json via RPC, and/or status().gateways).
const [knownGateways, setKnownGateways] = createSignal([]);
let lastSelectedGateway = null;
// Last fetched panel snapshots cached per gateway at module scope so switching
// sessions or tabs renders immediately with current data instead of flashing
// "…" / empty tables for 5s+.
function makeCache() {
  return { data: null, sessions: [], keys: [], pins: {}, slots: {}, overflowActive: {}, catalog: null, catalogDue: 0, keysFile: null };
}
const panelCache = makeCache();
const gatewayCaches = new Map();
function cacheFor(gwId) {
  if (!gwId) return panelCache;
  let c = gatewayCaches.get(gwId);
  if (!c) { c = makeCache(); gatewayCaches.set(gwId, c); }
  return c;
}

const WINDOWS = ["24u", "24h", "7d", "30d", "all"];

// Readable names for model ids. Unknown ids fall back to the id itself.
const MODEL_NAMES = {
  "claude-opus-4-5": "Claude Opus 4.5",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-sonnet-5": "Claude Sonnet 5",
  "deepseek-v4-flash": "DeepSeek V4 Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "grok-4.7": "Grok 4.7",
  "Kimi-K2.6": "Kimi K2.6",
  "Kimi-K2.7-Code": "Kimi K2.7 Code",
  "gpt-image-2": "GPT Image 2",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-5.6-terra": "GPT-5.6 Terra",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gpt-5.5": "GPT-5.5",
  "gpt-5.4": "GPT-5.4",
  "gpt-5.4-nano": "GPT-5.4 Nano",
  "gpt-5.1": "GPT-5.1",
  "gpt-5": "GPT-5",
  "gpt-4.1": "GPT-4.1",
  "gpt-4.1-mini": "GPT-4.1 Mini",
  "gpt-4.1-nano": "GPT-4.1 Nano",
  "gpt-4o": "GPT-4o",
  "gpt-4o-mini": "GPT-4o Mini",
  "gpt-chat-latest": "GPT Chat Latest",
  "o3-mini": "o3-mini",
};
const displayModel = (id) => MODEL_NAMES[id] || String(id || "");
// Shown in place of a saved key. The real value is only fetched on Show.
const KEY_MASK = "••••••••••••••••";
const COLUMNS = [
  { key: "model", label: "Model", align: "left" },
  { key: "requests", label: "Req", align: "right" },
  { key: "input", label: "Uncached", align: "right", title: "Input tokens not served from cache" },
  { key: "cached", label: "Cached", align: "right", title: "Input tokens served from cache; hover for the cache-hit percentage" },
  { key: "output", label: "Out", align: "right" },
  { key: "reasoning", label: "Reason", align: "right" },
  { key: "avgTps", label: "tok/s", align: "right",
    title: "Decode speed: output tokens after the first one ÷ time between the first and last streamed token. Excludes time to first token, and replies under 16 tokens." },
  { key: "ttftMs", label: "ttft", align: "right",
    title: "Time to first token: from sending the request to the first streamed text, averaged." },
  { key: "avgMs", label: "avg", align: "right",
    title: "Average total request time, start to finish." },
  { key: "cost", label: "$", align: "right" },
];

function fmt(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return String(v);
}

// Latencies are shown in seconds everywhere: 13888 ms reads as 13.888s, and
// anything under a second keeps three decimals so short calls stay readable.
function secs(ms) {
  const v = Number(ms) || 0;
  if (v <= 0) return "—";
  return (v / 1000).toFixed(3) + "s";
}

function inputBreakdown(stats) {
  const total = stats.input || 0;
  const measured = stats.inputReal ?? (stats.seeded ? 0 : total);
  const cached = Math.min(measured, stats.cachedReal ?? stats.cached ?? 0);
  const uncached = measured - cached;
  const unknown = Math.max(0, total - measured);
  const details = [`${total.toLocaleString()} total input`, `${uncached.toLocaleString()} uncached`, `${cached.toLocaleString()} cached`];
  if (measured) details.push(`${(100 * cached / measured).toFixed(1)}% cache hit rate on measured input`);
  if (unknown) details.push(`${unknown.toLocaleString()} input tokens with unknown cache status`);
  return { uncached, cached, unknown, title: details.join("\n") };
}

function tpsTitle(s) {
  if (!s || !s.avgTps) return "no streamed replies long enough to measure yet";
  return [
    `average ${s.avgTps} tok/s (all measured tokens ÷ all generation time)`,
    `mean of requests ${s.meanTps || 0} · median ${s.medTps || 0} · latest ${s.lastTps || 0}`,
    `${s.tpsN || 0} request(s) measured`,
  ].join("\n");
}

// "3m", "42s", "2h": how long a session has been quiet.
function idleText(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  return Math.floor(s / 3600) + "h";
}

function ttftTitle(s) {
  if (!s || !s.ttftMs) return "no streamed replies to measure yet";
  return `average over ${s.ttftN || 0} request(s)`;
}

function money(n) {
  const v = Number(n) || 0;
  if (v === 0) return "$0.00";
  if (v < 0.01) return "$" + v.toFixed(4);
  return "$" + v.toFixed(2);
}

// ---- odometer component ----------------------------------------------------
// Per-digit rolling animation for numbers. Accepts formatted strings like
// "4.7M", "$9.12", "373" — digits roll like a slot machine; non-digit
// characters (., $, k, M, B, etc) appear instantly as static text.
class Odometer {
  constructor() {
    this.el = document.createElement("span");
    this.el.className = "prism-odometer";
    // The rolling digit strips are decoration: without this a screen reader
    // reads all ten digits of every position. The owning cell/card carries
    // the accessible value instead (see ariaTarget).
    this.el.setAttribute("aria-hidden", "true");
    this.ariaTarget = null;
    this.label = "";
    this._value = "";
    this._digits = [];
  }

  // Set the displayed value. If it's different from the current value,
  // digits animate by rolling the track. New digits slide in from below;
  // removed digits slide out upward.
  setValue(text) {
    const next = String(text ?? "");
    if (next === this._value) return;
    const prev = this._value;
    this._value = next;
    if (this.ariaTarget) this.ariaTarget.setAttribute("aria-label", `${this.label}: ${next}`);

    const prevChars = prev.split("");
    const nextChars = next.split("");

    // Simple diff: we rebuild the whole element. For a smoother transition
    // we could do character-level diffing, but for numbers that change
    // every few seconds a full rebuild with transition is clean enough.
    this.el.textContent = "";
    this._digits = [];

    for (let i = 0; i < nextChars.length; i++) {
      const ch = nextChars[i];
      if (/\d/.test(ch)) {
        const digitEl = document.createElement("span");
        digitEl.className = "prism-odometer-digit";
        const track = document.createElement("span");
        track.className = "prism-odometer-track";
        // Build the strip 0-9 for rolling
        for (let d = 0; d <= 9; d++) {
          const s = document.createElement("span");
          s.textContent = String(d);
          track.appendChild(s);
        }
        digitEl.appendChild(track);
        this.el.appendChild(digitEl);
        this._digits.push({ el: digitEl, track, ch });

        // Force layout so the transition triggers on the next frame
        digitEl.offsetHeight;
        const targetDigit = Number(ch);
        track.style.transform = `translateY(-${targetDigit * 1.2}em)`;
      } else {
        const staticEl = document.createElement("span");
        staticEl.className = "prism-odometer-static";
        staticEl.textContent = ch;
        this.el.appendChild(staticEl);
        this._digits.push({ el: staticEl, static: true, ch });
      }
    }
  }
}

const BORDER = "1px solid var(--v2-border-border-muted)";
const PAUSE_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M4 3h2.5v10H4zm5.5 0H12v10H9.5z"/></svg>';
const PLAY_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.3v9.4L12.4 8z"/></svg>';
const PLUS_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const SLIDERS_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="5.5" cy="4.5" r="1.5" fill="currentColor"/><circle cx="10.5" cy="8" r="1.5" fill="currentColor"/><circle cx="6.5" cy="11.5" r="1.5" fill="currentColor"/></svg>';

const PROTOCOL_OPTIONS = [
  { value: "openai-compatible", label: "OpenAI Chat Completions (/chat/completions)" },
  { value: "openai-responses", label: "OpenAI Responses (/responses)" },
  { value: "anthropic-compatible", label: "Anthropic Messages (/messages)" },
];

function slugifyProviderId(text) {
  let s = String(text || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (s && !/^[a-z]/.test(s)) s = "p-" + s;
  return s.slice(0, 48);
}

// Formats positive integers with a space every 3 digits (e.g. 10000000 -> "10 000 000").
function formatSpacedInt(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

// Parses limit inputs accepting plain numbers, space/comma/underscore grouping
// ("10 000 000"), and k/m/b shorthand ("500k", "10m", "1.5m", "1b").
function parseLimitNumber(raw, label) {
  const t = String(raw || "").trim();
  if (!t) return null;
  const compact = t.replace(/[\s,_]+/g, "");
  const m = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(compact);
  if (!m) throw new Error(`${label} must be a number (e.g. 30, 500k, 10m, 10 000 000)`);
  const base = Number(m[1]);
  const mult = m[2] ? ({ k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] || 1) : 1;
  const val = Math.round(base * mult);
  if (!Number.isFinite(val) || val < 0) throw new Error(`${label} must be a non-negative number`);
  return val;
}

// Formats limit text live as the user types: expands k/m/b shorthand right away
// ("10m" -> "10 000 000") and groups pure integers every 3 digits, while leaving
// in-progress decimals like "1.5" untouched until the suffix or blur arrives.
function formatLimitInputLive(raw) {
  const s = String(raw || "");
  if (!s.trim()) return "";
  const compact = s.replace(/[\s,_]+/g, "");
  const suffixMatch = /^(\d+(?:\.\d+)?)([kmb])$/i.exec(compact);
  if (suffixMatch) {
    const mult = { k: 1e3, m: 1e6, b: 1e9 }[suffixMatch[2].toLowerCase()] || 1;
    const val = Math.round(Number(suffixMatch[1]) * mult);
    return val > 0 ? formatSpacedInt(val) : "0";
  }
  if (/^\d+$/.test(compact)) {
    const val = Number(compact);
    return val > 0 ? formatSpacedInt(val) : compact;
  }
  return s;
}

// Per-gateway UI state so switching between provider tabs preserves each
// provider's selected time range, key filter, disclosure state, and expansions.
const gatewayViewState = new Map();
function viewStateFor(gwId) {
  const key = gwId || "__primary__";
  let st = gatewayViewState.get(key);
  if (!st) {
    st = { win: "24u", keyView: "all", keysOpen: false, disabledOpen: false, expandedAgents: new Set(), expandedMetrics: new Set() };
    gatewayViewState.set(key, st);
  }
  return st;
}

// ---- Chat animation state (module-level, shared across all panels) --------
let _prismAnimStyle = null;
let _prismAnimObserver = null;
let _prismAnimRaf = 0;
let _prismAnimSettings = {
  masterEnabled: true,
  nativeTextFade: false,
  textFadeDuration: 350,
  codeFadeDuration: 300,
  stagger: 70,
  entranceEnabled: true,
  entranceDuration: 200,
  lift: 8,
};

// Tracks stable markdown-block keys so DOM replacements don't re-animate
const _prismSeenBlockKeys = new Set();
function _addSeenBlockKey(key) {
  if (!key) return;
  if (_prismSeenBlockKeys.size > 2000) {
    const arr = Array.from(_prismSeenBlockKeys).slice(-1000);
    _prismSeenBlockKeys.clear();
    arr.forEach(k => _prismSeenBlockKeys.add(k));
  }
  _prismSeenBlockKeys.add(key);
}

// The desktop key includes mode (e.g. ...:0:code → ...:0:full on completion).
// Strip the trailing mode so we still recognise the block after it transitions.
function _modeAgnosticBlockKey(key) {
  if (!key) return null;
  const parts = key.split(":");
  if (parts.length >= 4) {
    const last = parts[parts.length - 1];
    if (last === "code" || last === "full" || last === "live") {
      return parts.slice(0, -1).join(":");
    }
  }
  return key;
}

function _injectPrismAnimationStyles() {
  if (_prismAnimStyle) return;
  _prismAnimStyle = document.getElementById("prism-animation-style");
  if (_prismAnimStyle) return;
  _prismAnimStyle = document.createElement("style");
  _prismAnimStyle.id = "prism-animation-style";
  _prismAnimStyle.textContent = `
    /* Line-by-line left-to-right fade — matches Android chat behaviour */
    .prism-line-fade {
      opacity: 0;
      -webkit-mask-image: linear-gradient(to right, transparent 0%, black 35%, black 100%);
      -webkit-mask-size: 300% 100%;
      -webkit-mask-position: 100% 0;
      mask-image: linear-gradient(to right, transparent 0%, black 35%, black 100%);
      mask-size: 300% 100%;
      mask-position: 100% 0;
      animation: prism-line-reveal var(--prism-word-duration,350ms) ease-out forwards !important;
    }
    .prism-line-fade.prism-code-block {
      animation-duration: var(--prism-code-duration,300ms) !important;
    }
    /* Completed rows: prevent desktop's markdown-word-enter from re-fading */
    :root:not([data-prism-native-fade="1"]) [data-prism-enter] [data-markdown-enter] {
      animation: none !important;
      opacity: 1 !important;
      -webkit-mask-image: none !important;
      mask-image: none !important;
      clip-path: none !important;
    }
    /* Also accelerate the desktop's built-in word fades */
    :root:not([data-prism-native-fade="1"]) [data-markdown-enter] {
      animation-duration: var(--prism-word-duration,350ms) !important;
    }
    /* Native-only mode: strip the PRISM wipe and leave OpenCode's own fade */
    :root[data-prism-native-fade="1"] .prism-line-fade {
      animation: none !important;
      opacity: 1 !important;
      -webkit-mask-image: none !important;
      mask-image: none !important;
    }
    @keyframes prism-line-reveal {
      to {
        opacity: 1;
        -webkit-mask-position: 0% 0;
        mask-position: 0% 0;
      }
    }
    @keyframes markdown-block-enter {
      from { opacity: 0; transform: translateY(3px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes prism-row-enter {
      from { opacity: 0; transform: translateY(var(--prism-lift,8px)); }
      to { opacity: 1; transform: translateY(0); }
    }
    [data-prism-enter] {
      animation: prism-row-enter var(--prism-enter-duration,200ms) ease-out forwards;
    }
    :root[data-motion="reduce"] .prism-line-fade,
    :root[data-motion="reduce"] [data-prism-enter] {
      animation: none !important;
      opacity: 1 !important;
      transform: none !important;
    }
    @media (prefers-reduced-motion: reduce) {
      .prism-line-fade,
      [data-prism-enter] {
        animation: none !important;
        opacity: 1 !important;
        transform: none !important;
      }
    }
    .prism-streaming-section { padding:6px 0;display:flex;flex-direction:column;gap:6px; }
    .prism-streaming-section + .prism-streaming-section { border-top:1px solid var(--v2-border-border-muted); }
    .prism-streaming-heading { font-size:11px;font-weight:var(--font-weight-medium,530);letter-spacing:.04em;text-transform:uppercase;color:var(--v2-text-text-muted); }
    .prism-streaming-row { display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center; }
    .prism-streaming-row input[type=range] { width:100%;accent-color:var(--v2-text-text-base);cursor:pointer;opacity:0.7;transition:opacity 150ms; }
    .prism-streaming-row input[type=range]:hover { opacity:1; }
    .prism-streaming-value { font-variant-numeric:tabular-nums;font-size:var(--font-size-small,13px);color:var(--v2-text-text-base);min-width:3ch;text-align:right; }
    .prism-streaming-hint { font-size:11px;color:var(--v2-text-text-muted); }
    .prism-streaming-checkbox { display:flex;align-items:center;gap:6px;cursor:pointer;font-size:var(--font-size-small,13px); }
    .prism-streaming-checkbox input { accent-color:var(--v2-text-text-base);cursor:pointer; }
  `;
  document.head.appendChild(_prismAnimStyle);
}

function _isUserMessage(row) {
  if (!row) return false;
  if (row.getAttribute("data-message-role") === "user") return true;
  if (row.querySelector('[data-message-role="user"]')) return true;
  const type = row.getAttribute("data-timeline-type") || row.getAttribute("data-row-type");
  if (type === "user" || type === "human") return true;
  return false;
}

function _syncAnimCssVars() {
  const s = _prismAnimSettings;
  const r = document.documentElement;
  r.style.setProperty("--prism-word-duration", s.textFadeDuration + "ms");
  r.style.setProperty("--prism-code-duration", s.codeFadeDuration + "ms");
  r.style.setProperty("--prism-enter-duration", s.entranceDuration + "ms");
  r.style.setProperty("--prism-lift", s.lift + "px");
  // Native-only mode: no PRISM wipe, no override of OpenCode's own fade.
  if (s.nativeTextFade) r.setAttribute("data-prism-native-fade", "1");
  else r.removeAttribute("data-prism-native-fade");
}

function _loadAnimSettings() {
  try {
    const legacy = localStorage.getItem("text-fade:v2");
    if (legacy) {
      const l = JSON.parse(legacy);
      const migrated = {
        masterEnabled: true,
        nativeTextFade: false,
        textFadeDuration: typeof l.textFade === "number" ? l.textFade : 350,
        codeFadeDuration: typeof l.codeFade === "number" ? l.codeFade : 300,
        stagger: typeof l.stagger === "number" ? l.stagger : 70,
        entranceEnabled: true,
        entranceDuration: 200,
        lift: 8,
      };
      localStorage.setItem("prism:chat-animation:v1", JSON.stringify(migrated));
      localStorage.removeItem("text-fade:v2");
      return migrated;
    }
  } catch {}
  try {
    const raw = localStorage.getItem("prism:chat-animation:v1");
    if (raw) return JSON.parse(raw);
  } catch {}
  return {
    masterEnabled: true,
    nativeTextFade: false,
    textFadeDuration: 350,
    codeFadeDuration: 300,
    stagger: 70,
    entranceEnabled: true,
    entranceDuration: 200,
    lift: 8,
  };
}

function _saveAnimSettings(settings) {
  try { localStorage.setItem("prism:chat-animation:v1", JSON.stringify(settings)); } catch {}
}

function _applyTextFade(host, settings) {
  if (!settings.masterEnabled || settings.nativeTextFade) return;
  let lineIndex = 0;

  // 1) Block-level lines get the smooth left-to-right mask-image wipe
  const blocks = host.querySelectorAll(
    "p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, table, tbody, thead, tr, .markdown-block"
  );
  for (const block of blocks) {
    if (block.classList.contains("prism-line-fade")) continue;

    // Skip blocks inside completed rows (already visible, no longer streaming)
    const row = block.closest("[data-timeline-row]");
    if (row && row.hasAttribute("data-prism-enter") && !row.querySelector("[data-streaming]")) {
      block.classList.add("prism-line-fade"); // memoize so we don't re-check
      continue;
    }

    // Skip blocks we've already seen by their stable markdown key (survives DOM replacement)
    const wrapper = block.closest("[data-markdown-block]");
    const blockKey = wrapper?.dataset?.markdownKey;
    const agnosticKey = _modeAgnosticBlockKey(blockKey);
    if (blockKey && _prismSeenBlockKeys.has(blockKey)) {
      block.classList.add("prism-line-fade"); // memoize new element
      continue;
    }
    if (agnosticKey && _prismSeenBlockKeys.has(agnosticKey)) {
      block.classList.add("prism-line-fade"); // memoize new element
      continue;
    }

    if (lineIndex >= 200) break;
    if (!block.textContent?.trim()) continue;

    block.classList.add("prism-line-fade");
    if (blockKey) _addSeenBlockKey(blockKey);
    if (agnosticKey) _addSeenBlockKey(agnosticKey);
    if (block.closest("pre, .code-block, [data-code-block]")) {
      block.classList.add("prism-code-block");
    }
    block.style.animationDelay = `${lineIndex * settings.stagger}ms`;
    lineIndex++;
  }

  // 2) Inline <code> (not inside <pre>) — smooth wipe so it doesn't pop in whole
  const inlineCodes = host.querySelectorAll("code:not(pre code)");
  for (const code of inlineCodes) {
    if (code.classList.contains("prism-line-fade")) continue;
    if (lineIndex >= 200) break;
    const text = code.textContent;
    if (!text || !text.trim()) continue;

    // Skip code inside completed rows
    const row = code.closest("[data-timeline-row]");
    if (row && row.hasAttribute("data-prism-enter") && !row.querySelector("[data-streaming]")) {
      code.classList.add("prism-line-fade");
      continue;
    }

    code.classList.add("prism-line-fade");
    code.style.animationDelay = `${lineIndex * settings.stagger}ms`;
    lineIndex++;
  }
}

function _flushPrismAnimations() {
  if (!_prismAnimRaf) return;
  _prismAnimRaf = 0;
  const settings = _prismAnimSettings;
  if (!document.body.querySelector("[data-timeline-row], [data-streaming]")) return;
  document.querySelectorAll("[data-timeline-row]").forEach(row => {
    if (row.hasAttribute("data-prism-enter")) return;
    if (settings.masterEnabled && settings.entranceEnabled && !_isUserMessage(row)) {
      if (row.querySelector("[data-streaming]")) return; // Skip streaming rows
      row.setAttribute("data-prism-enter", "");
    }
  });
  document.querySelectorAll("[data-streaming]").forEach(host => {
    _applyTextFade(host, settings);
  });
}

function _startPrismAnimations(settings) {
  _injectPrismAnimationStyles();
  if (_prismAnimObserver) return;
  _prismAnimSettings = settings;
  _syncAnimCssVars();
  _prismAnimObserver = new MutationObserver(() => {
    if (_prismAnimRaf) return;
    _prismAnimRaf = requestAnimationFrame(() => {
      _flushPrismAnimations();
    });
  });
  _prismAnimObserver.observe(document.body, { childList: true, subtree: true });
  document.querySelectorAll("[data-timeline-row]").forEach(row => {
    if (row.hasAttribute("data-prism-enter")) return;
    if (settings.masterEnabled && settings.entranceEnabled && !_isUserMessage(row)) {
      if (row.querySelector("[data-streaming]")) return; // Skip streaming rows
      row.setAttribute("data-prism-enter", "");
    }
  });
  document.querySelectorAll("[data-streaming]").forEach(host => {
    _applyTextFade(host, settings);
  });
}

function buildPanel(ui, endpoint, refreshMs, headingText, getSessionId, getSessionInfo, syncModels, control, panel, gwOpts = {}) {
  const initialGwId = gwOpts.gatewayId || lastSelectedGateway || null;
  const icons = gwOpts.icons || {};
  const dialogs = gwOpts.dialogs || null;
  const toasts = gwOpts.toasts || null;
  const screen = gwOpts.screen || null;
  const [activeGw, setActiveGw] = createSignal(initialGwId);
  const currentGwId = () => activeGw();
  const isPrimaryGw = () => {
    const id = currentGwId();
    if (!id) return true;
    const list = knownGateways();
    if (!list.length) return gwOpts.isPrimary !== false;
    return list[0].id === id;
  };
  const cacheForActive = () => {
    const id = currentGwId();
    return isPrimaryGw() ? panelCache : cacheFor(id);
  };
  const activeStatus = () => {
    const id = currentGwId();
    return (isPrimaryGw() ? proxyStatus : statusSignalFor(id)[0])();
  };
  const setActiveStatus = (val) => {
    const id = currentGwId();
    if (isPrimaryGw()) setProxyStatus(val);
    else statusSignalFor(id)[1](val);
  };
  const activeView = () => viewStateFor(isPrimaryGw() ? null : currentGwId());
  const sessionId = () => {
    try { return typeof getSessionId === "function" ? getSessionId() : null; } catch { return null; }
  };
  // Lets a click on any model (used or unused) switch the routed session to
  // it, the same way the model picker does. The provider id matches how
  // ctx.provider.transform registers this gateway: "prism" for the primary
  // gateway, the gateway's own id for everything else.
  function setSessionModel(modelId) {
    const providerID = isPrimaryGw() ? "prism" : (currentGwId() || "prism");
    const composer = (() => { try { return screen?.current?.()?.composer; } catch { return null; } })();
    if (!composer) {
      toasts?.show?.({ title: "No active session to switch", variant: "error" });
      return;
    }
    const ok = composer.setModel({ providerID, modelID: modelId });
    toasts?.show?.(ok
      ? { title: `Switched this session to ${displayModel(modelId)}`, variant: "success" }
      : { title: `${displayModel(modelId)} isn't available right now`, variant: "error" });
  }
  const infoOf = (id) => {
    try { return getSessionInfo?.(id); } catch { return null; }
  };
  const root = document.createElement("div");
  root.style.cssText = [
    "padding:14px",
    "font-family:var(--v2-font-family-sans,inherit)",
    "font-size:var(--font-size-small,13px)",
    "line-height:1.5",
    "color:var(--v2-text-text-base,inherit)",
    "height:100%",
    "overflow:auto",
    "box-sizing:border-box",
    "container:prism-panel / inline-size",
    "width:100%;max-width:100%;min-width:0",
    "display:flex",
    "flex-direction:column",
    "gap:12px",
    // The app disables selection on chrome-like surfaces; keep the numbers
    // copyable with the mouse.
    "user-select:text",
    "-webkit-user-select:text",
    "cursor:auto",
  ].join(";");
  root.className = "prism-usage-panel";
  const bodyId = "prism-panel-body-" + crypto.randomUUID();
  const style = document.createElement("style");
  style.textContent = `
    .prism-usage-panel > * { min-inline-size:0; }
    .prism-usage-panel .prism-table-scroll { overflow-x:auto; flex:none; }
    .prism-usage-panel .prism-title-toggle,.prism-usage-panel .prism-compact-forecast,.prism-usage-panel .prism-more-columns { display:none; }
    @container prism-panel (max-width:760px) {
      .prism-models:not([data-full]) :is(td,th):is(:nth-child(3),:nth-child(4),:nth-child(6),:nth-child(7),:nth-child(8),:nth-child(9)) { display:none; }
      .prism-models:not([data-full]) table { table-layout:fixed; }
      .prism-models:not([data-full]) :is(td,th):first-child { width:40%; }
      .prism-models:not([data-full]) :is(td,th) { overflow:hidden; text-overflow:ellipsis; }
      .prism-usage-panel .prism-more-columns { display:inline-flex; align-self:flex-start; }
      .prism-sessions :is(table,tbody,tr:not(.prism-session-row)),.prism-sessions .prism-group-cell { display:block; min-width:0; }
      .prism-sessions .prism-session-head { display:none !important; }
      .prism-session-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; border-bottom:1px solid var(--v2-border-border-muted); padding-block:4px; }
      .prism-session-row > td { min-width:0; padding:0 4px !important; border:0 !important; }
      .prism-session-name { grid-area:1/1; max-width:none !important; }
      .prism-session-action { grid-area:1/2; }
      .prism-session-state { grid-area:2/1/auto/-1; white-space:normal !important; overflow-wrap:anywhere; }
      .prism-usage-panel .prism-compact-forecast { display:inline; color:var(--v2-text-text-muted); }
      .prism-session-name:has(.prism-title-toggle) > .prism-title { display:none; }
      .prism-usage-panel .prism-title-toggle { display:block; width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:start; font:inherit; color:inherit; border:0; background:transparent; padding:3px 0; cursor:pointer; }
      .prism-title-toggle::before { content:'›'; display:inline-block; margin-inline-end:6px; color:var(--v2-text-text-muted); }
      .prism-title-toggle[aria-expanded=true]::before { transform:rotate(90deg); }
      .prism-model-switch { font:inherit; color:inherit; background:transparent; border:0; padding:0; margin:0; cursor:pointer; text-align:inherit; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .prism-model-switch:hover, .prism-model-switch:focus-visible { text-decoration:underline; color:var(--v2-border-border-focus); }
      .prism-session-row > [data-metric] { display:none; }
      .prism-session-row[data-expanded] > [data-metric] { display:block; grid-column:1/-1; text-align:start !important; max-width:none !important; white-space:normal !important; overflow-wrap:anywhere; }
      .prism-session-row [data-metric]::before { content:attr(data-metric) ': '; color:var(--v2-text-text-muted); }
    }
    .prism-usage-panel .prism-unused { flex:none; }
    .prism-usage-panel .prism-unused-list { --row-height:2em; max-block-size:calc(7 * var(--row-height)); overflow-y:auto; list-style:none; margin:0; padding:0; }
    .prism-usage-panel .prism-unused-list li { display:flex; align-items:center; justify-content:space-between; gap:8px; height:var(--row-height); }
    .prism-usage-panel .prism-unused-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    @media (prefers-reduced-motion:no-preference) {
      @supports (interpolate-size:allow-keywords) and selector(details::details-content) {
        .prism-usage-panel .prism-unused::details-content { interpolate-size:allow-keywords; block-size:0; overflow:clip; opacity:0; transition:block-size 180ms ease-out, opacity 140ms ease-out, content-visibility 180ms allow-discrete; }
        .prism-usage-panel .prism-unused[open]::details-content { block-size:auto; opacity:1; }
      }
    }
    .prism-usage-panel .prism-live-rates { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:8px 16px; }
    .prism-usage-panel .prism-rate { display:grid; grid-template-columns:auto 1fr; align-items:baseline; gap:3px 6px; }
    .prism-usage-panel .prism-rate span:last-of-type { text-align:end; font-variant-numeric:tabular-nums; }
    .prism-usage-panel .prism-rate-track { position:relative; grid-column:1/-1; height:4px; overflow:hidden; border-radius:var(--radius-sm,4px); background:var(--v2-background-bg-layer-02); }
    .prism-usage-panel .prism-rate-track::after { content:""; position:absolute; inset:0; background:currentColor; transform-origin:left center; transform:scaleX(var(--rate-fill,0)); }
    .prism-usage-panel .prism-rate-track meter { position:absolute; width:1px; height:1px; clip-path:inset(50%); }
    @media (prefers-reduced-motion:no-preference) {
      .prism-usage-panel .prism-rate-track::after { transition:transform 240ms cubic-bezier(.22,1,.36,1); }
    }
    .prism-usage-panel .prism-ranges { position:relative; display:inline-grid; grid-auto-flow:column; grid-auto-columns:1fr; }
    .prism-usage-panel .prism-ranges::after { content:""; position:absolute; pointer-events:none; left:0; bottom:0; width:calc(100% / var(--range-count)); height:2px; background:currentColor; border-radius:var(--radius-sm,4px); transform:translateX(calc(var(--range-index,0) * 100%)) scaleX(.52); }
    @media (prefers-reduced-motion:no-preference) {
      .prism-usage-panel .prism-ranges[data-animate]::after { transition:transform 160ms cubic-bezier(.22,1,.36,1); }
    }
    .prism-usage-panel .prism-range, .prism-usage-panel .prism-key-heading { font:inherit; color:inherit; border:none; border-radius:var(--radius-sm,4px); background:transparent; cursor:pointer; }
    .prism-usage-panel .prism-range { padding:4px 6px; white-space:nowrap; color:var(--v2-text-text-muted); }
    .prism-usage-panel .prism-key-heading:hover { background:var(--v2-overlay-simple-overlay-hover); }
    .prism-usage-panel .prism-range:hover, .prism-usage-panel .prism-range[aria-pressed="true"] { color:var(--v2-text-text-base); }
    .prism-usage-panel :is(button,input,select,summary,[tabindex]):focus-visible { outline:2px solid var(--v2-border-border-focus); outline-offset:1px; }
    .prism-usage-panel .prism-key-heading { display:flex; align-items:center; gap:6px; padding:5px 4px; text-align:start; font-weight:var(--font-weight-medium,530); }
    .prism-usage-panel .prism-gateways { position:relative; display:flex; align-items:center; gap:2px; overflow-x:auto; scrollbar-width:none; border-bottom:1px solid var(--v2-border-border-muted); padding-bottom:2px; flex:none; }
    .prism-usage-panel .prism-gateways::-webkit-scrollbar { display:none; }
    .prism-usage-panel .prism-gw-tab { position:relative; font:inherit; font-weight:var(--font-weight-medium,530); color:var(--v2-text-text-muted); background:transparent; border:0; border-radius:var(--radius-sm,4px); padding:5px 8px; cursor:pointer; white-space:nowrap; }
    .prism-usage-panel .prism-gw-tab:hover { color:var(--v2-text-text-base); background:var(--v2-overlay-simple-overlay-hover); }
    .prism-usage-panel .prism-gw-tab[aria-selected="true"] { color:var(--v2-text-text-base); }
    .prism-usage-panel .prism-gw-tab[aria-selected="true"]::after { content:""; position:absolute; left:8px; right:8px; bottom:-2px; height:2px; background:currentColor; border-radius:var(--radius-sm,4px); }
    .prism-usage-panel .prism-autorouter { font-size:11px; padding:7px 10px; background:var(--v2-background-bg-layer-01); border:1px solid var(--v2-border-border-muted); border-radius:var(--radius-md,6px); display:flex; flex-wrap:wrap; gap:4px 8px; align-items:baseline; }
    .prism-usage-panel .prism-autorouter[data-fallback="true"] { background:var(--v2-state-bg-warning); border-color:var(--v2-state-border-warning); }
    .prism-usage-panel .prism-autorouter-reason { color:var(--v2-state-fg-warning); font-weight:var(--font-weight-medium,530); }
    .prism-usage-panel .prism-key-pin[data-pinned="true"] button, .prism-usage-panel button.prism-key-pin[data-pinned="true"] { background:var(--v2-state-bg-success); border:1px solid var(--v2-state-border-success); color:var(--v2-state-fg-success); }
    .prism-usage-panel .prism-key-field { width:100%; box-sizing:border-box; height:28px; padding:0 8px; border-radius:var(--radius-md,6px); border:1px solid var(--v2-border-border-muted); background:transparent; color:var(--v2-text-text-base); font:inherit; font-variant-numeric:tabular-nums; }
    .prism-usage-panel .prism-key-field:disabled { color:var(--v2-text-text-muted); }
    .prism-usage-panel .prism-key-cell { display:flex; min-width:0; }
    .prism-usage-panel .prism-key-cell > * { width:100%; justify-content:center; }
    .prism-usage-panel [data-component=text-input-v2] { width:100% !important; min-width:0 !important; max-width:100% !important; }
    .prism-usage-panel [data-component=select-v2] { width:auto !important; min-width:92px; max-width:160px; }
    /* ---- odometer ---------------------------------------------------------- */
    .prism-odometer { display:inline-grid; grid-auto-flow:column; grid-auto-columns:min-content; align-items:center; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .prism-odometer-digit { width:0.62em; height:1.2em; overflow:hidden; position:relative; }
    .prism-odometer-track { display:block; position:absolute; left:0; top:0; transition:transform 0.35s cubic-bezier(0.25, 0.46, 0.45, 0.94); }
    .prism-odometer-track span { display:block; height:1.2em; line-height:1.2em; text-align:center; }
    .prism-odometer-static { display:flex; align-items:center; justify-content:center; height:1.2em; line-height:1.2em; }
  `;
  root.appendChild(style);
  function iconAction(label, props) {
    const slot = document.createElement("span");
    slot.style.display = "inline-flex";
    insert(slot, createComponent(ui.Tooltip, {
      get value() { return label(); },
      get children() { return createComponent(ui.IconButton, props); },
    }));
    return slot;
  }

  function ensureDialogStyles() {
    let s = document.getElementById("prism-dialog-styles");
    if (!s) {
      s = document.createElement("style");
      s.id = "prism-dialog-styles";
      document.head.appendChild(s);
    }
    s.textContent = `
      .prism-dlg-form { display:flex; flex-direction:column; gap:12px; width:100%; max-width:100%; min-width:0; flex:1; min-height:0; overflow-y:auto; overflow-x:hidden; padding:2px 16px 12px; box-sizing:border-box; font-size:var(--font-size-small,13px); color:var(--v2-text-text-base); }
      .prism-dlg-form > * { min-width:0; flex-shrink:0; }
      .prism-dlg-grid2 { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; width:100%; }
      .prism-dlg-grid3 { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; width:100%; }
      .prism-dlg-field { display:flex; flex-direction:column; gap:4px; min-width:0; max-width:100%; }
      .prism-dlg-form [data-component=text-input-v2],
      .prism-dlg-form [data-component=select-v2] { width:100% !important; min-width:0 !important; max-width:100% !important; }
      .prism-dlg-form .prism-dlg-numeric [data-slot=text-input-v2-input],
      .prism-dlg-form .prism-dlg-numeric input { font-variant-numeric:tabular-nums; }
      .prism-dlg-label { font-size:11px; font-weight:var(--font-weight-medium,530); color:var(--v2-text-text-muted); }
      .prism-dlg-hint { font-size:11px; color:var(--v2-text-text-faint); line-height:1.4; }
      .prism-dlg-route { font-family:var(--v2-font-family-code,monospace); font-size:11px; color:var(--v2-text-text-muted); background:var(--v2-background-bg-layer-01); border:1px solid var(--v2-border-border-muted); border-radius:var(--radius-sm,4px); padding:4px 8px; user-select:all; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .prism-dlg-section { border-top:1px solid var(--v2-border-border-muted); padding-top:10px; display:flex; flex-direction:column; gap:8px; }
      .prism-dlg-textarea { width:100%; box-sizing:border-box; min-height:68px; padding:6px 8px; border-radius:var(--radius-md,6px); border:1px solid var(--v2-border-border-muted); background:var(--v2-background-bg-layer-01); color:var(--v2-text-text-base); font-family:var(--v2-font-family-code,monospace); font-size:12px; resize:vertical; }
      .prism-dlg-chips { display:flex; flex-wrap:wrap; gap:4px; max-height:110px; overflow:auto; padding:4px 0; }
      .prism-dlg-chip { font:inherit; font-size:11px; padding:2px 7px; border-radius:var(--radius-sm,4px); border:1px solid var(--v2-border-border-muted); background:var(--v2-background-bg-layer-01); color:var(--v2-text-text-base); cursor:pointer; }
      .prism-dlg-chip:hover { background:var(--v2-overlay-simple-overlay-hover); }
      .prism-dlg-chip[data-selected="true"] { background:var(--v2-state-bg-success); border-color:var(--v2-state-border-success); color:var(--v2-state-fg-success); }
      .prism-dlg-cand { display:grid; grid-template-columns:minmax(0,1fr) 82px auto; gap:6px; align-items:center; }
      .prism-dlg-error { font-size:12px; color:var(--v2-state-fg-danger); }
      .prism-dlg-footer { display:flex; align-items:center; justify-content:space-between; gap:8px; width:100%; }
      .prism-dlg-footer-right { display:flex; align-items:center; gap:6px; margin-left:auto; }
      .prism-dlg-backdrop { position:fixed; inset:0; background:var(--v2-overlay-simple-overlay-scrim,rgba(0,0,0,.45)); display:grid; place-items:center; z-index:9999; padding:16px; }
      .prism-dlg-card { width:min(640px,100%); max-height:90vh; overflow:hidden; background:var(--v2-background-bg-base); border:1px solid var(--v2-border-border-muted); border-radius:var(--radius-md,6px); padding:16px 0; display:flex; flex-direction:column; gap:12px; box-shadow:var(--v2-elevation-floating); }
      .prism-dlg-card > :not(.prism-dlg-form) { padding-inline:16px; box-sizing:border-box; }
    `;
  }

  function switchGateway(nextId) {
    if (!nextId) return;
    lastSelectedGateway = nextId;
    setActiveGw(nextId);
    const vs = activeView();
    win = vs.win;
    ranges.toggleAttribute("data-animate", false);
    ranges.style.setProperty("--range-index", WINDOWS.indexOf(win));
    setKeyView(vs.keyView);
    setKeysOpen(vs.keysOpen);
    const c = cacheForActive();
    data = c.data;
    error = null;
    sessions = c.sessions;
    keys = c.keys;
    pins = c.pins;
    slots = c.slots;
    overflowActive = c.overflowActive;
    pingOut.textContent = "";
    pingText = "";
    setCopyState(false);
    keySig = "";
    lastList = "";
    renderSessions();
    renderKeys();
    paint();
    void refresh(true, true);
  }

  function makeDialogInput({ label, value, setValue, type = "text", placeholder = "", disabled = false, numeric = false }) {
    const wrap = document.createElement("div");
    wrap.style.cssText = "width:100%;min-width:0;max-width:100%";
    if (numeric) wrap.className = "prism-dlg-numeric";
    const handleInput = (v) => setValue(numeric ? formatLimitInputLive(v) : v);
    const normalizeOnBlur = () => {
      if (!numeric) return;
      try {
        const parsed = parseLimitNumber(value(), label);
        setValue(parsed != null && parsed > 0 ? formatSpacedInt(parsed) : (parsed === 0 ? "0" : ""));
      } catch {}
    };
    if (typeof ui.TextInput === "function") {
      insert(wrap, createComponent(ui.TextInput, {
        label,
        type,
        placeholder,
        get value() { return value(); },
        get disabled() { return typeof disabled === "function" ? disabled() : disabled; },
        onInput: handleInput,
      }));
      if (numeric) wrap.addEventListener("focusout", normalizeOnBlur);
    } else {
      const inp = document.createElement("input");
      inp.type = type;
      inp.placeholder = placeholder;
      inp.setAttribute("aria-label", label);
      inp.className = "prism-key-field";
      createEffect(() => {
        inp.disabled = Boolean(typeof disabled === "function" ? disabled() : disabled);
        if (inp.value !== value()) inp.value = value();
      });
      inp.oninput = () => handleInput(inp.value);
      if (numeric) inp.onblur = normalizeOnBlur;
      wrap.appendChild(inp);
    }
    return wrap;
  }

  function makeFieldBlock(labelText, controlEl, hintText) {
    const box = document.createElement("div");
    box.className = "prism-dlg-field";
    const lbl = document.createElement("div");
    lbl.className = "prism-dlg-label";
    lbl.textContent = labelText;
    box.append(lbl, controlEl);
    if (hintText) {
      const hint = document.createElement("div");
      hint.className = "prism-dlg-hint";
      hint.textContent = hintText;
      box.appendChild(hint);
    }
    return box;
  }

  function openProviderDialog(existing) {
    ensureDialogStyles();
    const isEdit = Boolean(existing && existing.id);
    const isPrimaryEdit = Boolean(existing && existing.primary);

    const [nameVal, setNameVal] = createSignal(isEdit ? (existing.label || existing.id) : "");
    const [idVal, setIdVal] = createSignal(isEdit ? existing.id : "");
    let idTouched = isEdit;
    const [upstreamVal, setUpstreamVal] = createSignal(isEdit ? (existing.upstream || "") : "");
    const [protocolVal, setProtocolVal] = createSignal(isEdit ? (existing.protocol || "openai-compatible") : "openai-compatible");
    const [apiKeyVal, setApiKeyVal] = createSignal("");
    const [rpmVal, setRpmVal] = createSignal(isEdit && existing.limits?.rpm ? formatSpacedInt(existing.limits.rpm) : "");
    const [tpmVal, setTpmVal] = createSignal(isEdit && existing.limits?.tpm ? formatSpacedInt(existing.limits.tpm) : "");
    const [tpdVal, setTpdVal] = createSignal(isEdit && existing.limits?.tokensPerDay ? formatSpacedInt(existing.limits.tokensPerDay) : "");
    const [styleOverrideEnabled, setStyleOverrideEnabled] = createSignal(isEdit ? Boolean(existing.styleOverride) : false);
    const [styleOverrideText, setStyleOverrideText] = createSignal(
      isEdit && existing.styleOverride && existing.styleOverride !== "__default__" ? existing.styleOverride : ""
    );
    const [dynamicLimitsEnabled, setDynamicLimitsEnabled] = createSignal(isEdit ? Boolean(existing.dynamicLimits) : false);
    const [compactionModelVal, setCompactionModelVal] = createSignal(isEdit && existing.compactionModel ? existing.compactionModel : "");
    const [modelsText, setModelsText] = createSignal(isEdit && Array.isArray(existing.modelList) ? existing.modelList.join("\n") : "");
    const [discovered, setDiscovered] = createSignal([]);
    const [discoveredMeta, setDiscoveredMeta] = createSignal(
      isEdit && existing.modelMeta && typeof existing.modelMeta === "object" ? { ...existing.modelMeta } : {}
    );
    const [fetchingModels, setFetchingModels] = createSignal(false);
    const [fetchNote, setFetchNote] = createSignal("");

    const initAuto = isEdit && existing.autoConfig ? existing.autoConfig : null;
    const [autoEnabled, setAutoEnabled] = createSignal(Boolean(initAuto));
    const [autoIdVal, setAutoIdVal] = createSignal(initAuto?.id || "auto");
    const [candidates, setCandidates] = createSignal(
      initAuto && Array.isArray(initAuto.candidates) && initAuto.candidates.length
        ? initAuto.candidates.map((c) => ({ model: c.model, weight: String(c.weight) }))
        : [{ model: "", weight: "10" }, { model: "", weight: "5" }]
    );

    const [saving, setSaving] = createSignal(false);
    const [errorMsg, setErrorMsg] = createSignal("");

    const parseModels = () => [...new Set(modelsText().split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))];
    const toggleDiscoveredModel = (mid) => {
      const cur = parseModels();
      const next = cur.includes(mid) ? cur.filter((x) => x !== mid) : [...cur, mid];
      setModelsText(next.join("\n"));
    };

    const buildBodyAndFooter = (close) => {
      const form = document.createElement("div");
      form.className = "prism-dlg-form";

      // Identity row
      const idRow = document.createElement("div");
      idRow.className = "prism-dlg-grid2";
      idRow.appendChild(makeFieldBlock("Display name", makeDialogInput({
        label: "Display name",
        placeholder: "e.g. OpenRouter, My OpenAI",
        value: nameVal,
        setValue: (v) => {
          setNameVal(v);
          if (!idTouched) setIdVal(slugifyProviderId(v));
        },
      })));
      idRow.appendChild(makeFieldBlock("Provider ID", makeDialogInput({
        label: "Provider ID",
        placeholder: "e.g. openrouter",
        value: idVal,
        disabled: isEdit,
        setValue: (v) => { idTouched = true; setIdVal(v); },
      }), isEdit ? "ID cannot be changed after creation." : "Used as providerID/<model> in OpenCode."));
      form.appendChild(idRow);

      // Upstream URL + local proxy endpoint hint
      const upBlock = makeFieldBlock("Upstream Base URL", makeDialogInput({
        label: "Upstream Base URL",
        type: "url",
        placeholder: "https://api.openai.com/v1",
        value: upstreamVal,
        setValue: setUpstreamVal,
      }), "Full base URL up to /v1 (e.g. https://openrouter.ai/api/v1).");
      if (isEdit && existing.localBaseURL) {
        const routeEl = document.createElement("div");
        routeEl.className = "prism-dlg-route";
        routeEl.textContent = `Proxy URL: ${existing.localBaseURL}`;
        routeEl.title = "Local proxy URL registered for this provider in OpenCode";
        upBlock.appendChild(routeEl);
      }
      form.appendChild(upBlock);

      // Protocol + API Key
      const connRow = document.createElement("div");
      connRow.className = "prism-dlg-grid2";
      const protoWrap = document.createElement("div");
      protoWrap.style.minWidth = "0";
      if (typeof ui.Select === "function") {
        insert(protoWrap, createComponent(ui.Select, {
          label: "API Protocol",
          options: PROTOCOL_OPTIONS,
          get value() { return protocolVal(); },
          onChange: (v) => setProtocolVal(v),
        }));
      } else {
        const sel = document.createElement("select");
        sel.setAttribute("aria-label", "API Protocol");
        sel.className = "prism-key-field";
        for (const opt of PROTOCOL_OPTIONS) {
          const o = document.createElement("option");
          o.value = opt.value;
          o.textContent = opt.label;
          sel.appendChild(o);
        }
        createEffect(() => { sel.value = protocolVal(); });
        sel.onchange = () => setProtocolVal(sel.value);
        protoWrap.appendChild(sel);
      }
      connRow.appendChild(makeFieldBlock("API Protocol", protoWrap));
      connRow.appendChild(makeFieldBlock(
        isEdit ? "Add API key (optional)" : "API key (optional)",
        makeDialogInput({
          label: "API key",
          type: "password",
          placeholder: isEdit ? "leave blank to keep current keys" : "sk-… (saved to keys file)",
          value: apiKeyVal,
          setValue: setApiKeyVal,
        }),
        "Stored locally in the provider's keys file, never in opencode.json."
      ));
      form.appendChild(connRow);

      // Custom limits
      const limSection = document.createElement("div");
      limSection.className = "prism-dlg-section";
      const limGrid = document.createElement("div");
      limGrid.className = "prism-dlg-grid3";
      limGrid.appendChild(makeFieldBlock("RPM limit", makeDialogInput({
        label: "RPM limit", placeholder: "e.g. 30", value: rpmVal, setValue: setRpmVal, numeric: true,
      })));
      limGrid.appendChild(makeFieldBlock("TPM limit", makeDialogInput({
        label: "TPM limit", placeholder: "e.g. 10m", value: tpmVal, setValue: setTpmVal, numeric: true,
      })));
      limGrid.appendChild(makeFieldBlock("Tokens / day", makeDialogInput({
        label: "Tokens per day", placeholder: "e.g. 50m", value: tpdVal, setValue: setTpdVal, numeric: true,
      })));

      const limHint = document.createElement("div");
      limHint.className = "prism-dlg-hint";
      limHint.textContent = "Supports shorthand (500k, 10m, 1b) and spaces · leave blank to disable.";
      limSection.append(limGrid, limHint);
      form.appendChild(limSection);

      // Fasfas-style gateway options
      const fasfasSection = document.createElement("div");
      fasfasSection.className = "prism-dlg-section";
      const fasfasTitle = document.createElement("div");
      fasfasTitle.className = "prism-dlg-label";
      fasfasTitle.textContent = "Gateway options";
      fasfasSection.appendChild(fasfasTitle);

      const soRow = document.createElement("div");
      soRow.style.cssText = "display:flex;flex-direction:column;gap:6px;margin-top:6px";
      const soLbl = document.createElement("label");
      soLbl.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:var(--font-weight-medium,530)";
      const soCb = document.createElement("input");
      soCb.type = "checkbox";
      createEffect(() => { soCb.checked = styleOverrideEnabled(); });
      soCb.onchange = () => setStyleOverrideEnabled(soCb.checked);
      soLbl.append(soCb, document.createTextNode("Style override (disable upstream-injected system prompts)"));
      soRow.appendChild(soLbl);
      createEffect(() => {
        if (styleOverrideEnabled()) {
          if (!soRow.querySelector(".so-custom")) {
            const custom = makeDialogInput({
              label: "Custom override text (leave blank for default)",
              placeholder: "Optional custom override message",
              value: styleOverrideText,
              setValue: setStyleOverrideText,
            });
            custom.classList.add("so-custom");
            custom.style.marginTop = "4px";
            soRow.appendChild(custom);
          }
        } else {
          const custom = soRow.querySelector(".so-custom");
          if (custom) custom.remove();
        }
      });
      fasfasSection.appendChild(soRow);

      const dlRow = document.createElement("div");
      dlRow.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:8px";
      const dlLbl = document.createElement("label");
      dlLbl.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:var(--font-weight-medium,530)";
      const dlCb = document.createElement("input");
      dlCb.type = "checkbox";
      createEffect(() => { dlCb.checked = dynamicLimitsEnabled(); });
      dlCb.onchange = () => setDynamicLimitsEnabled(dlCb.checked);
      dlLbl.append(dlCb, document.createTextNode("Dynamic limits (fetch /v1/limits from gateway periodically)"));
      dlRow.appendChild(dlLbl);
      fasfasSection.appendChild(dlRow);

      const cmRow = document.createElement("div");
      cmRow.style.cssText = "margin-top:8px";
      cmRow.appendChild(makeFieldBlock("Compaction fallback model", makeDialogInput({
        label: "Compaction model",
        placeholder: "e.g. gpt-6.2-sol (leave blank for global default)",
        value: compactionModelVal,
        setValue: setCompactionModelVal,
      }), "Model to use when compaction requests are blocked by the upstream provider."));
      fasfasSection.appendChild(cmRow);

      form.appendChild(fasfasSection);

      // Models + live discovery
      const modSection = document.createElement("div");
      modSection.className = "prism-dlg-section";
      const modHead = document.createElement("div");
      modHead.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px";
      const modTitle = document.createElement("span");
      modTitle.className = "prism-dlg-label";
      modTitle.textContent = "Models (registered in OpenCode picker)";
      const fetchWrap = document.createElement("span");
      insert(fetchWrap, createComponent(ui.Button, {
        variant: "neutral",
        size: "small",
        type: "button",
        get busy() { return fetchingModels(); },
        get disabled() { return fetchingModels(); },
        get children() { return fetchingModels() ? "Fetching…" : "Fetch models"; },
        onClick: async () => {
          setFetchNote("");
          setFetchingModels(true);
          try {
            const res = await panel.gatewayModels({
              gateway: isEdit ? existing.id : undefined,
              upstream: upstreamVal().trim(),
              apiKey: apiKeyVal().trim() || undefined,
              protocol: protocolVal(),
            });
            const list = Array.isArray(res?.models) ? res.models : [];
            const meta = res?.modelMeta && typeof res.modelMeta === "object" ? res.modelMeta : {};
            setDiscovered(list);
            setDiscoveredMeta((prev) => ({ ...prev, ...meta }));
            const withVariants = list.filter((mid) => Array.isArray(meta[mid]?.variants) && meta[mid].variants.length > 0).length;
            const variantSuffix = withVariants ? ` (${withVariants} with variants)` : "";
            setFetchNote(list.length ? `Found ${list.length} model(s)${variantSuffix}. Click chips below to add/remove.` : "Upstream returned 0 models.");
          } catch (e) {
            setFetchNote("Fetch failed: " + ((e && e.message) || "unreachable"));
          } finally {
            setFetchingModels(false);
          }
        },
      }));
      modHead.append(modTitle, fetchWrap);
      modSection.appendChild(modHead);

      const ta = document.createElement("textarea");
      ta.className = "prism-dlg-textarea";
      ta.setAttribute("aria-label", "Model IDs");
      ta.placeholder = "One model ID per line (or comma-separated), e.g.\ngpt-4.1\nclaude-sonnet-4-6";
      createEffect(() => { if (ta.value !== modelsText()) ta.value = modelsText(); });
      ta.oninput = () => setModelsText(ta.value);
      modSection.appendChild(ta);

      const fetchNoteEl = document.createElement("div");
      fetchNoteEl.className = "prism-dlg-hint";
      createEffect(() => {
        fetchNoteEl.textContent = fetchNote() || "Saved providers are automatically exposed in OpenCode's model picker via this proxy.";
      });
      modSection.appendChild(fetchNoteEl);

      const chipsBox = document.createElement("div");
      chipsBox.className = "prism-dlg-chips";
      createEffect(() => {
        const list = discovered();
        const selected = new Set(parseModels());
        chipsBox.hidden = !list.length;
        chipsBox.textContent = "";
        if (!list.length) return;
        const addAll = document.createElement("button");
        addAll.type = "button";
        addAll.className = "prism-dlg-chip";
        addAll.textContent = `+ Add all (${list.length})`;
        addAll.onclick = () => setModelsText([...new Set([...parseModels(), ...list])].join("\n"));
        chipsBox.appendChild(addAll);
        for (const mid of list.slice(0, 60)) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "prism-dlg-chip";
          const mInfo = discoveredMeta()?.[mid];
          const vIds = Array.isArray(mInfo?.variants) ? mInfo.variants.map((v) => v?.id).filter(Boolean) : [];
          chip.textContent = vIds.length ? `${mid} (${vIds.length}v)` : mid;
          if (vIds.length) chip.title = `Variants: ${vIds.join(", ")}`;
          if (selected.has(mid)) chip.setAttribute("data-selected", "true");
          chip.onclick = () => toggleDiscoveredModel(mid);
          chipsBox.appendChild(chip);
        }
      });
      modSection.appendChild(chipsBox);
      form.appendChild(modSection);

      // Auto Router section
      const arSection = document.createElement("div");
      arSection.className = "prism-dlg-section";
      const arToggleWrap = document.createElement("div");
      if (typeof ui.Switch === "function") {
        insert(arToggleWrap, createComponent(ui.Switch, {
          label: "Enable Auto Router",
          description: "Pick preferred models by weight (higher = more preferred) with automatic failover.",
          get checked() { return autoEnabled(); },
          onChange: (checked) => setAutoEnabled(Boolean(checked)),
        }));
      } else {
        const lbl = document.createElement("label");
        lbl.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:var(--font-weight-medium,530)";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        createEffect(() => { cb.checked = autoEnabled(); });
        cb.onchange = () => setAutoEnabled(cb.checked);
        lbl.append(cb, document.createTextNode("Enable Auto Router"));
        arToggleWrap.appendChild(lbl);
      }
      arSection.appendChild(arToggleWrap);

      const arBody = document.createElement("div");
      arBody.style.cssText = "display:flex;flex-direction:column;gap:8px";
      createEffect(() => { arBody.hidden = !autoEnabled(); });
      arBody.appendChild(makeFieldBlock("Auto Router model ID", makeDialogInput({
        label: "Auto Router alias",
        placeholder: "auto",
        value: autoIdVal,
        setValue: setAutoIdVal,
      }), "Higher weight = more preferred (e.g. 10 before 5). Fails over automatically if a model is down."));

      const candListEl = document.createElement("div");
      candListEl.style.cssText = "display:flex;flex-direction:column;gap:6px";
      const renderCandidates = () => {
        candListEl.textContent = "";
        const rows = candidates();
        rows.forEach((row, idx) => {
          const line = document.createElement("div");
          line.className = "prism-dlg-cand";
          const mInput = document.createElement("input");
          mInput.type = "text";
          mInput.className = "prism-key-field";
          mInput.placeholder = "model id (e.g. claude-sonnet-5)";
          mInput.setAttribute("aria-label", `Candidate ${idx + 1} model`);
          mInput.value = row.model;
          mInput.oninput = () => { row.model = mInput.value; };
          const wInput = document.createElement("input");
          wInput.type = "number";
          wInput.min = "1";
          wInput.step = "1";
          wInput.className = "prism-key-field";
          wInput.placeholder = "weight";
          wInput.setAttribute("aria-label", `Candidate ${idx + 1} weight`);
          wInput.value = row.weight;
          wInput.oninput = () => { row.weight = wInput.value; };
          const delWrap = document.createElement("span");
          insert(delWrap, createComponent(ui.Button, {
            variant: "danger",
            size: "small",
            type: "button",
            disabled: rows.length <= 1,
            children: "×",
            onClick: () => {
              const next = candidates().filter((_, i) => i !== idx);
              setCandidates(next.length ? next : [{ model: "", weight: "10" }]);
              renderCandidates();
            },
          }));
          line.append(mInput, wInput, delWrap);
          candListEl.appendChild(line);
        });
      };
      renderCandidates();
      arBody.appendChild(candListEl);

      const addCandWrap = document.createElement("div");
      insert(addCandWrap, createComponent(ui.Button, {
        variant: "ghost",
        size: "small",
        type: "button",
        children: "+ Add candidate",
        onClick: () => {
          setCandidates([...candidates(), { model: "", weight: "1" }]);
          renderCandidates();
        },
      }));
      arBody.appendChild(addCandWrap);
      arSection.appendChild(arBody);
      form.appendChild(arSection);

      const errEl = document.createElement("div");
      errEl.className = "prism-dlg-error";
      createEffect(() => {
        errEl.textContent = errorMsg();
        errEl.hidden = !errorMsg();
      });
      form.appendChild(errEl);

      // Footer buttons
      const footerEl = document.createElement("div");
      footerEl.className = "prism-dlg-footer";

      if (isEdit && !isPrimaryEdit) {
        const delBtnWrap = document.createElement("span");
        insert(delBtnWrap, createComponent(ui.Button, {
          variant: "danger",
          size: "small",
          type: "button",
          get disabled() { return saving(); },
          children: "Delete provider",
          onClick: async () => {
            if (typeof dialogs?.confirm === "function") {
              const ok = await dialogs.confirm({
                title: `Delete ${existing.label || existing.id}?`,
                description: "Removes this provider from the proxy and OpenCode's model picker. Usage logs on disk are kept.",
                confirm: "Delete",
                danger: true,
              });
              if (!ok) return;
            }
            setSaving(true);
            setErrorMsg("");
            try {
              const res = await panel.gatewayDelete({ id: existing.id });
              if (Array.isArray(res?.gateways)) setKnownGateways(res.gateways);
              const nextPrimary = res?.gateways?.[0]?.id || "prism";
              close();
              switchGateway(nextPrimary);
              toasts?.show?.({ title: `Deleted ${existing.label || existing.id}`, variant: "info" });
            } catch (e) {
              setErrorMsg((e && e.message) || "Delete failed");
            } finally {
              setSaving(false);
            }
          },
        }));
        footerEl.appendChild(delBtnWrap);
      }

      const rightBtns = document.createElement("div");
      rightBtns.className = "prism-dlg-footer-right";
      insert(rightBtns, createComponent(ui.Button, {
        variant: "ghost",
        size: "small",
        type: "button",
        children: "Cancel",
        onClick: () => close(),
      }));
      insert(rightBtns, createComponent(ui.Button, {
        variant: "contrast",
        size: "small",
        type: "button",
        get busy() { return saving(); },
        get disabled() { return saving(); },
        get children() { return saving() ? "Saving…" : isEdit ? "Save changes" : "Add provider"; },
        onClick: async () => {
          setErrorMsg("");
          const id = idVal().trim();
          const upstream = upstreamVal().trim();
          if (!id) { setErrorMsg("Provider ID is required."); return; }
          if (!upstream) { setErrorMsg("Upstream Base URL is required."); return; }
          let limits;
          let models = null;
          try {
            limits = {
              rpm: parseLimitNumber(rpmVal(), "RPM"),
              tpm: parseLimitNumber(tpmVal(), "TPM"),
              tokensPerDay: parseLimitNumber(tpdVal(), "Tokens / day"),
            };
            if (autoEnabled()) {
              const cands = candidates()
                .map((c) => ({ model: String(c.model || "").trim(), weight: Number(c.weight) }))
                .filter((c) => c.model);
              if (!cands.length) throw new Error("Add at least one Auto Router candidate model (or turn Auto Router off).");
              for (const c of cands) {
                if (!Number.isFinite(c.weight) || c.weight <= 0) throw new Error(`Candidate "${c.model}" needs a positive weight.`);
              }
              models = { auto: { id: autoIdVal().trim() || "auto", candidates: cands } };
            }
          } catch (e) {
            setErrorMsg(e.message);
            return;
          }

          setSaving(true);
          try {
            const selectedModels = parseModels();
            const metaSnapshot = discoveredMeta();
            const modelMeta = {};
            for (const mid of selectedModels) {
              if (metaSnapshot && metaSnapshot[mid]) modelMeta[mid] = metaSnapshot[mid];
            }
            if (models?.auto?.candidates) {
              for (const c of models.auto.candidates) {
                if (c?.model && metaSnapshot && metaSnapshot[c.model]) modelMeta[c.model] = metaSnapshot[c.model];
              }
            }
            const res = await panel.gatewaySave({
              id,
              label: nameVal().trim() || id,
              upstream,
              protocol: protocolVal(),
              apiKey: apiKeyVal().trim() || undefined,
              limits,
              modelList: selectedModels,
              modelMeta: Object.keys(modelMeta).length ? modelMeta : undefined,
              models,
              styleOverride: styleOverrideEnabled()
                ? (styleOverrideText().trim() || true)
                : undefined,
              dynamicLimits: dynamicLimitsEnabled() ? true : undefined,
              compactionModel: compactionModelVal().trim() || undefined,
            });
            if (Array.isArray(res?.gateways)) setKnownGateways(res.gateways);
            close();
            switchGateway(id);
            toasts?.show?.({ title: isEdit ? `Saved ${nameVal().trim() || id}` : `Added ${nameVal().trim() || id}`, variant: "success" });
          } catch (e) {
            setErrorMsg((e && e.message) || "Could not save provider");
          } finally {
            setSaving(false);
          }
        },
      }));
      footerEl.appendChild(rightBtns);
      return { form, footerEl };
    };

    const title = isEdit ? `Configure ${existing.label || existing.id}` : "Add custom provider";
    const description = isEdit
      ? "Update upstream URL, rate limits, registered models, or auto-router settings."
      : "Route any OpenAI-compatible, Responses, or Anthropic-compatible API through the local proxy with rate limiting and auto-routing.";

    if (typeof dialogs?.open === "function" && typeof ui.Dialog === "function") {
      dialogs.open((dialog) => {
        const { form, footerEl } = buildBodyAndFooter(() => dialog.close());
        return createComponent(ui.Dialog, {
          title,
          description,
          size: "large",
          children: form,
          footer: footerEl,
        });
      });
    } else {
      const previouslyFocused = document.activeElement;
      const backdrop = document.createElement("div");
      backdrop.className = "prism-dlg-backdrop";
      backdrop.setAttribute("role", "dialog");
      backdrop.setAttribute("aria-modal", "true");
      backdrop.setAttribute("aria-label", title);
      const card = document.createElement("div");
      card.className = "prism-dlg-card";
      const h = document.createElement("strong");
      h.textContent = title;
      h.style.fontSize = "15px";
      const d = document.createElement("div");
      d.className = "prism-dlg-hint";
      d.textContent = description;
      d.id = "prism-dlg-desc-" + crypto.randomUUID();
      backdrop.setAttribute("aria-describedby", d.id);
      const close = () => {
        if (!backdrop.isConnected) return;
        backdrop.remove();
        document.removeEventListener("keydown", onKey, true);
        if (previouslyFocused && typeof previouslyFocused.focus === "function") previouslyFocused.focus();
      };
      const focusables = () => [...backdrop.querySelectorAll(
        'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
      )].filter((el) => !el.disabled && el.getClientRects().length > 0);
      function onKey(e) {
        if (e.key === "Escape") { e.preventDefault(); close(); return; }
        if (e.key !== "Tab") return;
        const list = focusables();
        if (!list.length) return;
        const first = list[0], last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !backdrop.contains(document.activeElement))) {
          e.preventDefault(); first.focus();
        }
      }
      backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
      document.addEventListener("keydown", onKey, true);
      const { form, footerEl } = buildBodyAndFooter(close);
      card.append(h, d, form, footerEl);
      backdrop.appendChild(card);
      document.body.appendChild(backdrop);
      // Move focus into the dialog on the next frame, after its inputs exist.
      requestAnimationFrame(() => { const first = focusables()[0]; if (first) first.focus(); });
    }
  }

  // ---- provider bar (always visible at top: [Provider tabs ...] [+]) ------
  const gwBar = document.createElement("div");
  gwBar.className = "prism-gateways";
  gwBar.setAttribute("role", "tablist");
  gwBar.setAttribute("aria-label", "Configured providers");
  root.appendChild(gwBar);
  let gwBarSig = "";
  createEffect(() => {
    const rawList = knownGateways();
    const list = rawList.length
      ? rawList
      : [{ id: "prism", label: "Prism", primary: true, upstream: "", routePrefix: "/v1" }];
    const cur = currentGwId() || list[0]?.id || "prism";
    const sig = JSON.stringify([list.map((g) => [g.id, g.label]), cur]);
    if (sig === gwBarSig) return;
    gwBarSig = sig;
    gwBar.textContent = "";
    for (const g of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.className = "prism-gw-tab";
      btn.textContent = g.label || g.id;
      btn.setAttribute("aria-selected", String(g.id === cur));
      btn.setAttribute("aria-controls", bodyId);
      btn.title = `${g.label || g.id}${g.upstream ? ` (${g.routePrefix || "/v1"} -> ${g.upstream})` : ""}`;
      btn.onclick = () => {
        if (g.id === cur) return;
        switchGateway(g.id);
      };
      gwBar.appendChild(btn);
    }
    const addTabBtn = iconAction(() => "Add provider", {
      icon: icons.plus || "plus",
      label: "Add provider",
      variant: "ghost",
      size: "small",
      onClick: () => openProviderDialog(null),
    });
    addTabBtn.style.marginLeft = "auto";
    gwBar.appendChild(addTabBtn);
  });

  // ---- header -------------------------------------------------------------
  const head = document.createElement("div");
  head.id = bodyId;
  head.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap";

  const heading = document.createElement("div");
  heading.textContent = headingText || "Usage";
  heading.style.cssText = "font-weight:var(--font-weight-bold,670);font-size:var(--font-size-small,13px);letter-spacing:.01em";
  head.appendChild(heading);
  const pacing = document.createElement("span");
  // Base wrapping on the available panel width, never on the changing countdown text.
  pacing.style.cssText = "flex:1 1 8rem;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11px;color:var(--v2-text-text-muted);font-variant-numeric:tabular-nums";
  head.appendChild(pacing);

  let win = activeView().win;
  const buttons = {};
  const ranges = document.createElement("div");
  ranges.className = "prism-ranges";
  ranges.style.setProperty("--range-count", WINDOWS.length);
  ranges.style.setProperty("--range-index", WINDOWS.indexOf(win));
  ranges.setAttribute("role", "group");
  ranges.setAttribute("aria-label", "Usage time range");
  head.appendChild(ranges);
  for (const w of WINDOWS) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = w === "24u" ? "Today" : w === "all" ? "All" : w;
    if (w === "24u") b.title = "Since local midnight";
    if (w === "24h") b.title = "Last 24 hours";
    b.className = "prism-range";
    b.onclick = (event) => {
      if (win === w) return;
      win = w;
      activeView().win = w;
      ranges.toggleAttribute("data-animate", event.detail > 0);
      ranges.style.setProperty("--range-index", WINDOWS.indexOf(w));
      paint();
    };
    buttons[w] = b;
    ranges.appendChild(b);
  }

  // Key filter next to the window pills: "all" (combined, the default) or one key.
  const [keyView, setKeyViewSignal] = createSignal(activeView().keyView);
  const setKeyView = (v) => { activeView().keyView = v; setKeyViewSignal(v); };
  const waitLabels = {
    "session-budget": "Saving room for sessions",
    "rpm-pacing": "Spacing requests · RPM", "tpm-pacing": "Spacing requests · TPM",
    "rpm-limit": "Waiting for RPM", "tpm-limit": "Waiting for TPM",
    "tpd-limit": "Waiting for daily token budget", upstream: "Upstream cooldown",
  };
  createEffect(() => {
    const status = activeStatus();
    const threshold = status?.globalLimits?.paceStartPercent;
    if (threshold == null) {
      pacing.textContent = "Pacing unavailable";
      pacing.title = "No live pacing report from the proxy";
      return;
    }
    const active = Object.entries(status.global || {}).filter(([slot, state]) =>
      (keyView() === "all" || slot === `global|${keyView()}`) && state.wait?.remainingMs > 0
    );
    const sampledAt = status.updated ?? Date.now();
    function updateLabel() {
      const elapsed = Math.max(0, Date.now() - sampledAt);
      const waits = active.map(([slot, state]) => {
        const key = status.keys > 1 ? `Key ${slot.split("|")[1] || "default"}: ` : "";
        const { reason, releaseAmount, remainingMs } = state.wait;
        if (elapsed >= remainingMs) return `${key}Rechecking capacity…`;
        const seconds = `${(Math.ceil((remainingMs - elapsed) / 100) / 10).toFixed(1)}s`;
        const unit = reason.startsWith("tpm") || reason.startsWith("tpd") || reason === "session-budget" ? "tokens" : releaseAmount === 1 ? "slot" : "slots";
        const detail = releaseAmount > 0 ? `${fmt(releaseAmount)} ${unit} free in ${seconds}` : seconds;
        return `${key}${waitLabels[reason] || "Waiting"} · ${detail}`;
      });
      const off = threshold >= 100 || (status.globalLimits.requests === "off" && status.globalLimits.tokens === "off" && (status.globalLimits.tokensPerDay || "off") === "off");
      pacing.textContent = waits.length ? waits[0] + (waits.length > 1 ? ` (+${waits.length - 1})` : "") : off ? "Pacing off" : "No pacing delay";
      pacing.title = waits.length ? waits.join("\n") : off ? "Adaptive pacing is disabled" : `Adaptive pacing starts above ${threshold}% of a key’s RPM or TPM limit`;
    }
    updateLabel();
    if (active.length) {
      const timer = setInterval(updateLabel, 100);
      onCleanup(() => clearInterval(timer));
    }
  });
  const keyFilterBox = document.createElement("span");
  keyFilterBox.style.cssText = "display:inline-flex;align-items:center;gap:4px;margin-left:6px;padding-left:8px;border-left:" + BORDER;
  const [keyOptions, setKeyOptions] = createSignal([{ value: "all", label: "All keys" }]);
  let keySelectFallback = null;
  if (typeof ui.Select === "function") {
    insert(keyFilterBox, createComponent(ui.Select, {
      label: "Usage for key",
      get options() { return keyOptions(); },
      get value() { return keyView(); },
      onChange: (v) => { setKeyView(v); paint(); },
    }));
  } else {
    keySelectFallback = document.createElement("select");
    keySelectFallback.setAttribute("aria-label", "Usage for key");
    keySelectFallback.style.cssText = [
      "padding:3px 8px", "border-radius:var(--radius-md,6px)", "border:" + BORDER,
      "background:transparent", "color:var(--v2-text-text-base)", "cursor:pointer", "font:inherit", "line-height:1.5",
    ].join(";");
    keySelectFallback.onchange = () => { setKeyView(keySelectFallback.value); paint(); };
    keyFilterBox.appendChild(keySelectFallback);
  }
  let keyOptionsSig = "";
  function renderKeyFilter() {
    if (keys.length < 2) {
      setKeyView("all");
      keyFilterBox.remove();
      return;
    }
    if (!keyFilterBox.parentNode) head.insertBefore(keyFilterBox, configBtn);
    const ids = ["all", ...keys.filter((k) => k.enabled !== false).map((k) => String(k.index))];
    if (!ids.includes(keyView())) setKeyView("all");
    const sig = ids.join(",");
    if (sig !== keyOptionsSig) {
      keyOptionsSig = sig;
      setKeyOptions(ids.map((id) => ({ value: id, label: id === "all" ? "All keys" : "Key " + id })));
      if (keySelectFallback) {
        keySelectFallback.textContent = "";
        for (const id of ids) {
          const o = document.createElement("option");
          o.value = id;
          o.textContent = id === "all" ? "All keys" : "Key " + id;
          keySelectFallback.appendChild(o);
        }
      }
    }
    if (keySelectFallback) keySelectFallback.value = keyView();
  }

  const [refreshing, setRefreshing] = createSignal(false);
  const configBtn = iconAction(() => "Configure provider", {
    icon: icons.sliders || "sliders",
    label: "Configure provider",
    variant: "ghost",
    size: "small",
    onClick: async () => {
      // Refresh gateway metadata first so Configure always reflects the latest
      // saved limits, modelList, upstream URL, and auto-router config.
      let list = knownGateways();
      try {
        const res = await panel.gateways();
        if (Array.isArray(res?.gateways) && res.gateways.length) {
          setKnownGateways(res.gateways);
          list = res.gateways;
        }
      } catch {}
      const curId = currentGwId() || list[0]?.id || "prism";
      let found = list.find((g) => g.id === curId) || list[0];
      if (!found) {
        const st = activeStatus();
        const keyCount = Math.max(1, st?.keys || 1);
        const capFrom = (spec) => {
          const m = /^(\d+)\//.exec(String(spec || ""));
          return m ? Math.round(Number(m[1]) / keyCount) : 0;
        };
        found = {
          id: curId,
          label: curId === "prism" ? "Prism" : (headingText || curId),
          primary: true,
          upstream: st?.upstream || "",
          protocol: "openai-responses",
          limits: {
            rpm: capFrom(st?.globalLimits?.requests),
            tpm: capFrom(st?.globalLimits?.tokens),
            tokensPerDay: capFrom(st?.globalLimits?.tokensPerDay),
          },
        };
      }
      openProviderDialog(found);
    },
  });
  const refreshBtn = iconAction(() => "Refresh usage", {
    icon: "refresh", label: "Refresh usage", variant: "ghost", size: "small",
    get busy() { return refreshing(); }, onClick: () => refresh(true, true),
  });
  head.append(configBtn, refreshBtn);
  root.appendChild(head);

  const live = document.createElement("section");
  live.setAttribute("aria-label", "Live rate limits");
  const caption = document.createElement("strong");
  caption.textContent = "Live rate limits";
  caption.style.cssText = "font-size:11px;font-weight:var(--font-weight-medium,530);letter-spacing:.04em;text-transform:uppercase;color:var(--v2-text-text-muted);display:block;margin-bottom:4px";
  const rates = document.createElement("div");
  rates.className = "prism-live-rates";
  live.append(caption, rates);
  root.appendChild(live);

  // ---- plan limits (minute / 5-hour / week) -------------------------------
  const plan = document.createElement("section");
  plan.setAttribute("aria-label", "Plan limits");
  const planCaption = document.createElement("strong");
  planCaption.textContent = "Plan limits";
  const planRates = document.createElement("div");
  planRates.className = "prism-live-rates";
  plan.append(planCaption, planRates);
  root.appendChild(plan);

  const PLAN_LABELS = [
    ["requests", "req"],
    ["input", "in"],
    ["cacheWrite", "cw"],
    ["cacheRead", "cr"],
    ["output", "out"],
    ["cost", "$"],
  ];
  const PLAN_WINDOW_NAMES = { minute: "Minute", fiveHour: "5 hours", week: "Week" };
  const planRows = new Map();
  createEffect(() => {
    const data = planLimits();
    if (!data?.windows) {
      planRates.textContent = "Plan limits unavailable";
      planRows.clear();
      return;
    }
    const rows = [];
    for (const [name, w] of Object.entries(data.windows)) {
      const title = PLAN_WINDOW_NAMES[name] || name;
      let worst = null;
      const parts = [];
      for (const [field, short] of PLAN_LABELS) {
        const cap = w.caps?.[field];
        if (!cap) continue;
        const used = w.used?.[field] || 0;
        const pct = (used / cap) * 100;
        parts.push(`${short} ${fmt(used)} / ${fmt(cap)} (${pct.toFixed(1)}%)`);
        if (!worst || pct > worst.pct) worst = { field, short, used, cap, pct };
      }
      if (!worst) continue;
      if (!planRows.has(name)) {
        const row = document.createElement("div");
        row.className = "prism-rate";
        const heading = document.createElement("span");
        heading.textContent = title;
        const value = document.createElement("span");
        const meter = document.createElement("meter");
        meter.setAttribute("aria-label", `Plan ${title}`);
        const track = document.createElement("div");
        track.className = "prism-rate-track";
        track.appendChild(meter);
        row.append(heading, value, track);
        planRows.set(name, { row, value, meter, track });
      }
      const { row, value, meter, track } = planRows.get(name);
      const reset = w.resetInSec > 0 ? `resets in ${idleText(w.resetInSec * 1000)}` : "resetting";
      meter.max = 100;
      meter.value = worst.pct;
      track.style.setProperty("--rate-fill", Math.min(1, worst.pct / 100));
      value.textContent = `${worst.pct.toFixed(worst.pct >= 10 ? 0 : 1)}% · ${reset}`;
      row.title = `${title} · ${worst.short} ${fmt(worst.used)} / ${fmt(worst.cap)}\n` +
        parts.join("\n") + `\n${reset} (${new Date(w.end).toLocaleTimeString()})`;
      meter.setAttribute("aria-valuetext", row.title);
      rows.push(row);
    }
    for (const [name, r] of planRows) if (!rows.includes(r.row)) planRows.delete(name);
    if (planRates.childNodes.length !== rows.length || rows.some((row, i) => planRates.children[i] !== row)) {
      planRates.replaceChildren(...rows);
    }
  });
  const rateRows = new Map();
  createEffect(() => {
    const status = activeStatus();
    if (!status?.globalLimits || !status.global) {
      live.hidden = false;
      rates.textContent = "Live counters unavailable";
      rateRows.clear();
      return;
    }
    const count = Math.max(1, status.keys || 1);
    const visible = new Set();
    const specs = [];
    if (status.globalLimits.requests && status.globalLimits.requests !== "off") {
      specs.push(["RPM", "requests", "used", /^(\d+)\/([\d.]+)s$/, "seconds"]);
    }
    if (status.globalLimits.tokens && status.globalLimits.tokens !== "off") {
      specs.push(["TPM", "tokens", "tokensUsed", /^(\d+)\/([\d.]+)s$/, "seconds"]);
    }
    if (status.globalLimits.tokensPerDay && status.globalLimits.tokensPerDay !== "off") {
      specs.push(["Tokens / day", "tokensPerDay", "dayTokensUsed", /^(\d+)\/([\d.]+)h$/, "hours"]);
    }
    if (!specs.length) {
      live.hidden = true;
      rates.replaceChildren();
      rateRows.clear();
      return;
    }
    live.hidden = false;
    for (let slot = 1; slot <= count; slot++) {
      if (keyView() !== "all" && keyView() !== String(slot)) continue;
      const snapshot = status.global[`global|${slot}`] ?? (count === 1 ? status.global.global : undefined);
      for (const [name, kind, field, re, unitWord] of specs) {
        const rawSpec = String(status.globalLimits[kind] || "");
        const limit = re.exec(rawSpec);
        const label = kind === "tokensPerDay"
          ? (limit && Number(limit[2]) !== 24 ? `Tokens / ${limit[2]}h` : name)
          : (limit && Number(limit[2]) !== 60 ? `${kind} / ${limit[2]}s` : name);
        const title = count > 1 ? `Key ${slot} · ${label}` : label;
        visible.add(title);
        if (!rateRows.has(title)) {
          const row = document.createElement("div");
          row.className = "prism-rate";
          const heading = document.createElement("span");
          heading.textContent = title;
          const value = document.createElement("span");
          const meter = document.createElement("meter");
          meter.setAttribute("aria-label", title);
          const track = document.createElement("div");
          track.className = "prism-rate-track";
          track.appendChild(meter);
          row.append(heading, value, track);
          rateRows.set(title, { row, value, meter, track });
        }
        const { row, value, meter, track } = rateRows.get(title);
        track.hidden = !limit;
        if (!limit) {
          row.removeAttribute("title");
          value.textContent = "Unavailable";
          continue;
        }
        const cap = Number(limit[1]) / count;
        const used = snapshot?.[field] ?? 0;
        meter.max = cap;
        meter.value = used;
        track.style.setProperty("--rate-fill", Math.min(1, meter.value / meter.max));
        row.title = `${used.toLocaleString()} of ${cap.toLocaleString()} ${kind === "tokensPerDay" ? "tokens" : kind} in the last ${limit[2]} ${unitWord}`;
        meter.setAttribute("aria-valuetext", row.title);
        value.textContent = `${fmt(used)} / ${fmt(cap)}`;
      }
    }
    const rows = Array.from(visible, title => rateRows.get(title).row);
    if (rates.childNodes.length !== rows.length || rows.some((row, i) => rates.children[i] !== row)) {
      rates.replaceChildren(...rows);
      for (const title of rateRows.keys()) if (!visible.has(title)) rateRows.delete(title);
    }
  });

  // ---- auto router status (shown when gateway configures models.auto) -----
  const autoRouterBox = document.createElement("div");
  autoRouterBox.className = "prism-autorouter";
  autoRouterBox.hidden = true;
  root.appendChild(autoRouterBox);
  createEffect(() => {
    const ar = activeStatus()?.autoRouter;
    if (!ar || !ar.active) {
      autoRouterBox.hidden = true;
      autoRouterBox.removeAttribute("data-fallback");
      autoRouterBox.textContent = "";
      return;
    }
    autoRouterBox.hidden = false;
    if (ar.reason) autoRouterBox.setAttribute("data-fallback", "true");
    else autoRouterBox.removeAttribute("data-fallback");
    autoRouterBox.textContent = "";
    const label = document.createElement("strong");
    label.style.fontWeight = "var(--font-weight-medium,530)";
    label.textContent = `Auto router (${ar.id || "auto"}):`;
    const activeSpan = document.createElement("span");
    activeSpan.textContent = `using ${displayModel(ar.active)}`;
    autoRouterBox.append(label, activeSpan);
    if (ar.reason) {
      const reasonSpan = document.createElement("span");
      reasonSpan.className = "prism-autorouter-reason";
      reasonSpan.textContent = `(${ar.reason})`;
      autoRouterBox.appendChild(reasonSpan);
    }
    if (Array.isArray(ar.candidates) && ar.candidates.length) {
      autoRouterBox.title = ar.candidates.map((c) => {
        const st = c.healthy ? "healthy" : `cooldown ${Math.ceil((c.cooldownRemainingMs || 0) / 1000)}s`;
        return `${c.model} · weight ${c.weight} · ${st}`;
      }).join("\n");
    }
  });

  // ---- summary cards ------------------------------------------------------
  const cards = document.createElement("div");
  cards.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:8px";
  root.appendChild(cards);

  const cardValues = {};
  for (const [key, label] of [["requests", "Requests"], ["input", "Uncached input"], ["cached", "Cached input"], ["output", "Output"], ["cost", "Cost"]]) {
    const card = document.createElement("div");
    card.style.cssText = [
      "padding:9px 11px",
      "border-radius:var(--radius-md,6px)",
      "background:var(--v2-background-bg-layer-01)",
      "border:" + BORDER,
      "min-width:0",
    ].join(";");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", `${label}: —`);
    const k = document.createElement("div");
    k.textContent = label;
    k.setAttribute("aria-hidden", "true");
    k.style.cssText = "font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--v2-text-text-muted)";
    const odo = new Odometer();
    odo.el.style.cssText = "font-size:16px;font-weight:var(--font-weight-bold,670);margin-top:3px;white-space:nowrap";
    odo.ariaTarget = card;
    odo.label = label;
    odo.setValue("—");
    card.appendChild(k);
    card.appendChild(odo.el);
    cards.appendChild(card);
    cardValues[key] = odo;
  }

  // ---- table --------------------------------------------------------------
  const table = document.createElement("table");
  table.setAttribute("role", "table");
  table.setAttribute("aria-label", "Model usage");
  table.style.cssText = "width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;user-select:text;-webkit-user-select:text";
  const modelScroll = document.createElement('div');
  modelScroll.className = 'prism-models prism-table-scroll';
  // The table can be wider than the side panel. Make the scroll container
  // focusable so keyboard users can reach the hidden columns.
  modelScroll.tabIndex = 0;
  modelScroll.setAttribute("role", "region");
  modelScroll.setAttribute("aria-label", "Model usage table");
  modelScroll.appendChild(table);
  const [fullColumns, setFullColumns] = createSignal(false);
  const columnsSlot = document.createElement("div");
  columnsSlot.className = "prism-more-columns";
  insert(columnsSlot, createComponent(ui.Button, {
    variant: "ghost",
    size: "small",
    type: "button",
    get children() { return fullColumns() ? "Show fewer columns" : "Show all columns"; },
    onClick: () => {
      const full = modelScroll.toggleAttribute("data-full");
      setFullColumns(full);
      const btn = columnsSlot.querySelector("button");
      if (btn) btn.setAttribute("aria-expanded", String(full));
    },
  }));
  const initColBtn = columnsSlot.querySelector("button");
  if (initColBtn) initColBtn.setAttribute("aria-expanded", "false");
  root.append(modelScroll, columnsSlot);

  const unused = document.createElement("details");
  unused.className = "prism-unused";
  const unusedHeading = document.createElement("summary");
  unusedHeading.textContent = "Unused models";
  unusedHeading.style.cssText = "cursor:pointer;font-weight:var(--font-weight-medium,530)";
  const tools = document.createElement("div");
  tools.style.cssText = "display:flex;gap:8px;align-items:center;margin:8px 0";
  const [searchQuery, setSearchQuery] = createSignal("");
  const searchWrap = document.createElement("div");
  searchWrap.style.cssText = "min-width:0;flex:1";
  if (typeof ui.TextInput === "function") {
    insert(searchWrap, createComponent(ui.TextInput, {
      type: "search",
      label: "Search unused models",
      placeholder: "Search unused models…",
      get value() { return searchQuery(); },
      onInput: (v) => { setSearchQuery(v); showUnused(); },
    }));
  } else {
    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = "Search unused models…";
    search.setAttribute("aria-label", "Search unused models");
    search.className = "prism-key-field";
    search.oninput = () => { setSearchQuery(search.value); showUnused(); };
    searchWrap.appendChild(search);
  }
  tools.appendChild(searchWrap);
  const [syncing, setSyncing] = createSignal(false);
  insert(tools, createComponent(ui.Button, {
    children: "Sync models", size: "small", variant: "ghost", type: "button",
    get busy() { return syncing(); }, get disabled() { return syncing(); }, onClick: () => syncCatalog(),
  }));
  const catalogNote = document.createElement("div");
  catalogNote.setAttribute("role", "status");
  catalogNote.style.cssText = "color:var(--v2-text-text-muted);font-size:11px";
  const unusedList = document.createElement("ul");
  unusedList.className = "prism-unused-list";
  unusedList.setAttribute("aria-label", "Unused model results");
  unused.append(unusedHeading, tools, catalogNote, unusedList);
  root.appendChild(unused);

  let catalog = panelCache.catalog;
  let catalogDue = panelCache.catalogDue;
  let catalogError = false;
  let usedIds = null;
  let lastList = "";
  function activeModelCatalog() {
    if (isPrimaryGw()) return catalog;
    const gw = knownGateways().find((g) => g.id === currentGwId());
    if (!gw) return [];
    const list = [...(Array.isArray(gw.modelList) ? gw.modelList : [])];
    if (gw.autoConfig?.candidates) {
      for (const c of gw.autoConfig.candidates) if (c?.model && !list.includes(c.model)) list.push(c.model);
    }
    return list;
  }
  function showUnused() {
    const activeCat = activeModelCatalog();
    const ids = activeCat && usedIds ? activeCat.filter(id => !usedIds.has(id)) : null;
    unusedHeading.textContent = ids ? `Unused models (${ids.length})` : "Unused models";
    if (!unused.open) return;
    const query = searchQuery().trim().toLowerCase();
    const matches = (ids || []).filter(id => `${id} ${displayModel(id)}`.toLowerCase().includes(query));
    const notes = [];
    if (isPrimaryGw() && catalogError) notes.push(catalog ? "Sync failed. Showing last synced catalog." : "Model catalog unavailable.");
    if (!usedIds) notes.push("Waiting for usage data.");
    else if (isPrimaryGw() && !catalog && !catalogError) notes.push("Loading model catalog…");
    else if (ids && !matches.length) notes.push(query ? "No matching unused models." : "No unused models in this range.");
    catalogNote.textContent = notes.join(" ");
    const signature = JSON.stringify(matches);
    if (signature === lastList) return;
    lastList = signature;
    unusedList.replaceChildren(...matches.map(id => {
      const item = document.createElement("li");
      const name = modelSwitchButton(id, id, id);
      name.classList.add("prism-unused-name");
      const count = document.createElement("span");
      count.style.cssText = "white-space:nowrap;color:var(--v2-text-text-muted)";
      count.textContent = "0 requests";
      item.append(name, count);
      return item;
    }));
  }
  unused.ontoggle = showUnused;
  const catalogAbort = new AbortController();
  async function syncCatalog() {
    if (syncing() || catalogAbort.signal.aborted) return;
    setSyncing(true);
    try {
      catalog = await syncModels();
      panelCache.catalog = catalog;
      catalogError = false;
    } catch { catalogError = true; }
    finally {
      catalogDue = Date.now() + (catalogError ? 60000 : 15 * 60000);
      panelCache.catalogDue = catalogDue;
      setSyncing(false);
      if (!catalogAbort.signal.aborted) showUnused();
    }
  }

  const footer = document.createElement("div");
  footer.style.cssText = "margin-top:auto;padding-top:6px;color:var(--v2-text-text-faint);font-size:11px";
  root.appendChild(footer);

  // ---- sessions ------------------------------------------------------------
  // Who is using which key right now. One session is glued to one key, so this is
  // also the answer to "which key is busy".
  let sessions = cacheForActive().sessions;
  const sessionsBox = document.createElement("div");
  sessionsBox.style.cssText = "border-top:" + BORDER + ";padding-top:10px;display:flex;flex-direction:column;gap:6px";
  const sessionsHead = document.createElement("div");
  sessionsHead.textContent = "Sessions";
  sessionsHead.style.cssText = "font-size:11px;font-weight:var(--font-weight-medium,530);letter-spacing:.04em;text-transform:uppercase;color:var(--v2-text-text-muted)";
  const sessionsList = document.createElement("div");
  sessionsList.style.cssText = "display:flex;flex-direction:column;gap:3px";
  sessionsBox.appendChild(sessionsHead);
  sessionsBox.appendChild(sessionsList);
  // Sits between the table and the footer, i.e. in the middle of the panel.
  root.insertBefore(sessionsBox, footer);
  const errorsBox = document.createElement("details");
  errorsBox.className = "prism-unused";
  const errorsHeading = document.createElement("summary");
  errorsHeading.style.cssText = "cursor:pointer;font-weight:var(--font-weight-medium,530)";
  const errorsList = document.createElement("ul");
  errorsList.className = "prism-unused-list";
  errorsBox.append(errorsHeading, errorsList);
  root.insertBefore(errorsBox, footer);
  let errorsSignature;
  createEffect(() => {
    const errors = activeStatus()?.recentErrors || [];
    const signature = JSON.stringify(errors);
    if (signature === errorsSignature) return;
    errorsSignature = signature;
    errorsBox.hidden = !errors.length;
    errorsHeading.textContent = errors.length ? `Recent errors (${errors.length}) · HTTP ${errors[0].status}` : "Recent errors";
    errorsList.replaceChildren(...errors.map(error => {
      const row = document.createElement("li");
      row.textContent = `${new Date(error.at).toLocaleTimeString()} · HTTP ${error.status} · ${displayModel(error.model)}`;
      row.title = error.sessionID ? infoOf(error.sessionID)?.title || error.sessionID : "Upstream HTTP response";
      return row;
    }));
  });
  const controlNote = document.createElement('div');
  controlNote.setAttribute('role','status');
  controlNote.style.cssText = "color:var(--v2-text-text-muted);font-size:11px";
  sessionsBox.appendChild(controlNote);

  function renderSessions() {
    const expandedAgents = activeView().expandedAgents;
    const expandedMetrics = activeView().expandedMetrics;
    const focusedGroup = sessionsList.contains(document.activeElement) && document.activeElement.dataset.agentGroup;
    const focusedAction = sessionsList.contains(document.activeElement) && (document.activeElement.dataset.sessionControl || document.activeElement.closest("[data-session-control]")?.dataset.sessionControl);
    const focusedTitle = sessionsList.contains(document.activeElement) && document.activeElement.dataset.metricsFor;
    sessionsList.textContent = "";
    if (!sessions.length) {
      const empty = document.createElement("div");
      empty.textContent = "no sessions in the last 30 minutes";
      empty.style.cssText = "color:var(--v2-text-text-faint);font-size:11px";
      sessionsList.appendChild(empty);
      return;
    }
    const here = sessionId();
    const tbl = document.createElement("table");
    tbl.setAttribute("role", "table");
    tbl.setAttribute("aria-label", "Sessions");
    sessionsList.classList.add('prism-sessions','prism-table-scroll');
    tbl.style.cssText = "width:100%;border-collapse:collapse;font-size:var(--font-size-small,13px);user-select:text;-webkit-user-select:text;cursor:text";
    const head = document.createElement("tr");
    head.setAttribute("role", "row");
    head.className = 'prism-session-head';
    head.appendChild(th("Session", "left"));
    head.appendChild(th("Key", "center", "the key this session is pinned to; all its requests use that key's limits"));
    head.appendChild(th("Model", "left"));
    head.appendChild(th("Req", "right", "requests this session sent in the last minute / its key's per-minute cap for the model. Empty once the minute has passed."));
    head.appendChild(th("TPM", "right", "tokens this session used in the last minute, as a share of its key's per-minute token cap for the model. Empty once the minute has passed."));
    head.appendChild(th("State", "left", "Running sessions, including nested subagents. Each session counts once."));
    head.appendChild(th("Forecast", "right", "Estimated token budget for the next request, not billed usage"));
    head.appendChild(th("Schedule", "left"));
    const thead = document.createElement("thead");
    thead.setAttribute("role", "rowgroup");
    thead.appendChild(head);
    tbl.appendChild(thead);
    const tbody = document.createElement("tbody");
    tbody.setAttribute("role", "rowgroup");
    tbl.appendChild(tbody);

    const nodes = new Map(sessions.map(s => [s.id, { id: s.id, usage: s, info: infoOf(s.id), children: [] }]));
    const roots = [];
    for (const node of nodes.values()) {
      const parentID = node.info?.parentID || node.usage?.parentID;
      if (!parentID || parentID === node.id || node.info?.fork) { roots.push(node); continue; }
      if (!nodes.has(parentID)) nodes.set(parentID, { id: parentID, info: infoOf(parentID), children: [] });
      nodes.get(parentID).children.push(node);
    }
    for (const id of expandedAgents) if (!nodes.get(id)?.children.length) expandedAgents.delete(id);

    function sortSessions(list) {
      for (const node of list) {
        sortSessions(node.children);
        const s = node.usage;
        node.queued = (s?.queued || 0) + node.children.reduce((total,child) => total + child.queued, 0);
        node.rank = s?.sending || (s?.active && !s?.heldBy) ? 0 : s?.heldBy ? 1 : 2;
        node.size = s?.forecast || s?.contextTokens || Infinity;
        const child = node.children[0];
        if (child && (child.rank < node.rank || (child.rank === node.rank && child.size < node.size))) {
          node.rank = child.rank; node.size = child.size;
        }
      }
      list.sort((a,b) => a.rank - b.rank || a.size - b.size || a.id.localeCompare(b.id));
    }
    sortSessions(roots);

    function appendSession(node, target, last) {
      const s = node.usage;
      const tr = document.createElement("tr");
      tr.setAttribute("role", "row");
      tr.title = node.id;
      tr.className = 'prism-session-row';

      const title = node.info?.title || node.info?.name || `${node.id.slice(0, 8)}…${node.id.slice(-4)}`;
      const name = td(title + (node.id === here ? "  · this one" : ""), "left", { last, strong: node.id === here, model: true });
      name.className = 'prism-session-name';
      const label = document.createElement('span');
      label.className = 'prism-title';
      label.textContent = name.textContent;
      name.replaceChildren(label);
      if (s) {
        // Deliberate raw <button> exception: ctx.ui.Button does not support
        // 100%-width text-overflow ellipsis with an inline chevron disclosure.
        const toggle = document.createElement('button');
        toggle.className = 'prism-title-toggle'; toggle.type = 'button'; toggle.dataset.metricsFor = node.id;
        toggle.textContent = label.textContent;
        toggle.title = `${title} — session details`;
        function paintDetails(open) {
          tr.toggleAttribute('data-expanded', open);
          toggle.setAttribute('aria-expanded', String(open));
        }
        paintDetails(expandedMetrics.has(node.id));
        toggle.onclick = () => {
          const open = !expandedMetrics.has(node.id);
          if (open) expandedMetrics.add(node.id); else expandedMetrics.delete(node.id);
          paintDetails(open);
        };
        name.appendChild(toggle);
      }
      name.title = s?.contextTokens != null ? `${node.id}\nLast reported session context: ${s.contextTokens.toLocaleString()} tokens (input + output)` : node.id;
      tr.appendChild(name);
      target.appendChild(tr);
      if (s) appendSessionMetrics(tr, s, last);
      else name.colSpan = 5;
      let running = (s?.sending ?? s?.active) > 0 ? 1 : 0;
      if (!node.children.length) {
        appendState(tr, running, node, last);
        return running;
      }
      const groupRow = target.insertRow();
      groupRow.setAttribute("role", "row");
      const cell = groupRow.insertCell();
      cell.setAttribute("role", "cell");
      cell.className = 'prism-group-cell';
      cell.colSpan = 8;
      cell.style.paddingInlineStart = "12px";
      const group = document.createElement("details");
      group.className = "prism-unused";
      const toggle = document.createElement("summary");
      toggle.style.cssText = "cursor:pointer;padding:3px 0";
      toggle.dataset.agentGroup = node.id;
      toggle.textContent = `Subagents (${node.children.length})`;
      group.open = expandedAgents.has(node.id);
      group.ontoggle = () => {
        if (!group.isConnected) return;
        if (group.open) expandedAgents.add(node.id); else expandedAgents.delete(node.id);
      };
      const scroll = document.createElement("div");
      scroll.style.cssText = "max-height:14rem;overflow:auto";
      const subtable = document.createElement("table");
      subtable.setAttribute("role", "table");
      subtable.style.cssText = tbl.style.cssText;
      subtable.setAttribute("aria-label", `Subagents of ${title}`);
      const subHead = document.createElement("thead");
      subHead.setAttribute("role", "rowgroup");
      subHead.appendChild(head.cloneNode(true));
      const subBody = document.createElement("tbody");
      subBody.setAttribute("role", "rowgroup");
      subtable.append(subHead, subBody);
      node.children.forEach((child, i) => { running += appendSession(child, subBody, i === node.children.length - 1); });
      scroll.appendChild(subtable);
      group.append(toggle, scroll);
      cell.appendChild(group);
      appendState(tr, running, node, last);
      return running;
    }

    function appendSessionMetrics(tr, s, last) {

      tr.appendChild(td(s.key ? `Key ${s.key}` : "no key", "center", { last, muted: !s.key, strong: s.active > 0 }));

      // A session that overflowed shows the model actually serving it, with a *
      // and the model it was meant for in the tooltip.
      const spilled = !!s.from && !!s.model;
      tr.appendChild(td(s.model ? displayModel(s.model) + (spilled ? " *" : "") : "–", "left", {
        last, muted: !s.model, model: true,
        title: spilled ? `overflow: ${displayModel(s.from)} was full, so this session's request runs on ${displayModel(s.model)} (${s.model})` : (s.model || ""),
      }));

      const lim = s.limit;
      // Both figures are rolling-minute counts that the proxy recomputes on every
      // poll, so they empty by themselves as requests age out of the window.
      const reqShown = !!lim && lim.max > 0 && lim.used > 0;
      tr.appendChild(td(reqShown ? `${lim.used}/${lim.max}` : "–", "right", {
        last, muted: !reqShown, strong: reqShown && lim.used >= lim.max,
        title: lim && lim.max > 0
          ? `this session: ${lim.used} of ${lim.max} requests in the last ${Math.round(lim.windowMs / 1000)}s on Key ${s.key} (${s.model})\n` +
            `everyone on Key ${s.key}: ${lim.keyUsed} of ${lim.max}`
          : "",
      }));

      const tpmShown = !!lim && lim.tokenMax > 0 && lim.tokens > 0;
      const tpm = tpmShown ? (lim.tokens / lim.tokenMax) * 100 : 0;
      tr.appendChild(td(tpmShown ? `${tpm < 10 ? tpm.toFixed(1) : Math.round(tpm)}%` : "–", "right", {
        last, muted: !tpmShown, strong: tpmShown && tpm >= 100,
        title: lim && lim.tokenMax > 0
          ? `this session: ${lim.tokens.toLocaleString()} of ${lim.tokenMax.toLocaleString()} tokens in the last ${Math.round(lim.tokenWindowMs / 1000)}s on Key ${s.key} (${s.model})\n` +
            `everyone on Key ${s.key}: ${lim.keyTokens.toLocaleString()} (${((lim.keyTokens / lim.tokenMax) * 100).toFixed(1)}%)`
          : "",
       }));

      ['Key','Model','Requests','TPM'].forEach((label,i) => { tr.cells[i+1].dataset.metric = label; });

    }

    function appendState(tr, running, node, last) {
      const s = node.usage;
      const state = td("", "left", { last });
      state.className = 'prism-session-state';
      if (running > 0) {
        state.textContent = `● ${running} running`;
        state.style.color = "var(--v2-state-fg-success)";
        state.style.fontWeight = "var(--font-weight-bold,670)";
      } else {
        state.textContent = s ? `idle ${idleText(s.idleMs)}` : "–";
        state.style.color = "var(--v2-text-text-faint)";
      }
      state.style.fontVariantNumeric = "tabular-nums";
      const heldBy = s?.heldBy || (node.children.find(c=>c.usage?.heldBy===node.id) ? node.id : null);
      const flags = [];
      if (heldBy) flags.push('Paused');
      if (node.queued) flags.push(`${node.queued} queued`);
      if (s?.next) flags.push('Next on this key');
      if (s?.wait) flags.push(waitLabels[s.wait.reason] || 'Waiting for capacity');
      if (s?.background) flags.push('Background');
      if (flags.length) {
        state.textContent = (running ? `${running} running · ` : '') + flags.join(' · ');
        if (!running) state.style.color = "var(--v2-text-text-base)";
      }
      tr.appendChild(state);
      const forecast = td(s?.forecast ? fmt(s.forecast) : '–','right',{last});
      forecast.dataset.metric = 'Forecast';
      tr.appendChild(forecast);
      if (s?.forecast && (s.active || s.queued)) {
        const brief = document.createElement('span');
        brief.className = 'prism-compact-forecast';
        brief.textContent = ` · ${fmt(s.forecast)} forecast`;
        state.appendChild(brief);
      }
      const action = td('', 'left', { last });
      action.className = 'prism-session-action';
      const actionLabel = !heldBy ? 'Pause session and subagents' : heldBy === node.id ? 'Resume session and subagents' : 'Resume parent session and subagents';
      const tooltipText = heldBy ? actionLabel : `${actionLabel} — resumes automatically within 60s`;
      const [busy, setBusy] = createSignal(false);
      const slot = iconAction(() => tooltipText, {
        icon: heldBy ? (icons.play || "play") : (icons.pause || "pause"),
        label: actionLabel,
        variant: "ghost",
        size: "small",
        get disabled() { return busy(); },
        onClick: async () => {
          setBusy(true);
          try { await control(heldBy ? 'resume' : 'pause', heldBy || node.id); controlNote.textContent = ''; await refresh(); }
          catch { controlNote.textContent = 'Could not update scheduling. Try again.'; }
          finally { setBusy(false); }
        },
      });
      slot.dataset.sessionControl = node.id;
      action.appendChild(slot); tr.appendChild(action);

    }
    roots.forEach((node, i) => appendSession(node, tbody, i === roots.length - 1));
    sessionsList.appendChild(tbl);
    if (focusedGroup) sessionsList.querySelector(`summary[data-agent-group="${CSS.escape(focusedGroup)}"]`)?.focus({ preventScroll: true });
    if (focusedAction) (sessionsList.querySelector(`[data-session-control="${CSS.escape(focusedAction)}"] button`) || sessionsList.querySelector(`button[data-session-control="${CSS.escape(focusedAction)}"]`))?.focus({preventScroll:true});
    if (focusedTitle) sessionsList.querySelector(`button[data-metrics-for="${CSS.escape(focusedTitle)}"]`)?.focus({preventScroll:true});
  }

  renderSessions();

  // ---- Streaming & Animation ------------------------------------------------
  const animBox = document.createElement("div");
  animBox.style.cssText = "border-top:" + BORDER + ";padding:10px 0;display:flex;flex-direction:column;gap:6px";

  const animTitle = document.createElement("div");
  animTitle.textContent = "Streaming & Animation";
  animTitle.style.cssText = "font-size:11px;font-weight:var(--font-weight-medium,530);letter-spacing:.04em;text-transform:uppercase;color:var(--v2-text-text-muted)";
  animBox.appendChild(animTitle);

  // Initialize settings & observer once per panel mount (guards prevent dupes)
  const animSettings = _loadAnimSettings();
  _startPrismAnimations(animSettings);

  // --- master toggle --------------------------------------------------------
  const [masterEnabled, setMasterEnabled] = createSignal(animSettings.masterEnabled);
  const masterRow = document.createElement("label");
  masterRow.className = "prism-streaming-checkbox";
  const masterCb = document.createElement("input");
  masterCb.type = "checkbox";
  masterCb.checked = animSettings.masterEnabled;
  masterRow.appendChild(masterCb);
  const masterSpan = document.createElement("span");
  masterSpan.textContent = "Enable chat animations";
  masterRow.appendChild(masterSpan);
  animBox.appendChild(masterRow);
  createEffect(() => { masterCb.checked = masterEnabled(); });
  masterCb.addEventListener("change", () => {
    const v = masterCb.checked;
    setMasterEnabled(v);
    animSettings.masterEnabled = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
    _syncAnimCssVars();
  });

  // --- helper for slider groups ---------------------------------------------
  function makeSlider(label, min, max, step, value, suffix, onChange, hint) {
    const section = document.createElement("div");
    section.className = "prism-streaming-section";
    const head = document.createElement("div");
    head.className = "prism-streaming-heading";
    head.textContent = label;
    section.appendChild(head);
    const row = document.createElement("div");
    row.className = "prism-streaming-row";
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    const valSpan = document.createElement("span");
    valSpan.className = "prism-streaming-value";
    valSpan.textContent = String(value) + (suffix || "");
    input.addEventListener("input", () => { valSpan.textContent = input.value + (suffix || ""); });
    input.addEventListener("change", () => { onChange(Number(input.value)); });
    row.appendChild(input);
    row.appendChild(valSpan);
    section.appendChild(row);
    if (hint) {
      const h = document.createElement("div");
      h.className = "prism-streaming-hint";
      h.textContent = hint;
      section.appendChild(h);
    }
    return { section, input, valSpan };
  }

  // --- Section 1: SSE Token Pacer -------------------------------------------
  const pacerBox = document.createElement("div");
  pacerBox.className = "prism-streaming-section";
  const pacerHead = document.createElement("div");
  pacerHead.className = "prism-streaming-heading";
  pacerHead.textContent = "SSE Token Pacer";
  pacerBox.appendChild(pacerHead);

  const [tokenPace, setTokenPace] = createSignal(40);
  const [tokenBurst, setTokenBurst] = createSignal(5);

  async function savePacing() {
    try {
      await panel.pacing({
        gateway: currentGwId(),
        method: "POST",
        body: { tokenPace: tokenPace(), tokenBurst: tokenBurst() },
      });
    } catch {}
  }

  const paceSlider = makeSlider("Token pace", 0, 200, 5, 40, "ms", (v) => {
    setTokenPace(v);
    savePacing();
  }, "Delay between streamed tokens");
  pacerBox.appendChild(paceSlider.section);

  const burstSlider = makeSlider("Token burst", 1, 20, 1, 5, "", (v) => {
    setTokenBurst(v);
    savePacing();
  }, "Tokens sent in each burst");
  pacerBox.appendChild(burstSlider.section);
  animBox.appendChild(pacerBox);

  async function loadPacing() {
    try {
      const res = await panel.pacing({ gateway: currentGwId() });
      if (res && typeof res.tokenPace === "number") {
        setTokenPace(res.tokenPace);
        paceSlider.input.value = String(res.tokenPace);
        paceSlider.valSpan.textContent = String(res.tokenPace) + "ms";
      }
      if (res && typeof res.tokenBurst === "number") {
        setTokenBurst(res.tokenBurst);
        burstSlider.input.value = String(res.tokenBurst);
        burstSlider.valSpan.textContent = String(res.tokenBurst);
      }
    } catch {}
  }
  loadPacing();

  // --- Section 2: Text Fade -------------------------------------------------
  const fadeBox = document.createElement("div");
  fadeBox.className = "prism-streaming-section";
  const fadeHead = document.createElement("div");
  fadeHead.className = "prism-streaming-heading";
  fadeHead.textContent = "Text Fade";
  fadeBox.appendChild(fadeHead);

  // Native-only mode: leave the desktop app's own fade untouched and skip the
  // PRISM wipe entirely (no --prism-* duration override either).
  const nativeFadeRow = document.createElement("label");
  nativeFadeRow.className = "prism-streaming-checkbox";
  const nativeFadeCb = document.createElement("input");
  nativeFadeCb.type = "checkbox";
  nativeFadeCb.checked = Boolean(animSettings.nativeTextFade);
  nativeFadeRow.appendChild(nativeFadeCb);
  const nativeFadeLbl = document.createElement("span");
  nativeFadeLbl.textContent = "Use OpenCode's built-in fade only";
  nativeFadeRow.appendChild(nativeFadeLbl);
  fadeBox.appendChild(nativeFadeRow);
  nativeFadeCb.addEventListener("change", () => {
    const v = nativeFadeCb.checked;
    animSettings.nativeTextFade = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
    _syncAnimCssVars();
    if (v) {
      document.querySelectorAll(".prism-line-fade").forEach((el) => {
        el.classList.remove("prism-line-fade", "prism-code-block");
        el.style.animationDelay = "";
      });
    }
  });

  const textFadeSlider = makeSlider("Text fade duration", 0, 600, 10, animSettings.textFadeDuration, "ms", (v) => {
    animSettings.textFadeDuration = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
    _syncAnimCssVars();
  });
  fadeBox.appendChild(textFadeSlider.section);

  const codeFadeSlider = makeSlider("Code fade duration", 0, 600, 10, animSettings.codeFadeDuration, "ms", (v) => {
    animSettings.codeFadeDuration = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
    _syncAnimCssVars();
  });
  fadeBox.appendChild(codeFadeSlider.section);

  const staggerSlider = makeSlider("Stagger", 0, 100, 5, animSettings.stagger, "ms", (v) => {
    animSettings.stagger = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
  });
  fadeBox.appendChild(staggerSlider.section);
  animBox.appendChild(fadeBox);

  // --- Section 3: Message Entrance ------------------------------------------
  const entranceBox = document.createElement("div");
  entranceBox.className = "prism-streaming-section";
  const entranceHead = document.createElement("div");
  entranceHead.className = "prism-streaming-heading";
  entranceHead.textContent = "Message Entrance";
  entranceBox.appendChild(entranceHead);

  const [entranceEnabled, setEntranceEnabled] = createSignal(animSettings.entranceEnabled);
  const entranceCbRow = document.createElement("label");
  entranceCbRow.className = "prism-streaming-checkbox";
  const entranceCb = document.createElement("input");
  entranceCb.type = "checkbox";
  entranceCb.checked = animSettings.entranceEnabled;
  entranceCbRow.appendChild(entranceCb);
  const entranceCbLbl = document.createElement("span");
  entranceCbLbl.textContent = "Enable message entrance";
  entranceCbRow.appendChild(entranceCbLbl);
  entranceBox.appendChild(entranceCbRow);

  createEffect(() => { entranceCb.checked = entranceEnabled(); });
  entranceCb.addEventListener("change", () => {
    const v = entranceCb.checked;
    setEntranceEnabled(v);
    animSettings.entranceEnabled = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
  });

  const enterDurSlider = makeSlider("Entrance duration", 50, 400, 10, animSettings.entranceDuration, "ms", (v) => {
    animSettings.entranceDuration = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
    _syncAnimCssVars();
  });
  entranceBox.appendChild(enterDurSlider.section);

  const liftSlider = makeSlider("Lift distance", 0, 12, 1, animSettings.lift, "px", (v) => {
    animSettings.lift = v;
    _prismAnimSettings = animSettings;
    _saveAnimSettings(animSettings);
    _syncAnimCssVars();
  });
  entranceBox.appendChild(liftSlider.section);
  animBox.appendChild(entranceBox);

  root.insertBefore(animBox, footer);

  // ---- manual ping ---------------------------------------------------------
  // One tiny prompt per model at the push of a button, to see which models are
  // alive and what each calls itself.
  const pingBox = document.createElement("div");
  pingBox.style.cssText = "border-top:" + BORDER + ";padding-top:10px;display:flex;flex-direction:column;gap:8px";

  const pingRow = document.createElement("div");
  pingRow.style.cssText = "display:flex;align-items:center;gap:8px";

  const [pingBusy, setPingBusy] = createSignal(false);
  insert(pingRow, createComponent(ui.Button, {
    variant: "neutral", size: "small", type: "button", onClick: ping,
    get busy() { return pingBusy(); },
    get disabled() { return pingBusy(); },
    get children() { return pingBusy() ? "Pinging…" : "Ping models"; },
  }));

  // One-click copy of the whole result as tab-separated rows, so it pastes into
  // a sheet or chat. The table itself is selectable too.
  const COPY_LABEL = "Copy for Discord";
  const [canCopy, setCopyState] = createSignal(false);
  const [copyLabel, setCopyLabel] = createSignal(COPY_LABEL);
  let copyTimer;
  const copyBtn = iconAction(copyLabel, {
    get icon() { return copyLabel() === "Copied" ? "check" : copyLabel() === "Copy failed" ? "warning" : "copy"; },
    get label() { return copyLabel(); }, get disabled() { return !canCopy(); },
    size: "small", variant: "ghost", onClick: copyResults,
  });
  pingRow.appendChild(copyBtn);

  const pingNote = document.createElement("span");
  pingNote.textContent = '"state your model and say pong"';
  pingNote.style.cssText = "color:var(--v2-text-text-faint);font-size:11px";
  pingRow.appendChild(pingNote);
  pingBox.appendChild(pingRow);

  const pingOut = document.createElement("div");
  pingOut.style.cssText = "overflow:auto;font-variant-numeric:tabular-nums";
  pingBox.appendChild(pingOut);
  root.appendChild(pingBox);

  let pingText = "";
  // A monospace table inside a code block: Discord keeps the padding, so the
  // columns line up when pasted as one message.
  function discordPingTable(results) {
    const rows = results.map((p) => [
      displayModel(p.model),
      p.ok ? "ok" : p.skipped ? "skipped" : "failed",
      p.ms ? secs(p.ms) : "-",
      String((p.ok ? p.text : p.error) || "").replace(/\s+/g, " ").trim(),
    ]);
    const head = ["Model", "Status", "Time", "Reply"];
    const widths = [0, 1, 2].map((i) => Math.max(head[i].length, ...rows.map((r) => r[i].length)));
    const line = (cells) => `${cells[0].padEnd(widths[0])}  ${cells[1].padEnd(widths[1])}  ${cells[2].padEnd(widths[2])}  ${cells[3]}`;
    const body = [head, ...rows].map(line).join("\n").replace(/```/g, "'''");
    return "```\n" + body + "\n```";
  }
  async function copyResults() {
    if (!pingText) return;
    // execCommand through a focused textarea first: it does not depend on the
    // clipboard permission the desktop shell may deny.
    let ok = false;
    const ta = document.createElement("textarea");
    ta.value = pingText;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    if (!ok && navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(pingText); ok = true; } catch {}
    }
    setCopyLabel(ok ? "Copied" : "Copy failed");
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setCopyLabel(COPY_LABEL), 1400);
  }

  async function ping() {
    if (pingBusy()) return;
    setPingBusy(true);
    pingOut.textContent = "";
    pingText = "";
    setCopyState(false);
    const waiting = document.createElement("div");
    waiting.textContent = "asking every model…";
    waiting.style.cssText = "color:var(--v2-text-text-muted)";
    pingOut.appendChild(waiting);
    try {
      const j = await panel.ping(currentGwId() ? { gateway: currentGwId() } : {});
      pingOut.textContent = "";
      const results = j.results || [];
      if (!results.length) {
        const none = document.createElement("div");
        none.textContent = "no models answered";
        none.style.cssText = "color:var(--v2-text-text-muted)";
        pingOut.appendChild(none);
      } else {
        const tbl = document.createElement("table");
        tbl.style.cssText = "width:100%;border-collapse:collapse;font-size:var(--font-size-small,13px);user-select:text;-webkit-user-select:text;cursor:text";
        const head = document.createElement("tr");
        head.appendChild(th("Model", "left"));
        head.appendChild(th("Status", "left"));
        head.appendChild(th("Reply", "left"));
        head.appendChild(th("Time", "right"));
        tbl.appendChild(head);
        results.forEach((p, i) => {
          const last = i === results.length - 1;
          const tr = document.createElement("tr");
          tr.appendChild(td(displayModel(p.model), "left", { last, title: p.model, model: true }));
          const status = p.ok ? "ok" : p.skipped ? "skipped" : "failed";
          const st = td(status, "left", { last, muted: !p.ok, strong: p.ok });
          if (!p.ok) st.style.color = "var(--v2-state-fg-danger)";
          tr.appendChild(st);
          const reply = td(p.ok ? (p.text || "") : (p.error || ""), "left", {
            last, muted: !p.ok,
            title: p.ok ? "" : `${p.model}: ${p.error || ""}`,
          });
          reply.style.whiteSpace = "pre-wrap";
          reply.style.wordBreak = "break-word";
          reply.style.maxWidth = "340px";
          tr.appendChild(reply);
          tr.appendChild(td(p.ms ? secs(p.ms) : "-", "right", { last, muted: !p.ms }));
          tbl.appendChild(tr);
        });
        pingOut.appendChild(tbl);
        pingText = discordPingTable(results);
        setCopyState(true);
      }
      // pings are real requests, so refresh the numbers too
      refresh();
    } catch (e) {
      pingOut.textContent = "";
      pingText = "";
      setCopyState(false);
      const err = document.createElement("div");
      err.textContent = "ping failed: " + ((e && e.message) || "unreachable");
      err.style.cssText = "color:var(--v2-text-text-muted)";
      pingOut.appendChild(err);
    } finally {
      setPingBusy(false);
    }
  }

  // ---- keys ---------------------------------------------------------------
  // The gateway meters each key separately, so a second key is a second set of
  // per-model windows. Stored next to the plugin, never in opencode.json.
  let keys = cacheForActive().keys;
  let pins = cacheForActive().pins;
  const keysUrlForActive = () => {
    const base = endpoint.replace(/\/usage\/?$/, "");
    const gw = currentGwId();
    return gw && !isPrimaryGw() ? `${base}/gw/${encodeURIComponent(gw)}/keys` : `${base}/keys`;
  };
  const keyBox = document.createElement("div");
  keyBox.style.cssText = "border-top:" + BORDER + ";padding-top:10px;display:flex;flex-direction:column;gap:6px";

  // Deliberate raw <button> exception: ctx.ui has no disclosure-header button;
  // it uses ui.Icon for the chevron and native hover/weight tokens.
  const keyHead = document.createElement("button");
  // Collapsed by default: keys are masked, but there is no reason to keep them on
  // screen. Click the heading to open.
  const [keysOpen, setKeysOpenSignal] = createSignal(activeView().keysOpen);
  const setKeysOpen = (v) => { activeView().keysOpen = v; setKeysOpenSignal(v); };
  const [disabledOpen, setDisabledOpenSignal] = createSignal(activeView().disabledOpen ?? false);
  const setDisabledOpen = (v) => { activeView().disabledOpen = v; setDisabledOpenSignal(v); };
  keyHead.type = "button";
  keyHead.className = "prism-key-heading";
  insert(keyHead, createComponent(ui.Icon, { get name() { return keysOpen() ? "chevron-down" : "chevron-right"; }, size: "small" }));
  const keyCaption = document.createElement("span");
  keyHead.appendChild(keyCaption);
  keyBox.appendChild(keyHead);
  const keyBody = document.createElement("div");
  keyBody.id = "prism-keys-" + crypto.randomUUID();
  keyHead.setAttribute("aria-controls", keyBody.id);
  keyBox.appendChild(keyBody);

  const keyList = document.createElement("div");
  keyList.style.cssText = "display:flex;flex-direction:column;gap:4px";
  keyBody.appendChild(keyList);

  const keyNote = document.createElement("div");
  keyNote.style.cssText = "color:var(--v2-text-text-faint);font-size:11px";
  keyNote.textContent = "saved to keys.json - each session sticks to one key";
  keyBody.appendChild(keyNote);
  root.appendChild(keyBox);

  function paintKeysOpen() {
    const enabledCount = keys.filter((k) => k.enabled !== false).length;
    keyCaption.textContent = "Keys" + (keys.length ? ` · ${enabledCount}` : "");
    keyHead.setAttribute("aria-expanded", String(keysOpen()));
    keyBody.style.cssText = `display:${keysOpen() ? "grid" : "none"};gap:8px;padding:2px 4px`;
  }
  keyHead.onclick = () => { setKeysOpen(!keysOpen()); paintKeysOpen(); };
  paintKeysOpen();

  function keyActionCell(title, props, extraClass = "") {
    const cell = document.createElement("div");
    cell.className = "prism-key-cell" + (extraClass ? " " + extraClass : "");
    if (title) cell.title = title;
    // Preserve property descriptors (getters) so Solid reactive props stay live.
    const merged = Object.defineProperties({ size: "small", type: "button" }, Object.getOwnPropertyDescriptors(props));
    insert(cell, createComponent(ui.Button, merged));
    return cell;
  }
  let keySig = "";

  function renderKeys() {
    paintKeysOpen();
    const keyFileLabel = cacheForActive().keysFile
      ? cacheForActive().keysFile.split(/[\\/]/).pop()
      : (isPrimaryGw() ? "keys.json" : `keys.${currentGwId()}.json`);
    keyNote.textContent = `saved to ${keyFileLabel} - each session sticks to one key`;
    keyList.textContent = "";
    if (keys.length === 0) {
      const empty = document.createElement("div");
      empty.textContent = "no keys yet — OpenCode's own credential is used until you add one";
      empty.style.cssText = "color:var(--v2-text-text-faint);font-size:11px";
      keyList.appendChild(empty);
      return;
    }

    const enabledKeys = keys.filter((k) => k.enabled !== false);
    const disabledKeys = keys.filter((k) => k.enabled === false);

    const enabledStyle = "display:grid;grid-template-columns:minmax(0,1fr) auto auto auto auto auto;gap:6px;align-items:center";
    const disabledStyle = "display:grid;grid-template-columns:minmax(0,1fr) auto auto auto auto auto;gap:6px;align-items:center;opacity:0.55";

    function renderRow(current, isDisabled) {
      const i = current.index;
      const row = document.createElement("div");
      row.style.cssText = isDisabled ? disabledStyle : enabledStyle;

      const [editing, setEditing] = createSignal(false);
      const [revealed, setRevealed] = createSignal(false);
      const [fieldVal, setFieldVal] = createSignal(KEY_MASK);

      const finishEdit = () => {
        setEditing(false);
        setRevealed(false);
        setFieldVal(KEY_MASK);
      };
      const commitEdit = () => {
        const v = fieldVal().trim();
        if (!v) { finishEdit(); return; }
        saveKeys({ set: i, key: v });
      };

      const fieldWrap = document.createElement("div");
      fieldWrap.style.minWidth = "0";
      fieldWrap.title = current.hint;
      if (typeof ui.TextInput === "function") {
        insert(fieldWrap, createComponent(ui.TextInput, {
          label: `Key ${i}`,
          get type() { return revealed() && !editing() ? "text" : "password"; },
          get value() { return fieldVal(); },
          get placeholder() { return editing() ? "new key" : ""; },
          get disabled() { return !editing() || isDisabled; },
          onInput: (v) => { if (editing()) setFieldVal(v); },
          onSubmit: () => { if (editing()) commitEdit(); },
        }));
        fieldWrap.addEventListener("keydown", (e) => {
          if (editing() && e.key === "Escape") { e.preventDefault(); finishEdit(); }
        });
      } else {
        const input = document.createElement("input");
        input.autocomplete = "off";
        input.spellcheck = false;
        input.className = "prism-key-field";
        createEffect(() => {
          input.type = revealed() && !editing() ? "text" : "password";
          input.disabled = !editing() || isDisabled;
          input.placeholder = editing() ? "new key" : "";
          if (input.value !== fieldVal()) input.value = fieldVal();
        });
        input.oninput = () => { if (editing()) setFieldVal(input.value); };
        input.onkeydown = (e) => {
          if (!editing()) return;
          if (e.key === "Enter") { e.preventDefault(); commitEdit(); }
          if (e.key === "Escape") { e.preventDefault(); finishEdit(); }
        };
        fieldWrap.appendChild(input);
      }

      const revealCell = isDisabled ? document.createElement("span") : keyActionCell(`Show key ${i}`, {
        variant: "ghost",
        get disabled() { return editing(); },
        get children() { return revealed() ? "Hide" : "Show"; },
        onClick: async () => {
          if (editing()) return;
          if (revealed()) {
            setRevealed(false);
            setFieldVal(KEY_MASK);
            return;
          }
          try {
            const r = await fetch(`${keysUrlForActive()}/reveal?slot=${i}`, { cache: "no-store", headers: { "x-prism-admin": "1" } });
            const j = await r.json();
            if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
            setFieldVal(j.key);
            setRevealed(true);
          } catch (e) {
            keyNote.textContent = "reveal failed: " + ((e && e.message) || "unreachable");
          }
        },
      });

      const editCell = isDisabled ? document.createElement("span") : keyActionCell(`Edit key ${i}`, {
        variant: "neutral",
        get children() { return editing() ? "Save" : "Edit"; },
        onClick: () => {
          if (!editing()) {
            setEditing(true);
            setRevealed(false);
            setFieldVal("");
            queueMicrotask(() => fieldWrap.querySelector("input")?.focus());
            return;
          }
          commitEdit();
        },
      });

      const sid = sessionId();
      const isPinned = !!sid && Number(pins[sid]) === i;
      const pinCell = isDisabled ? document.createElement("span") : keyActionCell(
        sid ? `Use key ${i} for this session` : "Open a session first",
        {
          variant: "neutral",
          disabled: !sid,
          children: isPinned ? "Pinned" : "Pin",
          onClick: () => {
            const id = sessionId();
            if (id) saveKeys({ pin: { session: id, key: i } });
          },
        },
        "prism-key-pin",
      );
      if (isPinned) pinCell.setAttribute("data-pinned", "true");

      const toggleCell = keyActionCell(isDisabled ? `Enable key ${i}` : `Disable key ${i}`, {
        variant: "neutral",
        children: isDisabled ? "Enable" : "Disable",
        onClick: () => saveKeys(isDisabled ? { enable: i } : { disable: i }),
      });

      const delCell = keyActionCell(`Remove key ${i}`, {
        variant: "danger",
        children: "×",
        onClick: () => saveKeys({ remove: i }),
      });

      row.appendChild(fieldWrap);
      row.appendChild(revealCell);
      row.appendChild(editCell);
      row.appendChild(pinCell);
      row.appendChild(toggleCell);
      row.appendChild(delCell);
      return row;
    }

    if (enabledKeys.length === 0) {
      const none = document.createElement("div");
      none.textContent = "no enabled keys — add or enable one to use this provider";
      none.style.cssText = "color:var(--v2-text-text-faint);font-size:11px";
      keyList.appendChild(none);
    } else {
      enabledKeys.forEach((k) => keyList.appendChild(renderRow(k, false)));
    }

    if (disabledKeys.length > 0) {
      const disabledBox = document.createElement("div");
      disabledBox.style.cssText = "display:flex;flex-direction:column;gap:4px;margin-top:4px";
      const disabledHead = document.createElement("button");
      disabledHead.type = "button";
      disabledHead.style.cssText = "display:flex;align-items:center;gap:4px;font-size:11px;color:var(--v2-text-text-muted);background:transparent;border:0;padding:0;cursor:pointer";
      const disabledChevron = document.createElement("span");
      disabledChevron.textContent = disabledOpen() ? "▼" : "›";
      const disabledLabel = document.createElement("span");
      disabledLabel.textContent = `Disabled (${disabledKeys.length})`;
      disabledHead.appendChild(disabledChevron);
      disabledHead.appendChild(disabledLabel);
      disabledHead.onclick = () => {
        setDisabledOpen(!disabledOpen());
        renderKeys();
      };
      disabledBox.appendChild(disabledHead);

      if (disabledOpen()) {
        const disabledList = document.createElement("div");
        disabledList.style.cssText = "display:flex;flex-direction:column;gap:4px";
        disabledKeys.forEach((k) => disabledList.appendChild(renderRow(k, true)));
        disabledBox.appendChild(disabledList);
      }
      keyList.appendChild(disabledBox);
    }
  }

  // Add row at the bottom: one field, one button.
  const addRow = document.createElement("div");
  addRow.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:center;margin-top:4px";
  const [addValue, setAddValue] = createSignal("");
  const doAdd = () => {
    const v = addValue().trim();
    if (!v) return;
    setAddValue("");
    saveKeys({ add: v });
  };
  const addWrap = document.createElement("div");
  addWrap.style.minWidth = "0";
  if (typeof ui.TextInput === "function") {
    insert(addWrap, createComponent(ui.TextInput, {
      type: "password",
      label: "Add API key",
      placeholder: "paste a key to add…",
      get value() { return addValue(); },
      onInput: setAddValue,
      onSubmit: doAdd,
    }));
  } else {
    const addInput = document.createElement("input");
    addInput.type = "password";
    addInput.autocomplete = "off";
    addInput.spellcheck = false;
    addInput.placeholder = "paste a key to add…";
    addInput.setAttribute("aria-label", "Add API key");
    addInput.className = "prism-key-field";
    createEffect(() => { if (addInput.value !== addValue()) addInput.value = addValue(); });
    addInput.oninput = () => setAddValue(addInput.value);
    addInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); doAdd(); } };
    addWrap.appendChild(addInput);
  }
  const addBtnCell = keyActionCell("Add a key", {
    variant: "neutral",
    children: "Add",
    onClick: doAdd,
  });
  addRow.appendChild(addWrap);
  addRow.appendChild(addBtnCell);
  keyBody.appendChild(addRow);

  // Saves never touch the add field or the rows' edit state: they only update the
  // key list, pins, and the note.
  async function saveKeys(payload) {
    try {
      const reqPayload = currentGwId() && !isPrimaryGw() ? { ...payload, gateway: currentGwId() } : payload;
      const j = await panel.keysUpdate(reqPayload);
      const cache = cacheForActive();
      keys = j.keys || [];
      pins = j.pins || {};
      cache.keys = keys;
      cache.pins = pins;
      keySig = JSON.stringify([keys, pins, sessionId()]);
      renderKeys();
      const fileLabel = j.file ? j.file.split(/[\\/]/).pop() : "keys.json";
      keyNote.textContent = `saved to ${fileLabel} - each session sticks to one key`;
    } catch (e) {
      keyNote.textContent = "key update failed: " + ((e && e.message) || "unreachable");
    }
  }

  renderKeys();

  let data = cacheForActive().data;
  let error = null;
  // Live slot usage per model: used requests in the current window vs the cap.
  let slots = cacheForActive().slots;
  // model -> { count, from[] } for overflow traffic in flight (from /status).
  let overflowActive = cacheForActive().overflowActive;

  // A model name rendered as a button: click it to switch the routed session
  // to that model, the same way the model picker does. Keeps the surrounding
  // cell's own text styling (color, ellipsis) by inheriting font and color.
  function modelSwitchButton(labelText, modelId, titleText) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "prism-model-switch";
    btn.textContent = labelText;
    btn.title = `${titleText}\nClick to use this model in the current session.`;
    btn.onclick = (e) => { e.stopPropagation(); setSessionModel(modelId); };
    return btn;
  }

  function slotCell(el, name) {
    const s = slots[name];
    // `*` while this model is serving requests that overflowed from another one.
    const spill = overflowActive[name];
    let labelTitle = name; // the API id on hover
    if (spill) {
      labelTitle = `${spill.count} of the used slots in the last minute came from ${spill.from.join(", ")} overflowing here` +
        (spill.inFlight ? ` (${spill.inFlight} still running)` : "");
    }
    const label = modelSwitchButton(displayModel(name) + (spill ? ` *${spill.count}` : ""), name, labelTitle);
    el.textContent = "";
    if (s && s.max) {
      const used = Math.min(s.used || 0, s.max);
      const width = Math.max(2, String(s.max).length);
      const pad = (n) => String(n).padStart(width, "0");
      const tag = document.createElement("span");
      tag.textContent = `[${pad(used)}/${pad(s.max)}] `;
      tag.style.cssText = used >= s.max
        ? "color:var(--v2-text-text-base);font-weight:var(--font-weight-bold,670);font-variant-numeric:tabular-nums"
        : "color:var(--v2-text-text-faint);font-variant-numeric:tabular-nums";
      tag.title = `${used} of ${s.max} requests in the window` +
        (s.tokenMax ? ` · ${fmt(s.tokensUsed || 0)} of ${fmt(s.tokenMax)} tokens (${(((s.tokensUsed || 0) / s.tokenMax) * 100).toFixed(1)}%)` : "");
      el.appendChild(tag);
    }
    el.appendChild(label);
    return el;
  }

  function th(text, align, title) {
    const el = document.createElement("th");
    el.textContent = text;
    el.setAttribute("scope", "col");
    // The compact layout sets table parts to display:block, which can drop
    // native table semantics in some accessibility trees. Keep them explicit.
    el.setAttribute("role", "columnheader");
    el.style.cssText = [
      "text-align:" + align,
      "padding:6px 8px",
      "border-bottom:" + BORDER,
      "font-weight:var(--font-weight-medium,530)",
      "font-size:11px",
      "color:var(--v2-text-text-muted)",
      "white-space:nowrap",
      title ? "cursor:help" : "",
    ].join(";");
    if (title) el.title = title;
    return el;
  }

  function td(text, align, opts = {}) {
    const el = document.createElement("td");
    el.textContent = text;
    el.setAttribute("role", "cell");
    el.style.cssText = [
      "text-align:" + align,
      "padding:6px 8px",
      "border-bottom:" + (opts.last ? "none" : BORDER),
      "white-space:nowrap",
      opts.strong ? "font-weight:var(--font-weight-bold,670)" : "",
      opts.muted ? "color:var(--v2-text-text-muted)" : "",
      opts.model ? "max-width:190px;overflow:hidden;text-overflow:ellipsis" : "",
    ].join(";");
    if (opts.model) el.title = text;
    if (opts.title) el.title = opts.title;
    return el;
  }

  // Same as td() but wraps the value in an Odometer for animated digit roll.
  function tdOdo(value, align, opts = {}) {
    const el = td("", align, opts);
    const odo = new Odometer();
    odo.setValue(value);
    // The odometer itself is aria-hidden; the cell exposes the real value.
    el.setAttribute("aria-label", String(value ?? ""));
    el.appendChild(odo.el);
    el._odometer = odo;
    return el;
  }

  function paint() {
    for (const [k, b] of Object.entries(buttons)) {
      b.setAttribute("aria-pressed", String(k === win));
    }

    table.textContent = "";
    if (error || !data) { usedIds = null; showUnused(); }
    if (error) {
      for (const v of Object.values(cardValues)) v.setValue("—");
      footer.textContent = "";
      // A <div> cannot be a child of <table>; browsers foster-parent it and
      // the message never appears where the table was. Use a real cell.
      const tbody = document.createElement("tbody");
      tbody.setAttribute("role", "rowgroup");
      const row = document.createElement("tr");
      row.setAttribute("role", "row");
      const cell = document.createElement("td");
      cell.setAttribute("role", "cell");
      cell.colSpan = COLUMNS.length;
      cell.textContent = "Prism proxy unreachable — check that it is running, then refresh.";
      cell.title = error;
      cell.style.cssText = "color:var(--v2-text-text-muted);padding:8px 0";
      row.appendChild(cell);
      tbody.appendChild(row);
      table.appendChild(tbody);
      return;
    }
    if (!data) {
      for (const [k, v] of Object.entries(cardValues)) v.setValue(k === "requests" ? "…" : "—");
      footer.textContent = "";
      return;
    }

    renderKeyFilter();
    // "all keys" is the combined window; a key shows only what ran on that key.
    const selectedKey = keyView();
    const perKey = selectedKey !== "all" && data.perKey && data.perKey[win] && data.perKey[win][selectedKey];
    const w = selectedKey === "all"
      ? data.windows && data.windows[win]
      : (perKey ? perKey.total : { requests: 0, input: 0, output: 0, reasoning: 0, cached: 0, cost: 0 });
    if (!w) { usedIds = null; showUnused(); footer.textContent = "no data yet for " + win; return; }

    cardValues.requests.setValue(String(w.requests));
    const inputs = inputBreakdown(w);
    cardValues.input.setValue(fmt(inputs.uncached));
    cardValues.cached.setValue(fmt(inputs.cached));
    cardValues.input.el.parentElement.title = cardValues.cached.el.parentElement.title = inputs.title;
    cardValues.output.setValue(fmt(w.output));
    cardValues.cost.setValue(money(w.cost));

    const thead = document.createElement("thead");
    thead.setAttribute("role", "rowgroup");
    const hr = document.createElement("tr");
    hr.setAttribute("role", "row");
    for (const c of COLUMNS) hr.appendChild(th(c.label, c.align, c.title));
    thead.appendChild(hr);
    table.appendChild(thead);

    const body = document.createElement("tbody");
    body.setAttribute("role", "rowgroup");
    const rowsSrc = selectedKey === "all" ? ((data.models && data.models[win]) || {}) : (perKey ? perKey.models : {});
    const rows = Object.entries(rowsSrc || {}).filter(([, m]) => m.requests > 0)
      .sort((a, b) => (b[1].cost || 0) - (a[1].cost || 0) || (b[1].output || 0) - (a[1].output || 0));
    usedIds = new Set(rows.map(([id]) => id));
    showUnused();
    for (const [name, m] of rows) {
      const tr = document.createElement("tr");
      tr.setAttribute("role", "row");
      // Model cell tooltip: the API id plus the rates used for the cost column.
      const p = (data.pricing || {})[name];
      const priceTitle = p
        ? [name, `input $${p.in}/Mtok · output $${p.out}/Mtok · cached $${p.cached}/Mtok`,
           m.ttftMs || m.tpsN ? "" : null].filter(Boolean).join("\n")
        : name;
      tr.appendChild(slotCell(td(displayModel(name), "left", { model: true, title: priceTitle }), name));
      tr.appendChild(tdOdo(String(m.requests), "right"));
      const modelInput = inputBreakdown(m);
      tr.appendChild(tdOdo(fmt(modelInput.uncached), "right", { title: modelInput.title }));
      tr.appendChild(tdOdo(fmt(modelInput.cached), "right", { title: modelInput.title }));
      tr.appendChild(tdOdo(fmt(m.output), "right"));
      tr.appendChild(tdOdo(fmt(m.reasoning), "right"));
      tr.appendChild(td(m.avgTps ? String(m.avgTps) : "—", "right", { muted: !m.avgTps, title: tpsTitle(m) }));
      tr.appendChild(td(secs(m.ttftMs), "right", { muted: !m.ttftMs, title: ttftTitle(m) }));
      tr.appendChild(td(secs(m.avgMs), "right", { muted: !m.avgMs }));
      tr.appendChild(tdOdo(money(m.cost), "right"));
      body.appendChild(tr);
    }
    table.appendChild(body);

    // totals
    const tfoot = document.createElement("tfoot");
    tfoot.setAttribute("role", "rowgroup");
    const tr = document.createElement("tr");
    tr.setAttribute("role", "row");
    tr.style.background = "var(--v2-background-bg-layer-01)";
    const sumReq = rows.reduce((n, [, m]) => n + (m.requests || 0), 0);
    tr.appendChild(td("Total", "left", { strong: true, last: true }));
    tr.appendChild(tdOdo(String(sumReq), "right", { strong: true, last: true }));
    tr.appendChild(tdOdo(fmt(inputs.uncached), "right", { strong: true, last: true, title: inputs.title }));
    tr.appendChild(tdOdo(fmt(inputs.cached), "right", { strong: true, last: true, title: inputs.title }));
    tr.appendChild(tdOdo(fmt(w.output), "right", { strong: true, last: true }));
    tr.appendChild(tdOdo(fmt(w.reasoning), "right", { strong: true, last: true }));
    tr.appendChild(td(w.avgTps ? String(w.avgTps) : "—", "right", { strong: true, last: true, title: tpsTitle(w) }));
    tr.appendChild(td(secs(w.ttftMs), "right", { strong: true, last: true, title: ttftTitle(w) }));
    tr.appendChild(td(secs(w.avgMs), "right", { strong: true, last: true }));
    tr.appendChild(tdOdo(money(w.cost), "right", { strong: true, last: true }));
    tfoot.appendChild(tr);
    if (rows.length > 1) table.appendChild(tfoot);

    footer.textContent =
      `auto ${Math.round(refreshMs / 1000)}s · updated ${new Date(data.updated || Date.now()).toLocaleTimeString()}` +
      (w.seeded ? ` · ${w.seeded} imported` : "") +
      (inputs.unknown ? ` · ${inputs.unknown.toLocaleString()} input tokens with unknown cache status` : "");
  }

  let inFlight = false;
  let refreshSeq = 0;
  async function refresh(initial = false, force = false) {
    // On the initial call from buildPanel(), Solid hasn't attached `root` to
    // the document yet (`root.isConnected` is false until render() returns).
    // Skipping that call used to force the panel to sit empty/stale for a full
    // `refreshMs` (5s) interval every time a session mounted. Only skip later
    // interval ticks while the panel is hidden/detached, and never kill the
    // timer (mobile.cached keeps the instance alive across tab switches).
    if (!initial && !force && !root.isConnected) return;
    if (inFlight && !force) return;
    if (isPrimaryGw() && Date.now() >= catalogDue) void syncCatalog();
    const seq = ++refreshSeq;
    inFlight = true;
    setRefreshing(true);
    const gwId = currentGwId();
    const gwArg = gwId && !isPrimaryGw() ? { gateway: gwId } : {};
    const cache = cacheForActive();
    try {
      // Reuse the live primary `proxyStatus()` signal on background polls;
      // always fetch fresh status on forced switches or for secondary gateways.
      const liveStatus = !force && isPrimaryGw() ? activeStatus() : null;
      const calls = [
        panel.usage(gwArg),
        panel.keysList(gwArg),
        liveStatus ? Promise.resolve(liveStatus) : panel.status(gwArg),
        panel.limits({}),
      ];
      if (initial || force || knownGateways().length <= 1) calls.push(panel.gateways());
      const [usageResult, keysResult, statusResult, limitsResult, gwResult] = await Promise.allSettled(calls);
      if (gwResult && gwResult.status === "fulfilled" && Array.isArray(gwResult.value?.gateways) && gwResult.value.gateways.length) {
        setKnownGateways(gwResult.value.gateways);
      }
      // Discard stale responses if the user switched gateway tabs or a newer
      // forced refresh overtook this request while in flight.
      if (seq !== refreshSeq || currentGwId() !== gwId) return;
      if (usageResult.status !== "fulfilled") throw usageResult.reason || new Error("usage unavailable");
      data = usageResult.value;
      cache.data = data;
      error = null;
      if (limitsResult?.status === "fulfilled") setPlanLimits(limitsResult.value);
      if (keysResult.status === "fulfilled") {
        const kj = keysResult.value;
        if (kj.file) cache.keysFile = kj.file;
        if (Array.isArray(kj.sessions)) {
          sessions = kj.sessions;
          cache.sessions = sessions;
          renderSessions();
        }
        if (Array.isArray(kj.keys)) {
          keys = kj.keys;
          pins = kj.pins || {};
          cache.keys = keys;
          cache.pins = pins;
          // Re-render only when something the rows show has changed, so an open
          // Edit is not rebuilt by the 5-second poll.
          const sig = JSON.stringify([keys, pins, sessionId(), gwId, cache.keysFile]);
          if (sig !== keySig) {
            keySig = sig;
            renderKeys();
          }
        }
      }

      // Slot usage for the model column: live limiter state, plus the configured
      // caps so a model with no traffic yet still shows "0/6".
      slots = {};
      overflowActive = {};
      if (statusResult.status === "fulfilled") {
        const s = statusResult.value;
        setActiveStatus(s);
        if (Array.isArray(s.gateways) && s.gateways.length) setKnownGateways(s.gateways);
        overflowActive = (s.overflow && s.overflow.active) || {};
        for (const [name, v] of Object.entries(s.models || {})) {
          slots[name] = { used: v.used || 0, max: v.max || 0, tokensUsed: v.tokensUsed || 0, tokenMax: v.tokenMax || 0 };
        }
        // Models with no traffic yet have no live limiter: take both caps from the
        // configured limits so every row shows its request and token ceiling.
        const tokenCap = (name) => {
          const t = /^(\d+)\//.exec(String((s.tokenLimits || {})[name] || ""));
          return t ? Number(t[1]) : 0;
        };
        for (const [name, spec] of Object.entries(s.limits || {})) {
          const m = /^(\d+)\//.exec(String(spec));
          if (m && !slots[name]) slots[name] = { used: 0, max: Number(m[1]), tokensUsed: 0, tokenMax: tokenCap(name) };
        }
        for (const [name, v] of Object.entries(slots)) {
          if (!v.tokenMax) v.tokenMax = tokenCap(name);
        }
        cache.slots = slots;
        cache.overflowActive = overflowActive;
      }
    } catch (e) {
      if (seq !== refreshSeq || currentGwId() !== gwId) return;
      error = (e && e.message) || "unreachable";
      slots = {};
    } finally {
      if (seq === refreshSeq) {
        inFlight = false;
        setRefreshing(false);
      }
    }
    paint();
  }

  const timer = setInterval(refresh, refreshMs);
  onCleanup(() => {
    clearInterval(timer);
    clearTimeout(copyTimer);
    catalogAbort.abort();
    if (_prismAnimObserver) { _prismAnimObserver.disconnect(); _prismAnimObserver = null; }
    if (_prismAnimRaf) { cancelAnimationFrame(_prismAnimRaf); _prismAnimRaf = 0; }
  });
  paint();
  refresh(true);
  return root;
}

module.exports = {
  default: Plugin.define({
    i18n: { en: { title: "Proxy", heading: "Usage" } },
    icons: { pause: PAUSE_ICON_SVG, play: PLAY_ICON_SVG, plus: PLUS_ICON_SVG, sliders: SLIDERS_ICON_SVG },
    setup(ctx) {
      // Only used now to build the key-reveal URL: that one route deliberately
      // stays raw HTTP, loopback-restricted, and off the RPC surface, so it only
      // ever works when the panel and the proxy share a machine. Everything else
      // goes through RPC via panel below, which resolves through the session's
      // own server instead of a hardcoded host, so it works the same whether the
      // proxy is local or on another machine.
      const endpoint = (ctx.options && ctx.options.usageEndpoint) || "http://127.0.0.1:17334/usage";
      const refreshMs = Math.max(1000, Number(ctx.options && ctx.options.refreshMs) || 5000);
      const baseOrigin = endpoint.replace(/\/usage\/?$/, "");
      const configuredGateways = Array.isArray(ctx.options?.gateways)
        ? ctx.options.gateways.filter((g) => g && typeof g.id === "string" && g.id.trim())
        : [];
      if (configuredGateways.length) {
        setKnownGateways(configuredGateways.map((g, i) => ({
          id: g.id.trim(),
          label: (typeof g.label === "string" && g.label.trim()) ? g.label.trim() : g.id.trim(),
          primary: i === 0,
          upstream: g.upstream || "",
          routePrefix: i === 0 ? "/v1" : `/gw/${g.id.trim()}/v1`,
        })));
      }
      const key = `${ctx.id}:usage`;
      const owner = crypto.randomUUID();
      const control = (action,session) => ctx.client.rpc(schedulingRpc).control({action,session,owner});
      const gwUrl = (route, gwId) => {
        if (!gwId) return `${baseOrigin}${route}`;
        const list = knownGateways();
        if (list.length && list[0].id === gwId) return `${baseOrigin}${route}`;
        return `${baseOrigin}/gw/${encodeURIComponent(gwId)}${route}`;
      };
      const panel = {
        gateways: () => ctx.client.rpc(panelRpc).gateways({}).catch(() => httpJson(`${baseOrigin}/gateways`)),
        gatewaySave: (payload) => {
          const body = payload || {};
          return ctx.client.rpc(panelRpc).gatewaySave(body)
            .catch(() => httpJson(`${baseOrigin}/gateways`, { method: "POST", headers: { "content-type": "application/json", "x-prism-admin": "1" }, body: JSON.stringify(body) }));
        },
        gatewayDelete: (payload) => {
          const body = payload || {};
          return ctx.client.rpc(panelRpc).gatewayDelete(body)
            .catch(() => httpJson(`${baseOrigin}/gateways/${encodeURIComponent(body.id || "")}`, { method: "DELETE", headers: { "x-prism-admin": "1" } }));
        },
        gatewayModels: (payload) => {
          const body = payload || {};
          return ctx.client.rpc(panelRpc).gatewayModels(body)
            .catch(() => httpJson(`${baseOrigin}/gateways/discover`, { method: "POST", headers: { "content-type": "application/json", "x-prism-admin": "1" }, body: JSON.stringify(body) }));
        },
        usage: (input) => {
          const arg = input && input.gateway ? { gateway: input.gateway } : {};
          return ctx.client.rpc(panelRpc).usage(arg).catch(() => httpJson(gwUrl("/usage", arg.gateway)));
        },
        status: (input) => {
          const arg = input && input.gateway ? { gateway: input.gateway } : {};
          return ctx.client.rpc(panelRpc).status(arg).catch(() => httpJson(gwUrl("/status", arg.gateway)));
        },
        limits: () => ctx.client.rpc(panelRpc).limits({}).catch(() => httpJson(gwUrl("/limits"))),
        keysList: (input) => {
          const arg = input && input.gateway ? { gateway: input.gateway } : {};
          return ctx.client.rpc(panelRpc).keysList(arg).catch(() => httpJson(gwUrl("/keys", arg.gateway)));
        },
        keysUpdate: (payload) => {
          const body = payload || {};
          return ctx.client.rpc(panelRpc).keysUpdate(body)
            .catch(() => httpJson(gwUrl("/keys", body.gateway), { method: "POST", headers: { "x-prism-admin": "1" }, body: JSON.stringify(body) }));
        },
        ping: (input) => {
          const body = input || {};
          return ctx.client.rpc(panelRpc).ping(body)
            .catch(() => httpJson(gwUrl("/ping", body.gateway), { method: "POST", headers: { "x-prism-admin": "1" }, body: JSON.stringify(body) }));
        },
        pacing: (input) => {
          const arg = input || {};
          const url = gwUrl("/pacing", arg.gateway);
          if (arg.method === "POST") {
            return httpJson(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(arg.body || {}),
            });
          }
          return httpJson(url);
        },
      };
      let lastFocus, renewed = 0;
      function publishFocus() {
        const id = document.hasFocus() && !document.hidden ? ctx.sessions?.current()?.id : null;
        if (!id && lastFocus) void control('unfocus',lastFocus).catch(()=>{});
        if (id && (id !== lastFocus || Date.now()-renewed >= 5000)) {
          renewed = Date.now(); void control('focus',id).catch(()=>{});
        }
        lastFocus = id;
      }
      window.addEventListener('blur',publishFocus);
      window.addEventListener('focus',publishFocus);

      // Hydrate configured/UI-managed providers immediately on setup so the
      // provider bar survives file-watcher reloads without needing to click
      // Configure or Add first.
      void panel.gateways().then((res) => {
        if (Array.isArray(res?.gateways) && res.gateways.length) setKnownGateways(res.gateways);
      }).catch(() => {});

      // Proxy retry state for the pill: poll status over RPC once a second,
      // skipping a tick if the previous call hasn't finished yet so slow
      // networks never pile up overlapping requests in the client queue.
      let statusInFlight = false;
      const statusTimer = setInterval(async () => {
        publishFocus();
        if (statusInFlight) return;
        statusInFlight = true;
        try {
          const st = await panel.status({});
          setProxyStatus(st);
          if (Array.isArray(st?.gateways) && st.gateways.length) setKnownGateways(st.gateways);
        } catch {
          setProxyStatus(null);
        } finally {
          statusInFlight = false;
        }
      }, 1000);

      const providers = Registry.define("prism.working-providers");
      const registerWorkingProvider = (providerId, readStatus) => {
        ctx.add(providers, {
          id: providerId,
          show: (input) => {
            const retry = readStatus()?.sessions?.[input.session.id];
            if (!retry) return undefined;
            return {
              label: `Retrying · HTTP ${retry.status}`,
              icon: "status",
              tone: "warning",
              title: `${retry.model || "Request"} · HTTP ${retry.status} · retry ${retry.retries}`,
            };
          },
        });
      };
      registerWorkingProvider("prism", proxyStatus);
      for (let i = 0; i < configuredGateways.length; i++) {
        const gid = configuredGateways[i].id.trim();
        if (gid === "prism") continue;
        registerWorkingProvider(gid, i === 0 ? proxyStatus : statusSignalFor(gid)[0]);
      }

      const working = {
        show(input) {
          const session = input.session;
          const provider = session.server.data.session.get(session.id)?.model?.providerID;
          const registered = ctx.list(providers).find((entry) => entry.id === provider);
          if (registered) return registered.show(input);
          // Dynamically created UI gateways get the retry pill immediately too.
          const gw = knownGateways().find((g) => g.id === provider);
          if (!gw) return undefined;
          const st = gw.primary ? proxyStatus() : statusSignalFor(gw.id)[0]();
          const retry = st?.sessions?.[session.id];
          if (!retry) return undefined;
          return {
            label: `Retrying · HTTP ${retry.status}`,
            icon: "status",
            tone: "warning",
            title: `${retry.model || "Request"} · HTTP ${retry.status} · retry ${retry.retries}`,
          };
        },
      };
      ctx.provide(Contract.define("prism.working"), working);
      ctx.add(ComposerPill, { id: "working", order: 5, show: working.show });

      // Keep the sidebar tab title independent of whichever provider is first.
      const primaryTitle = () => ctx.t("title");
      const primaryTab = {
        id: "usage",
        get title() { return primaryTitle(); },
        closable: "compact",
        fallback: true,
      };
      // Stable PanelTab objects per secondary gateway id so Solid/host never
      // remounts tab triggers unnecessarily.
      const secondaryTabs = new Map();
      const tabForGateway = (gwId, fallbackLabel) => {
        const tabId = `usage:${gwId}`;
        let t = secondaryTabs.get(tabId);
        if (!t) {
          t = {
            id: tabId,
            get title() {
              const found = knownGateways().find((g) => g.id === gwId);
              return (found && found.label) || fallbackLabel || gwId;
            },
            closable: "compact",
          };
          secondaryTabs.set(tabId, t);
        }
        return t;
      };

      const openTab = (tabKey) => {
        const session = ctx.sessions.current();
        if (session) ctx.layout.open(tabKey, session);
      };
      const open = () => openTab(key);

      ctx.add(Panel, {
        id: "usage",
        region: "side",
        width: "narrow",
        mobile: {
          get title() { return primaryTitle(); },
          order: 40,
          kind: "menu",
          icon: "status",
          cached: true,
        },
        list: (input) => {
          const out = [];
          if (input.open.includes("usage")) out.push(primaryTab);
          for (const openId of input.open) {
            if (!openId.startsWith("usage:")) continue;
            const gwId = openId.slice("usage:".length);
            if (gwId) out.push(tabForGateway(gwId));
          }
          return out;
        },
        render: (props) => {
          const tabId = props && props.tab && props.tab.id ? props.tab.id : "usage";
          const gwId = tabId.startsWith("usage:") ? tabId.slice("usage:".length) : (knownGateways()[0]?.id || null);
          const isPrimary = !tabId.startsWith("usage:");
          const label = isPrimary
            ? ctx.t("heading")
            : ((knownGateways().find((g) => g.id === gwId)?.label) || gwId);
          return buildPanel(ctx.ui, endpoint, refreshMs, label, () => {
            const s = ctx.sessions && ctx.sessions.current ? ctx.sessions.current() : null;
            return s && s.id ? s.id : null;
          }, (id) => {
            // The title comes from the app's own session data, which knows every
            // session the server has, not just the one on screen.
            const s = ctx.sessions && ctx.sessions.current ? ctx.sessions.current() : null;
            const info = s && s.server && s.server.data && s.server.data.session && s.server.data.session.get(id);
            return info;
          }, () => ctx.client.rpc(catalogRpc).sync({}), control, panel, { gatewayId: gwId, isPrimary, icons: ctx.icons, dialogs: ctx.dialogs, toasts: ctx.toasts, screen: ctx.screen });
        },
      });

      ctx.add(MenuItem, () => ({
        menu: "session.panel",
        id: "usage",
        title: primaryTitle(),
        icon: "status",
        description: "providers · usage · limits",
        run: open,
      }));

      ctx.add(Command, () => ({
        id: "usage",
        title: primaryTitle(),
        section: "navigation",
        run: open,
      }));

      // Auto-register a dedicated side-panel MenuItem + Command for every
      // additional configured gateway so each provider gets its own tab.
      for (const gw of configuredGateways.slice(1)) {
        const gid = gw.id.trim();
        const glabel = (typeof gw.label === "string" && gw.label.trim()) ? gw.label.trim() : gid;
        const tabId = `usage:${gid}`;
        const tabKey = `${ctx.id}:${tabId}`;
        tabForGateway(gid, glabel);
        ctx.add(MenuItem, () => ({
          menu: "session.panel",
          id: tabId,
          title: glabel,
          icon: "status",
          description: "tokens · cost · limits",
          run: () => openTab(tabKey),
        }));
        ctx.add(Command, () => ({
          id: tabId,
          title: glabel,
          section: "navigation",
          run: () => openTab(tabKey),
        }));
      }

      return () => {
        clearInterval(statusTimer);
        window.removeEventListener('blur',publishFocus); window.removeEventListener('focus',publishFocus);
        if(lastFocus) void control('unfocus',lastFocus).catch(()=>{});
      };
    },
  }),
};
