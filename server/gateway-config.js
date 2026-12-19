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
  if (src.paceStart != null) {
    if (typeof src.paceStart !== "number" || !Number.isFinite(src.paceStart) || src.paceStart < 0 || src.paceStart > 100) {
      fail(index, "limits.paceStart must be a number between 0 and 100");
    }
  }
  const out = {
    rpm: Number.isFinite(src.rpm) && src.rpm > 0 ? src.rpm : 0,
    tpm: Number.isFinite(src.tpm) && src.tpm > 0 ? src.tpm : 0,
    // Rolling-window budget, not a calendar-day budget: see README for why.
    tokensPerDay: Number.isFinite(src.tokensPerDay) && src.tokensPerDay > 0 ? src.tokensPerDay : 0,
    paceStart: Number.isFinite(src.paceStart) && src.paceStart > 0 ? src.paceStart : 0,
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

function normalizeVariantEntry(raw) {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id) return null;
    return { id, settings: { reasoningEffort: id } };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const out = { id };
  if (raw.settings && typeof raw.settings === "object" && !Array.isArray(raw.settings)) {
    out.settings = structuredClone(raw.settings);
  }
  if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
    const headers = {};
    for (const [k, v] of Object.entries(raw.headers)) {
      if (typeof v === "string") headers[k] = v;
    }
    if (Object.keys(headers).length) out.headers = headers;
  }
  if (raw.body && typeof raw.body === "object" && !Array.isArray(raw.body)) {
    out.body = structuredClone(raw.body);
  }
  return out;
}

export function normalizeModelMetaEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.name === "string" && raw.name.trim()) out.name = raw.name.trim();
  const limitSrc = raw.limit && typeof raw.limit === "object" ? raw.limit : {};
  const ctx = Number(limitSrc.context);
  const outTok = Number(limitSrc.output);
  if ((Number.isFinite(ctx) && ctx > 0) || (Number.isFinite(outTok) && outTok > 0)) {
    out.limit = {};
    if (Number.isFinite(ctx) && ctx > 0) out.limit.context = Math.round(ctx);
    if (Number.isFinite(outTok) && outTok > 0) out.limit.output = Math.round(outTok);
  }
  if (typeof raw.image === "boolean") out.image = raw.image;
  if (Array.isArray(raw.variants)) {
    const seen = new Set();
    const variants = [];
    for (const v of raw.variants) {
      const norm = normalizeVariantEntry(v);
      if (norm && !seen.has(norm.id)) {
        seen.add(norm.id);
        variants.push(norm);
      }
    }
    if (variants.length) out.variants = variants;
  }
  return Object.keys(out).length ? out : null;
}

export function normalizeModelMetaMap(raw, index) {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    fail(index, '"modelMeta" must be an object mapping model IDs to metadata');
  }
  const out = {};
  for (const [rawId, entry] of Object.entries(raw)) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    const norm = normalizeModelMetaEntry(entry);
    if (norm) out[id] = norm;
  }
  return out;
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
  const modelMeta = normalizeModelMetaMap(raw.modelMeta, index);
  // -- fasfas-inspired per-gateway options --
  let styleOverride = null;
  if (raw.styleOverride != null) {
    if (typeof raw.styleOverride === "boolean") {
      styleOverride = raw.styleOverride ? "__default__" : null;
    } else if (typeof raw.styleOverride === "string" && raw.styleOverride.trim()) {
      styleOverride = raw.styleOverride.trim();
    } else {
      fail(index, '"styleOverride" must be a boolean or a non-empty string');
    }
  }
  let compactModel = null;
  if (raw.compactionModel != null) {
    if (typeof raw.compactionModel !== "string" || !raw.compactionModel.trim()) {
      fail(index, '"compactionModel" must be a non-empty string (model id)');
    }
    compactModel = raw.compactionModel.trim();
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
    modelMeta,
    models: normalizeModels(raw.models, index),
    styleOverride,
    dynamicLimits: raw.dynamicLimits === true,
    compactionModel: compactModel,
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
