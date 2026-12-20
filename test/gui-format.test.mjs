import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGui } from "./gui-harness.mjs";

const fmt = await loadGui("format.js");

test("fmtTokens keeps counts short and never uses exponent notation", () => {
  const cases = new Map([
    [0, "0"], [77, "77"], [842, "842"], [999, "999"], [1000, "1k"], [8500, "8.5k"], [12047, "12k"],
    [10000, "10k"], [104000, "104k"], [999999, "1M"], [1900000, "1.9M"], [27821060, "28M"],
    [1721162581, "1.7B"],
  ]);
  for (const [input, expected] of cases) assert.equal(fmt.fmtTokens(input), expected, `fmtTokens(${input})`);
  assert.equal(fmt.fmtTokens(undefined), "0");
  assert.equal(fmt.fmtTokens(Number.NaN), "0");
  assert.equal(fmt.fmtTokens(-5), "0");
});

test("fmtPct rounds shares and flags the ones under a tenth of a percent", () => {
  assert.equal(fmt.fmtPct(0), "0%");
  assert.equal(fmt.fmtPct(0.05), "<0.1%");
  assert.equal(fmt.fmtPct(41.4), "41%");
  assert.equal(fmt.fmtPct(100), "100%");
  assert.equal(fmt.fmtPct(120), "100%", "a share never reads above 100%");
});

test("fmtPct2 keeps two decimals for hit rates", () => {
  assert.equal(fmt.fmtPct2(98.01), "98.01%");
  assert.equal(fmt.fmtPct2(97.2), "97.20%");
  assert.equal(fmt.fmtPct2(100), "100%");
  assert.equal(fmt.fmtPct2(0), "0%");
});

test("fmtCost shows cents above a cent and a floor below it", () => {
  assert.equal(fmt.fmtCost(0), "$0");
  assert.equal(fmt.fmtCost(0.000049), "<$0.01");
  assert.equal(fmt.fmtCost(0.05), "$0.05", "sub-dollar costs keep a leading zero");
  assert.equal(fmt.fmtCost(0.91), "$0.91");
  assert.equal(fmt.fmtCost(1.864457), "$1.86");
  assert.equal(fmt.fmtCost(23.837314), "$23.84");
  assert.equal(fmt.fmtCost(910.196515), "$910.20");
  assert.equal(fmt.fmtCost(1234.5), "$1,234.50");
  assert.equal(fmt.fmtCost(Number.NaN), "$0");
});

test("fmtMs picks the unit that fits", () => {
  assert.equal(fmt.fmtMs(0), "0 ms");
  assert.equal(fmt.fmtMs(597), "597 ms");
  assert.equal(fmt.fmtMs(3907), "3.9 s");
  assert.equal(fmt.fmtMs(60000), "1m 0s");
  assert.equal(fmt.fmtMs(72000), "1m 12s");
  assert.equal(fmt.fmtMs(73200), "1m 13s");
});

test("fmtTps is blank when no request was measured", () => {
  assert.equal(fmt.fmtTps({ avgTps: 93.5, tpsN: 18 }), "94 tok/s");
  assert.equal(fmt.fmtTps({ avgTps: 132.9, tpsN: 46 }), "133 tok/s");
  assert.equal(fmt.fmtTps({ avgTps: 0, tpsN: 0 }), "—");
  assert.equal(fmt.fmtTps(undefined), "—");
});

test("fmtCountdown reads like a person would say it", () => {
  assert.equal(fmt.fmtCountdown(0), "0s");
  assert.equal(fmt.fmtCountdown(30), "30s");
  assert.equal(fmt.fmtCountdown(7200), "2h");
  assert.equal(fmt.fmtCountdown(4320), "1h 12m");
  assert.equal(fmt.fmtCountdown(90061), "1d 1h");
  assert.equal(fmt.fmtCountdown(undefined), "0s");
});

test("windowLabel names the usage windows", () => {
  assert.deepEqual(
    Object.fromEntries(["24u", "24h", "7d", "30d", "all", "other"].map((w) => [w, fmt.windowLabel(w)])),
    { "24u": "Today", "24h": "24h", "7d": "7d", "30d": "30d", all: "All", other: "other" },
  );
});

test("displayName names known models and prettifies the rest by pattern", () => {
  assert.equal(fmt.displayName("claude-opus-4-5"), "Claude Opus 4.5");
  assert.equal(fmt.displayName("claude-sonnet-4-6"), "Claude Sonnet 4.6");
  assert.equal(fmt.displayName("gpt-6.1-terra"), "GPT-6.1 Terra");
  assert.equal(fmt.displayName("gpt-6-sol"), "GPT-6 Sol");
  assert.equal(fmt.displayName("gpt-image-2"), "GPT Image 2");
  assert.equal(fmt.displayName("z/glm-5.4"), "z/GLM-5.4", "routing prefixes stay visible");
  assert.equal(fmt.displayName("glm-5.4"), "GLM-5.4");
  assert.equal(fmt.displayName("gemini-4-helium"), "Gemini 4 Helium");
  assert.equal(fmt.displayName("Kimi-K2.7-Code"), "Kimi K2.7 Code");
  assert.equal(fmt.displayName("kimi-k3.1-pro"), "Kimi K3.1 Pro");
  assert.equal(fmt.displayName("deepseek-v4-pro"), "DeepSeek V4 Pro");
  assert.equal(fmt.displayName("deepseek-v4.1-flash-1214"), "DeepSeek V4.1 Flash 1214");
  assert.equal(fmt.displayName("qwen3.8-27b"), "Qwen 3.8 27B");
  assert.equal(fmt.displayName("qwen3.8-flash"), "Qwen 3.8 Flash");
  assert.equal(fmt.displayName("qwen4-35b-a3b"), "Qwen 4 35B A3B");
  assert.equal(fmt.displayName("qwen4-max"), "Qwen 4 Max");
  assert.equal(fmt.displayName("MiniMax-M2.1"), "MiniMax M2.1");
  assert.equal(fmt.displayName("MiniMax-M3.1-Flash"), "MiniMax M3.1 Flash");
  assert.equal(fmt.displayName("gpt-oss-120b"), "GPT OSS 120B");
  assert.equal(fmt.displayName("gpt-oss-20b"), "GPT OSS 20B");
  assert.equal(fmt.displayName("blind/claude-opus-5-5"), "blind/Claude Opus 5.5", "the blind/ prefix stays visible");
  assert.equal(fmt.displayName("scary/use/for/rp/only/gpt-6.1-sol"), "scary/use/for/rp/only/GPT-6.1 Sol");
  assert.equal(fmt.displayName("muse-ember-1.1"), "Muse Ember 1.1");
  assert.equal(fmt.displayName("prism/auto"), "prism/auto");
  assert.equal(fmt.displayName(undefined), "");
});

test("familyOf sorts a model id into a colour family", () => {
  const expected = {
    "claude-opus-4-5": "claude",
    "blind/claude-opus-5-5": "claude",
    "gpt-6.1-terra": "gpt",
    "gpt-oss-120b": "gpt",
    "gpt-image-2": "gpt",
    "z/glm-5.4": "glm",
    "gemini-4-helium": "gemini",
    "Kimi-K2.6": "kimi",
    "deepseek-v4-pro": "deepseek",
    "qwen3.8-27b": "qwen",
    "muse-ember-1.1": "other",
    "prism/auto": "router",
  };
  for (const [id, family] of Object.entries(expected)) assert.equal(fmt.familyOf(id), family, id);
});
