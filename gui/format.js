// Formatting for the Prism Desktop tab. Every function returns a short string
// and tolerates missing or malformed input, so a half-loaded report can never
// put "undefined", "NaN" or exponent notation on screen.

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function trim(text) {
  return String(text).replace(/\.0$/, "");
}

function cap(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// 842, 8.5k, 104k, 1.9M, 28M, 1.7B
function fmtTokens(value) {
  const n = num(value);
  if (n < 1000) return String(Math.max(0, Math.round(n)));
  if (n < 9950) return `${trim((n / 1000).toFixed(1))}k`;
  if (n < 999500) return `${Math.round(n / 1000)}k`;
  if (n < 9950000) return `${trim((n / 1e6).toFixed(1))}M`;
  if (n < 995000000) return `${Math.round(n / 1e6)}M`;
  return `${trim((n / 1e9).toFixed(1))}B`;
}

// 0%, <0.1%, 41%, 100%
function fmtPct(value) {
  const n = num(value);
  if (n <= 0) return "0%";
  if (n < 0.1) return "<0.1%";
  return `${Math.round(Math.min(100, n))}%`;
}

// 98.01%, 97.20%, 100%
function fmtPct2(value) {
  const n = Math.max(0, Math.min(100, num(value)));
  return `${Number.isInteger(n) ? String(n) : n.toFixed(2)}%`;
}

// $0, <$0.01, $1.86, $910.20, $1,234.50  (no Intl: the host runtime may lack it)
function fmtCost(value) {
  const n = num(value);
  if (n <= 0) return "$0";
  if (n < 0.01) return "<$0.01";
  const cents = String(Math.round(n * 100));
  const whole = cents.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${whole}.${cents.slice(-2)}`;
}

// 597 ms, 3.9 s, 1m 12s
function fmtMs(value) {
  const n = num(value);
  if (n < 1000) return `${Math.max(0, Math.round(n))} ms`;
  if (n < 60000) return `${trim((n / 1000).toFixed(1))} s`;
  const total = Math.round(n / 1000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

// 94 tok/s, or a dash when no request was fast enough to measure
function fmtTps(row) {
  if (!row || !(row.tpsN > 0) || !(row.avgTps > 0)) return "—";
  return `${Math.round(row.avgTps)} tok/s`;
}

// 30s, 12m, 1h 12m, 1d 1h  (the two most significant units that are not zero)
function fmtCountdown(value) {
  let s = Math.max(0, Math.round(num(value)));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const parts = [[d, "d"], [h, "h"], [m, "m"], [s, "s"]].filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`);
  return parts.length ? parts.slice(0, 2).join(" ") : "0s";
}

const WINDOW_LABELS = { "24u": "Today", "24h": "24h", "7d": "7d", "30d": "30d", all: "All" };

function windowLabel(win) {
  return WINDOW_LABELS[win] || String(win || "");
}

const KNOWN_NAMES = {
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
};

const PATTERNS = [
  [/^claude-(opus|sonnet|haiku)-(\d)-(\d)$/i, (m) => `Claude ${cap(m[1])} ${m[2]}.${m[3]}`],
  [/^gpt-oss-(\d+)b$/i, (m) => `GPT OSS ${m[1]}B`],
  [/^gpt-image-(\d)$/i, (m) => `GPT Image ${m[1]}`],
  [/^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/i, (m) => `GPT-${m[1]}${m[2] ? ` ${cap(m[2])}` : ""}`],
  [/^glm-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/i, (m) => `GLM ${m[1]}${m[2] ? ` ${cap(m[2])}` : ""}`],
  [/^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/i, (m) => `Gemini ${m[1]} ${cap(m[2])}`],
  [/^kimi-(k[\d.]+)(?:-([a-z]+))?$/i, (m) => `Kimi ${m[1].toUpperCase()}${m[2] ? ` ${cap(m[2])}` : ""}`],
  [/^deepseek-(v\d+(?:\.\d+)?)-([a-z]+)$/i, (m) => `DeepSeek ${m[1].toUpperCase()} ${cap(m[2])}`],
  [/^qwen(\d+(?:\.\d+)?)-(\d+)b$/i, (m) => `Qwen ${m[1]} ${m[2]}B`],
];

// A known model by name, otherwise by pattern on its last path segment
// ("z/glm-5.4" is "GLM 5.4"); anything else keeps its full id.
function displayName(id) {
  const raw = String(id || "");
  if (!raw) return "";
  const short = raw.slice(raw.lastIndexOf("/") + 1);
  if (KNOWN_NAMES[short]) return KNOWN_NAMES[short];
  for (const [re, render] of PATTERNS) {
    const m = short.match(re);
    if (m) return render(m);
  }
  return raw;
}

// Colour families: claude, gpt, glm, gemini, kimi, deepseek, qwen, router, other
function familyOf(id) {
  const s = String(id || "").toLowerCase();
  if (s.startsWith("prism/")) return "router";
  if (/(claude|opus|sonnet|haiku)/.test(s)) return "claude";
  if (/(gpt|openai)/.test(s)) return "gpt";
  if (s.includes("glm")) return "glm";
  if (s.includes("gemini")) return "gemini";
  if (/(kimi|moonshot)/.test(s)) return "kimi";
  if (s.includes("deepseek")) return "deepseek";
  if (s.includes("qwen")) return "qwen";
  return "other";
}

module.exports = { fmtTokens, fmtPct, fmtPct2, fmtCost, fmtMs, fmtTps, fmtCountdown, windowLabel, displayName, familyOf };
