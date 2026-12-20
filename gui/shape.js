// Turns the proxy's payloads into what the tab draws. Pure: no UI, no clock of
// its own, and every missing field is treated as zero so a half-loaded report
// renders a quiet page instead of throwing.
const { fmtTokens, fmtCost, displayName, familyOf } = require("./format");

const ZERO = Object.freeze({
  requests: 0, input: 0, output: 0, reasoning: 0, cached: 0, seeded: 0, cost: 0,
  avgTps: 0, meanTps: 0, lastTps: 0, medTps: 0, tpsN: 0, ttftMs: 0, ttftN: 0, avgMs: 0,
  cachedReal: 0, inputReal: 0, cachedPct: 0,
});

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// One usage stat block (a window total or a model's row) with every field numeric.
function statOf(value) {
  const out = {};
  for (const key of Object.keys(ZERO)) out[key] = num(value && value[key]);
  return out;
}

const PLAN_WINDOWS = [
  ["minute", "This minute"],
  ["fiveHour", "5 hours"],
  ["week", "This week"],
];
const PLAN_FIELD_LABELS = { requests: "requests", input: "input tokens", cacheWrite: "cache writes", cacheRead: "cache reads", output: "output tokens", cost: "cost" };
const STRIP_LABELS = { "24u": "Midnight", "24h": "24h ago", "7d": "7d ago", "30d": "30d ago" };

function planAmount(field, value) {
  if (field === "cost") return fmtCost(value);
  if (field === "requests") return String(Math.round(value));
  return fmtTokens(value);
}

function planRows(limits) {
  const windows = limits && limits.windows;
  if (!windows || typeof windows !== "object") return [];
  const rows = [];
  for (const [id, label] of PLAN_WINDOWS) {
    const w = windows[id];
    const percent = w && w.percent;
    if (!percent) continue;
    let field = null;
    let pct = 0;
    for (const [name, value] of Object.entries(percent)) {
      if (num(value) > pct) { pct = num(value); field = name; }
    }
    if (!field) {
      // Nothing used yet: still list the window, led by its main quota (cost
      // for 5h/week, requests for the minute) or the first capped field.
      const caps = (w && w.caps) || {};
      const preferred = id === "minute" ? "requests" : "cost";
      field = num(caps[preferred]) > 0 ? preferred : Object.keys(caps).find((name) => num(caps[name]) > 0) || null;
    }
    if (!field) continue;
    const used = num(w.used && w.used[field]);
    const cap = num(w.caps && w.caps[field]);
    rows.push({
      id,
      label,
      pct,
      field,
      fieldLabel: PLAN_FIELD_LABELS[field] || field,
      valueText: planAmount(field, used),
      capText: planAmount(field, cap),
      resetSec: Math.max(0, num(w.resetInSec)),
    });
  }
  return rows;
}

// Rate-limit rows. The proxy reports the configured caps as strings in
// `status.globalLimits` ("80/60s"; "off" when uncapped) and per-key live
// snapshots under `status.global` (often empty until a request passes through).
// Use the config so RPM/TPM/day rows stay visible even with no snapshot yet.
function rateRows(status) {
  const rows = [];
  const add = (id, label, used, cap, resetSec, tokens) => {
    if (!(cap > 0)) return;
    rows.push({ id, label, pct: +((used / cap) * 100).toFixed(2), valueText: tokens ? fmtTokens(used) : String(Math.round(used)), capText: tokens ? fmtTokens(cap) : String(Math.round(cap)), resetSec });
  };
  const cfg = status && status.globalLimits;
  const global = status && status.global && typeof status.global === "object" ? status.global : {};
  const snapshots = Object.values(global).filter((v) => v && typeof v === "object");
  if (cfg && typeof cfg === "object") {
    const sum = (field) => snapshots.reduce((n, s) => n + num(s[field]), 0);
    const specs = [
      ["rpm", "Requests / min", cfg.requests, "used", false],
      ["tpm", "Tokens / min", cfg.tokens, "tokensUsed", true],
      ["tpd", "Tokens / day", cfg.tokensPerDay, "dayTokensUsed", true],
    ];
    for (const [id, label, raw, field, tokens] of specs) {
      if (!raw || raw === "off") continue;
      const m = String(raw).match(/^(\d+)\/(\d+(?:\.\d+)?)(s|h)$/);
      if (!m) continue;
      const cap = Number(m[1]);
      const resetSec = Math.round(Number(m[2]) * (m[3] === "h" ? 3600 : 1));
      add(id, label, sum(field), cap, resetSec, tokens);
    }
    return rows;
  }
  // Older/synthetic status without globalLimits: derive rows from the first snapshot.
  const first = snapshots[0];
  if (!first) return [];
  add("rpm", "Requests / min", num(first.used), num(first.max), 60, false);
  add("tpm", "Tokens / min", num(first.tokensUsed), num(first.tokenMax), 60, true);
  add("tpd", "Tokens / day", num(first.dayTokensUsed), num(first.dayMax), 86400, true);
  return rows;
}

