import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGui } from "./gui-harness.mjs";

const { buildView } = await loadGui("shape.js");

const stat = (over = {}) => ({
  requests: 1, input: 0, output: 0, reasoning: 0, cached: 0, seeded: 0, cost: 0,
  avgTps: 0, meanTps: 0, lastTps: 0, medTps: 0, tpsN: 0, ttftMs: 0, ttftN: 0, avgMs: 0,
  cachedReal: 0, inputReal: 0, cachedPct: 0, ...over,
});

const glm = stat({ requests: 6, input: 6000, output: 600, reasoning: 300, cached: 4000, cost: 0.3, avgTps: 95.5, tpsN: 4, ttftMs: 1000, ttftN: 4, avgMs: 2500, cachedPct: 66.7 });
const gpt = stat({ requests: 3, input: 3800, output: 380, cached: 2000, cost: 0.2, avgTps: 80, tpsN: 1, ttftMs: 1500, ttftN: 2, avgMs: 4000, cachedPct: 52.6 });
const qwen = stat({ requests: 1, input: 200, output: 20, avgMs: 500 });
const tiny = stat({ requests: 1, input: 40, output: 20, avgMs: 100 });

const usage = {
  windows: { "24h": stat({ requests: 11, input: 10040, output: 1020, reasoning: 300, cached: 6000, cost: 0.5, avgTps: 90, tpsN: 5, ttftMs: 1200, ttftN: 6, avgMs: 3000, cachedPct: 60 }) },
  models: { "24h": { "z/glm-5.4": glm, "gpt-6-sol": gpt, "qwen3.8-27b": qwen, "muse-ember-1.1": tiny } },
};

const limits = {
  windows: {
    minute: { resetInSec: 30, used: { requests: 5 }, caps: { requests: 40 }, percent: { requests: 12.5 } },
    fiveHour: { resetInSec: 7200, used: { input: 19100000, cost: 3 }, caps: { input: 50000000, cost: 40 }, percent: { input: 38.2, cost: 7.5 } },
    week: { resetInSec: 300000, used: { cost: 15 }, caps: { cost: 300 }, percent: { cost: 5 } },
  },
};

const series = {
  window: "24h", binMs: 4000000,
  bins: [
    { requests: 1, tokens: 100, cost: 0.01, model: "z/glm-5.4" },
    { requests: 0, tokens: 0, cost: 0, model: null },
    { requests: 2, tokens: 500, cost: 0.05, model: "gpt-6-sol" },
    { requests: 1, tokens: 300, cost: 0.02, model: "z/glm-5.4" },
    { requests: 0, tokens: 0, cost: 0, model: null },
    { requests: 1, tokens: 100, cost: 0, model: "qwen3.8-27b" },
  ],
};

const status = { global: { "global|1": { max: 80, used: 3, tokenMax: 0, tokensUsed: 0, dayMax: 1000000, dayTokensUsed: 250000, windowMs: 60000 } } };
const base = { usage, status, limits, series, win: "24h", timeMode: "tokens", cols: 3, now: 1797686400000 };

test("rows are sorted by tokens, counted as input plus output", () => {
  const view = buildView(base);
  assert.deepEqual(view.rows.map((r) => r.id), ["z/glm-5.4", "gpt-6-sol", "qwen3.8-27b", "muse-ember-1.1"]);
  assert.equal(view.rows[0].tokens, 6600);
  assert.equal(view.rows[0].uncached, 2000, "uncached is the prompt minus what the cache served");
  assert.equal(view.rows[0].name, "z/GLM-5.4");
  assert.equal(view.rows[0].family, "glm");
  assert.ok(Math.abs(view.rows.reduce((n, r) => n + r.share, 0) - 1) < 1e-9, "shares add up to one");
  assert.equal(view.rows[1].share > view.rows[2].share, true);
});

test("models under the tile threshold fold into one Other tile", () => {
  const view = buildView(base);
  assert.deepEqual(view.tileItems.map((t) => t.id), ["z/glm-5.4", "gpt-6-sol", "qwen3.8-27b", "__other"]);
  const other = view.tileItems[view.tileItems.length - 1];
  assert.equal(other.value, 60);
  assert.equal(other.label, "Other models");
  assert.ok(Math.abs(view.tileItems.reduce((n, t) => n + t.share, 0) - 1) < 1e-9, "tiles add up to one");
});

test("the hero shows the busiest plan quota when limits are available", () => {
  const view = buildView(base);
  assert.equal(view.hero.pct, 38.2);
  assert.equal(view.hero.window, "fiveHour");
  assert.equal(view.hero.field, "input");
  assert.equal(view.hero.text, "11k", "the headline count is the window's tokens");
  assert.equal(view.hero.requests, 11);
  assert.equal(view.hero.cachePct, 60);
});

test("an unused plan window is still listed with zero usage", () => {
  const fresh = {
    windows: {
      fiveHour: { resetInSec: 8000, used: { cost: 0 }, caps: { cost: 80 }, percent: { cost: 0 } },
      week: { resetInSec: 50000, used: { cost: 0 }, caps: { cost: 600 }, percent: { cost: 0 } },
    },
  };
  const view = buildView({ ...base, limits: fresh, status: null });
  assert.deepEqual(view.planRows.map((r) => [r.id, r.field, r.pct, r.valueText, r.capText]), [
    ["fiveHour", "cost", 0, "$0", "$80.00"],
    ["week", "cost", 0, "$0", "$600.00"],
  ]);
});

