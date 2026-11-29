// server/gateway-config.js
//
// Validates and normalizes the plugin's `options.gateways` list. See the
// "Multiple gateways" section of README.md for the full schema.
//
// This module is pure: it takes a plain value in and returns a plain,
// defaulted value out, or throws a descriptive Error for a malformed entry.
// It touches no files, no globals and no network, so it can be called from a
// test as many times as needed with different inputs, and it is safe to run
// at plugin setup() time before anything else (server, key pool, limiters)
// has been created.
//
// Backward compatibility: when `options.gateways` is absent or an empty
// array, normalizeGatewayList() returns []. The caller (index.js) treats that
// as "one gateway, id `prism`, configured from the existing env vars" and
// this module is not involved at all in that path - none of the existing
// env-var-driven behavior changes when `gateways` is not set.
//
// When `options.gateways` has one or more entries, every gateway runs on the
// same localhost listener: the first gateway handles both `/v1/...` (legacy
// root routes) and `/gw/<id>/v1/...`, and every additional gateway handles
// `/gw/<id>/v1/...` with its own upstream, key pool, usage history, rate
// limits (rpm / tpm / tokensPerDay), and optional `models.auto` router.

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/i;

export const PROTOCOL_PACKAGES = {
  "openai-compatible": "@opencode/ai/providers/openai-compatible",
  "openai-responses": "@opencode/ai/providers/openai-compatible/responses",
  "anthropic-compatible": "@opencode/ai/providers/anthropic-compatible",
};

function fail(index, message) {
  const where = index == null ? "" : ` (gateways[${index}])`;
  throw new Error(`invalid gateway config${where}: ${message}`);
}

function normalizeLimits(limits, index) {
  const src = limits && typeof limits === "object" ? limits : {};
  for (const key of ["rpm", "tpm", "tokensPerDay"]) {
    const v = src[key];
    if (v != null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
      fail(index, `limits.${key} must be a non-negative number or null`);
    }
  }
  const out = {
    rpm: Number.isFinite(src.rpm) && src.rpm > 0 ? src.rpm : 0,
    tpm: Number.isFinite(src.tpm) && src.tpm > 0 ? src.tpm : 0,
    // Rolling-window budget, not a calendar-day budget: see README for why.
    tokensPerDay: Number.isFinite(src.tokensPerDay) && src.tokensPerDay > 0 ? src.tokensPerDay : 0,
  };
  if (src.dayWindowMs != null) {
    if (typeof src.dayWindowMs !== "number" || !Number.isFinite(src.dayWindowMs) || src.dayWindowMs <= 0) {
      fail(index, "limits.dayWindowMs must be a positive number");
    }
    out.dayWindowMs = src.dayWindowMs;
  }
  return out;
}

// Exported separately because it is also useful on its own (the auto-router
// module accepts the same candidate shape).
export function normalizeAutoCandidates(candidates, index) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    fail(index, "models.auto.candidates must be a non-empty array");
  }
  const seen = new Set();
  return candidates.map((c, i) => {
    if (!c || typeof c.model !== "string" || !c.model.trim()) {
      fail(index, `models.auto.candidates[${i}] needs a non-empty "model" string`);
    }
    const model = c.model.trim();
    if (seen.has(model)) fail(index, `models.auto.candidates[${i}] duplicates model "${model}"`);
    seen.add(model);
    // Weight convention (deliberate, not a universal standard - see README
    // and server/auto-router.js): HIGHER weight means MORE preferred.
    const weight = c.weight == null ? 1 : Number(c.weight);
    if (!Number.isFinite(weight) || weight <= 0) {
      fail(index, `models.auto.candidates[${i}] ("${model}") needs a positive numeric weight (higher = more preferred)`);
    }
    return { model, weight };
  });
}

function normalizeModels(models, index) {
  if (models == null) return null;
  if (typeof models !== "object") fail(index, "models must be an object");
  if (models.auto == null) return null;
  const candidates = normalizeAutoCandidates(models.auto.candidates, index);
  const id = typeof models.auto.id === "string" && models.auto.id.trim() ? models.auto.id.trim() : "auto";
  const auto = { id, candidates };
  for (const key of ["failureThreshold", "cooldownMs", "maxCooldownMs"]) {
    if (models.auto[key] != null) {
      const v = models.auto[key];
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        fail(index, `models.auto.${key} must be a positive number`);
      }
      auto[key] = v;
    }
  }
  return { auto };
}

export function normalizeGateway(raw, index) {
  if (!raw || typeof raw !== "object") fail(index, "must be an object");
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) {
    fail(index, 'needs an "id" matching /^[a-z][a-z0-9_-]*$/i');
  }
  if (typeof raw.upstream !== "string" || !raw.upstream.trim()) {
    fail(index, 'needs a non-empty "upstream" URL string');
  }
  try { new URL(raw.upstream); } catch { fail(index, `"upstream" is not a valid URL: ${raw.upstream}`); }
  if (raw.keysFile != null && typeof raw.keysFile !== "string") fail(index, '"keysFile" must be a string path');
  if (raw.keys != null && !(Array.isArray(raw.keys) && raw.keys.every((k) => typeof k === "string"))) {
    fail(index, '"keys" must be an array of strings');
  }
  const protocol = raw.protocol == null ? "openai-compatible" : String(raw.protocol).trim();
  if (!Object.prototype.hasOwnProperty.call(PROTOCOL_PACKAGES, protocol)) {
    fail(index, `"protocol" must be one of: ${Object.keys(PROTOCOL_PACKAGES).join(", ")}`);
  }
  let modelList = [];
  if (raw.modelList != null) {
    if (!Array.isArray(raw.modelList) || !raw.modelList.every((m) => typeof m === "string")) {
      fail(index, '"modelList" must be an array of model ID strings');
    }
    modelList = [...new Set(raw.modelList.map((m) => m.trim()).filter(Boolean))];
  }
  return {
    id: raw.id,
    label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : raw.id,
    upstream: raw.upstream.trim(),
    protocol,
    keysFile: raw.keysFile || null,
    keys: Array.isArray(raw.keys) ? raw.keys.map((k) => String(k).trim()).filter(Boolean) : null,
    limits: normalizeLimits(raw.limits, index),
    modelList,
    models: normalizeModels(raw.models, index),
  };
}

export function normalizeGatewayList(rawList) {
  if (rawList == null) return [];
  if (!Array.isArray(rawList)) throw new Error('"gateways" must be an array');
  if (rawList.length === 0) return [];
  const gateways = rawList.map((raw, i) => normalizeGateway(raw, i));
  const ids = new Set();
  for (const g of gateways) {
    if (ids.has(g.id)) throw new Error(`invalid gateway config: duplicate id "${g.id}"`);
    ids.add(g.id);
  }
  return gateways;
}