// Folds the proxy's bins into `cols` columns, summing one field and keeping each
// column's token-dominant model for its colour.
function groupBins(bins, cols, mode) {
  const n = bins.length;
  const count = Math.max(1, Math.min(cols, n));
  const list = [];
  let peak = 0;
  for (let b = 0; b < count; b++) {
    const s0 = Math.floor((b / count) * n);
    const s1 = Math.min(n, Math.max(s0 + 1, Math.floor(((b + 1) / count) * n)));
    let value = 0;
    let top = null;
    let topTokens = -1;
    const byModel = Object.create(null);
    for (let i = s0; i < s1; i++) {
      const bin = bins[i] || {};
      value += num(bin[mode]);
      if (bin.model) {
        byModel[bin.model] = (byModel[bin.model] || 0) + num(bin.tokens);
        if (byModel[bin.model] > topTokens) { topTokens = byModel[bin.model]; top = bin.model; }
      }
    }
    value = +value.toFixed(6);
    if (value > peak) peak = value;
    list.push({ value, family: top ? familyOf(top) : "other" });
  }
  let total = 0;
  for (const item of list) {
    total += item.value;
    item.h = peak > 0 ? Math.max(0, item.value / peak) : 0;
  }
  return { list, peak, total: +total.toFixed(6) };
}

function amount(mode, value) {
  if (mode === "cost") return fmtCost(value);
  if (mode === "requests") return `${Math.round(value)} request${Math.round(value) === 1 ? "" : "s"}`;
  return fmtTokens(value);
}

function binsOf(series, win, timeMode, cols) {
  const seriesWindow = win === "all" ? "30d" : win;
  const out = { available: false, window: seriesWindow, cols: Math.max(1, num(cols) || 1), list: [], leftText: STRIP_LABELS[seriesWindow] || "", midText: "", rightText: "" };
  if (!series || !Array.isArray(series.bins) || series.bins.length === 0) return out;
  const grouped = groupBins(series.bins, out.cols, timeMode === "cost" ? "cost" : timeMode === "requests" ? "requests" : "tokens");
  out.available = true;
  out.list = grouped.list;
  out.cols = grouped.list.length;
  out.midText = grouped.peak > 0 ? `peak ${amount(timeMode, grouped.peak)}` : "";
  out.rightText = grouped.total > 0 ? `total ${amount(timeMode, grouped.total)}` : "";
  return out;
}

function heroOf(totals, limits) {
  const hero = { pct: null, window: null, field: null, text: fmtTokens(totals.input + totals.output), requests: totals.requests, cachePct: totals.cachedPct };
  const windows = limits && limits.windows;
  if (!windows || typeof windows !== "object") return hero;
  for (const [name, w] of Object.entries(windows)) {
    for (const [field, value] of Object.entries((w && w.percent) || {})) {
      if (num(value) > num(hero.pct)) { hero.pct = num(value); hero.window = name; hero.field = field; }
    }
  }
  return hero;
}

function buildView({ usage, status, limits, series, win = "24h", timeMode = "tokens", cols = 36, now = Date.now() } = {}) {
  const u = usage && typeof usage === "object" ? usage : {};
  const totals = statOf((u.windows || {})[win]);
  const modelMap = (u.models || {})[win] || {};
  const rows = [];
  let sum = 0;
  for (const [id, value] of Object.entries(modelMap)) {
    const st = statOf(value);
    const tokens = st.input + st.output;
    if (tokens <= 0) continue;
    sum += tokens;
    rows.push({
      id,
      name: displayName(id),
      family: familyOf(id),
      tokens,
      requests: st.requests,
      input: st.input,
      output: st.output,
      reasoning: st.reasoning,
      cached: st.cached,
      uncached: Math.max(0, st.input - st.cached),
      cachedPct: st.cachedPct,
      cost: st.cost,
      avgTps: st.avgTps,
      tpsN: st.tpsN,
      ttftMs: st.ttftMs,
      ttftN: st.ttftN,
      avgMs: st.avgMs,
      share: 0,
    });
  }
  rows.sort((a, b) => b.tokens - a.tokens || (a.id < b.id ? -1 : 1));
  for (const r of rows) r.share = sum > 0 ? r.tokens / sum : 0;

  const rail = rows.filter((r) => r.share >= 0.0025).map((r) => ({ id: r.id, family: r.family, value: r.tokens, share: r.share }));

  // Tiles: each model with at least a 1.8% share, the rest folded into one tile.
  const tileItems = [];
  let rest = 0;
  for (const r of rows) {
    if (r.share >= 0.018) tileItems.push({ id: r.id, label: r.name, family: r.family, value: r.tokens, share: r.share });
    else rest += r.tokens;
  }
  if (rest > 0) tileItems.push({ id: "__other", label: "Other models", family: "other", value: rest, share: sum > 0 ? rest / sum : 0 });

  let plans = planRows(limits);
  const rates = rateRows(status);
  // The gateway reports the per-minute request cap as a plan window ("This
  // minute") and the proxy reports it as a rate limit ("Requests / min").
  // Show it once, as the rate-limit row, using the gateway's figures when it
  // has them.
  const minutePlan = plans.find((r) => r.id === "minute" && r.field === "requests");
  if (minutePlan) {
    const rpm = rates.find((r) => r.id === "rpm");
    if (rpm) {
      rpm.pct = minutePlan.pct;
      rpm.valueText = minutePlan.valueText;
      rpm.capText = minutePlan.capText;
      rpm.resetSec = minutePlan.resetSec;
      plans = plans.filter((r) => r !== minutePlan);
    }
  }
  const bins = binsOf(series, win, timeMode, cols);
  return {
    win,
    now: num(now),
    totals,
    hero: heroOf(totals, limits),
    rail,
    tileItems,
    rows,
    bins,
    seriesWindow: bins.window,
    planRows: plans,
    rateRows: rates,
    limitsAvailable: plans.length > 0,
  };
}

module.exports = { buildView };