test("a fresh five-hour window with no cost cap falls back to another capped field", () => {
  const view = buildView({
    ...base,
    limits: { windows: { fiveHour: { resetInSec: 10, used: { input: 0 }, caps: { input: 100000000 }, percent: { input: 0 } } } },
    status: null,
  });
  assert.deepEqual(view.planRows.map((r) => [r.id, r.field, r.valueText]), [["fiveHour", "input", "0"]]);
});

test("without plan limits the hero has no percentage and still shows tokens", () => {
  const view = buildView({ ...base, limits: null });
  assert.equal(view.hero.pct, null);
  assert.equal(view.hero.text, "11k");
  assert.equal(view.planRows.length, 0);
  assert.equal(view.limitsAvailable, false);
});

test("an empty window yields no rows and zeroed totals instead of throwing", () => {
  const view = buildView({ ...base, win: "7d" });
  assert.deepEqual(view.rows, []);
  assert.deepEqual(view.tileItems, []);
  assert.equal(view.totals.requests, 0);
  assert.equal(view.hero.text, "0");
});

test("a completely missing payload is tolerated", () => {
  const view = buildView({ win: "24h", timeMode: "tokens", cols: 12, now: 1 });
  assert.deepEqual(view.rows, []);
  assert.equal(view.hero.pct, null);
  assert.equal(view.bins.available, false);
  assert.deepEqual(view.rateRows, []);
});

test("bins are regrouped to the column count and normalised to the peak", () => {
  const view = buildView(base);
  assert.equal(view.bins.available, true);
  assert.equal(view.bins.cols, 3);
  assert.deepEqual(view.bins.list.map((b) => b.value), [100, 800, 100]);
  assert.deepEqual(view.bins.list.map((b) => Number(b.h.toFixed(3))), [0.125, 1, 0.125]);
  assert.deepEqual(view.bins.list.map((b) => b.family), ["glm", "gpt", "qwen"], "a column takes its dominant model's family");
  assert.equal(view.bins.midText, "peak 800");
  assert.equal(view.bins.rightText, "total 1k");
  assert.equal(view.bins.leftText, "24h ago");
  const reqs = buildView({ ...base, timeMode: "requests" });
  assert.deepEqual(reqs.bins.list.map((b) => b.value), [1, 3, 1]);
  assert.equal(reqs.bins.midText, "peak 3 requests");
});

test("the chart spans the retained month for the All window", () => {
  const view = buildView({ ...base, win: "all", series: { ...series, window: "30d" } });
  assert.equal(view.seriesWindow, "30d");
  assert.equal(view.bins.leftText, "30d ago");
});

test("plan windows become one limit row each, naming their busiest quota", () => {
  const view = buildView(base);
  assert.deepEqual(view.planRows.map((r) => [r.id, r.label, r.pct, r.field]), [
    ["fiveHour", "5 hours", 38.2, "input"],
    ["week", "This week", 5, "cost"],
  ]);
  assert.equal(view.planRows[0].valueText, "19M", "token amounts follow the same short format as the rest of the tab");
  assert.equal(view.planRows[0].capText, "50M");
  assert.equal(view.planRows[0].resetSec, 7200);
  assert.equal(view.planRows.some((r) => r.id === "minute"), false, "the minute window is shown once, as the Requests / min row");
});

test("the minute plan row merges into Requests / min, using the gateway's figures", () => {
  const view = buildView(base);
  assert.deepEqual(view.rateRows, [
    { id: "rpm", label: "Requests / min", pct: 12.5, valueText: "5", capText: "40", resetSec: 30 },
    { id: "tpd", label: "Tokens / day", pct: 25, valueText: "250k", capText: "1M", resetSec: 86400 },
  ]);
});

test("a minute plan row stays visible when there is no status to merge it into", () => {
  const view = buildView({ ...base, status: null });
  assert.deepEqual(view.planRows.map((r) => r.id), ["minute", "fiveHour", "week"]);
  assert.deepEqual(view.rateRows, []);
});

test("RPM comes from status.globalLimits even before any live limiter snapshot exists", () => {
  const view = buildView({
    ...base,
    limits: null,
    status: { globalLimits: { requests: "80/60s", tokens: "off", tokensPerDay: "off" }, global: {} },
  });
  assert.deepEqual(view.rateRows, [{ id: "rpm", label: "Requests / min", pct: 0, valueText: "0", capText: "80", resetSec: 60 }]);
});

test("rate limits sum live snapshots across key slots", () => {
  const view = buildView({
    ...base,
    limits: null,
    status: {
      globalLimits: { requests: "160/60s", tokens: "off", tokensPerDay: "off" },
      global: { "global|1": { used: 5, max: 80 }, "global|2": { used: 7, max: 80 } },
    },
  });
  assert.deepEqual(view.rateRows, [{ id: "rpm", label: "Requests / min", pct: 7.5, valueText: "12", capText: "160", resetSec: 60 }]);
});
