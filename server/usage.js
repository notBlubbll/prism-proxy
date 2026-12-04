import { PROTOCOL_PACKAGES } from "./gateway-config.js";

const CHAT = "@opencode/ai/providers/openai-compatible";
const RESPONSES = `${CHAT}/responses`;
const MESSAGES = "@opencode/ai/providers/anthropic-compatible";

function activeGateways() {
  try {
    const list = globalThis.__prismReporters?.gatewaySummaries?.();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function managedProviderIds() {
  const ids = new Set(["prism"]);
  for (const gw of activeGateways()) if (gw?.id) ids.add(gw.id);
  return ids;
}

function normalizeVariants(variants) {
  if (!Array.isArray(variants) || !variants.length) return [];
  const seen = new Set();
  const out = [];
  for (const v of variants) {
    if (typeof v === "string") {
      const id = v.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({ id, settings: { reasoningEffort: id } });
      }
      continue;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const id = typeof v.id === "string" ? v.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const entry = { id };
    if (v.settings && typeof v.settings === "object" && !Array.isArray(v.settings)) {
      entry.settings = structuredClone(v.settings);
    }
    if (v.headers && typeof v.headers === "object" && !Array.isArray(v.headers)) {
      entry.headers = structuredClone(v.headers);
    }
    if (v.body && typeof v.body === "object" && !Array.isArray(v.body)) {
      entry.body = structuredClone(v.body);
    }
    out.push(entry);
  }
  return out;
}

function buildModelInfo(providerID, modelID, pkg, editor, displayName, meta) {
  const lookupPool = pkg === MESSAGES ? ["anthropic", "openai"] : ["openai", "anthropic"];
  let template = null;
  for (const pid of lookupPool) {
    const t = editor.get?.(pid)?.models?.get?.(modelID);
    if (t) { template = t; break; }
  }
  const capabilities = template?.capabilities
    ? structuredClone(template.capabilities)
    : { input: ["text", "image"], output: ["text"], tools: true };
  if (meta && typeof meta.image === "boolean") {
    const curInput = Array.isArray(capabilities.input) ? capabilities.input.slice() : ["text"];
    if (!curInput.includes("text")) curInput.unshift("text");
    const hasImage = curInput.includes("image");
    if (meta.image && !hasImage) curInput.push("image");
    if (!meta.image && hasImage) capabilities.input = curInput.filter((x) => x !== "image");
    else capabilities.input = curInput;
  }
  const limit = template?.limit ? structuredClone(template.limit) : { context: 128000, output: 16384 };
  if (meta?.limit) {
    if (Number.isFinite(meta.limit.context) && meta.limit.context > 0) limit.context = meta.limit.context;
    if (Number.isFinite(meta.limit.output) && meta.limit.output > 0) limit.output = meta.limit.output;
  }
  const metaVariants = normalizeVariants(meta?.variants);
  const variants = metaVariants.length
    ? metaVariants
    : (template?.variants ? structuredClone(template.variants) : []);
  return {
    id: modelID,
    modelID,
    providerID,
    name: displayName || meta?.name || template?.name || modelID,
    package: pkg,
    capabilities,
    variants,
    time: template?.time ? structuredClone(template.time) : { released: 0 },
    cost: template?.cost ? structuredClone(template.cost) : [],
    status: "active",
    enabled: true,
    limit,
  };
}

function enrichExistingModel(model, meta) {
  if (!model || !meta) return model;
  const copy = structuredClone(model);
  const metaVariants = normalizeVariants(meta.variants);
  if (metaVariants.length && (!Array.isArray(copy.variants) || copy.variants.length === 0)) {
    copy.variants = metaVariants;
  }
  if (meta.limit) {
    if (!copy.limit) copy.limit = { context: 128000, output: 16384 };
    if ((!copy.limit.context || copy.limit.context === 128000) && Number.isFinite(meta.limit.context) && meta.limit.context > 0) {
      copy.limit.context = meta.limit.context;
    }
    if ((!copy.limit.output || copy.limit.output === 16384) && Number.isFinite(meta.limit.output) && meta.limit.output > 0) {
      copy.limit.output = meta.limit.output;
    }
  }
  if (typeof meta.image === "boolean" && copy.capabilities) {
    const curInput = Array.isArray(copy.capabilities.input) ? copy.capabilities.input.slice() : ["text"];
    if (!curInput.includes("text")) curInput.unshift("text");
    copy.capabilities.input = meta.image
      ? (curInput.includes("image") ? curInput : [...curInput, "image"])
      : curInput.filter((x) => x !== "image");
  }
  return copy;
}
// Root aliases appended by the proxy sometimes have no capabilities metadata.
const rootChat = new Map([
  ...["claude-opus-4-5", "claude-sonnet-4-6", "claude-sonnet-5"].map(id => [id, MESSAGES]),
  ...["deepseek-v4-flash", "deepseek-v4-pro", "Kimi-K2.6", "Kimi-K2.7-Code", "grok-4.7"].map(id => [id, CHAT]),
  ...["fas/deepseek-v4.1-flash-1017", "fas/glm-5.2", "fas/glm-5.3-flash", "fas/qwen-3.8-27b-uncensored",
    "prism/auto", "prism/auto-human", "prism/caveman"].map(id => [id, CHAT]),
  ["prism/auto-jb", MESSAGES],
]);

function chatCatalog(entries) {
  if (!Array.isArray(entries)) throw new Error("Invalid Prism model catalog");
  const ids = new Set();
  for (const entry of entries) {
    const id = entry?.id;
    // "/" is allowed so upstream-native ids like "prism/auto-jb" (a root-alias
    // router model, routed by index.js's ROOT_MODELS) pass through unmangled.
    if (typeof id !== "string" || !/^[\w][\w./-]*$/.test(id) || entry.lifecycle_status === "deprecated") continue;
    if (entry.status && entry.status !== "succeeded") continue;
    if (entry.deprecation?.inference && entry.deprecation.inference <= Date.now() / 1000) continue;
    const chat = entry.capabilities?.chat_completion;
    if (chat === true || (chat == null && rootChat.has(id))) ids.add(id);
  }
  return [...ids].filter(id => {
    const alias = id.replace(/-\d{4}-\d{2}-\d{2}(?=-|$)/, "");
    return alias === id || !ids.has(alias);
  }).sort();
}

const catalogRpc = { id: "prism.catalog", events: {}, methods: {
  sync: { input: { type: "object", additionalProperties: false }, output: { type: "array", items: { type: "string" } } },
} };

const schedulingRpc = { id: "prism.scheduling", events: {}, methods: {
  control: { input: { type:"object", required:["action","session"], properties:{ action:{enum:["focus","unfocus","pause","resume"]}, session:{type:"string"}, owner:{type:"string"} }, additionalProperties:false }, output:{type:"boolean"} },
} };

// Confirmed live against the real upstream (2026-11-28): bare "-N" Claude IDs on
// this gateway (no minor-version digit, e.g. "claude-sonnet-5") reject the classic
// `thinking: {type:"enabled", budget_tokens}` request OpenCode sends by default for
// Claude 5.0 and below. They require `thinking: {type:"adaptive"}` instead, and the
// gateway rejects `output_config.effort` without it ("output_config.effort requires
// a model that supports per-turn effort; this model does not"). Every effort level
// the gateway accepts returned 200 with adaptive thinking: low, medium, high, xhigh
// and max. OpenCode's own detection for the effort-update/adaptive code path looks
// for "Claude Opus 5, Claude 5.1 and later" by parsing the ID's version digits, so a
// bare "-5" id with no minor version can fall on the wrong side of that check;
// compatibility.supportsEffortUpdates forces the correct path regardless of how
// that detection reads this exact id.
// "claude-sonnet-5" (bare major version) qualifies; "claude-opus-4-5" (major-minor
// pair, e.g. Opus "4.5") does not — only the latter has evidence of needing the
// classic style, and we have none that the bare-major form also does.
function isAdaptiveThinkingId(id) {
  // Bare major (e.g., claude-sonnet-5) and sonnet major-minor (e.g., claude-sonnet-4-6)
  // both support adaptive thinking. Opus major-minor (e.g., claude-opus-4-5) does not.
  return /-\d+$/.test(id) && (!/-\d+-\d+$/.test(id) || /-sonnet-\d+-\d+$/.test(id));
}
const ADAPTIVE_THINKING_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// Kimi models (K2.6, K2.7-Code) support reasoning via reasoning_effort parameter
// and return reasoning_content in responses.
const KIMI_REASONING_MODELS = /^Kimi-K2\.[67]/;
const KIMI_REASONING_EFFORTS = ["none", "low", "medium", "high", "max"];

function applyKimiReasoning(model) {
  model.capabilities = { ...model.capabilities, reasoning: { supported: true, effort: KIMI_REASONING_EFFORTS } };
  // Variants let OpenCode show "none", "low", "medium", "high", "max" options in the model picker
  model.variants = KIMI_REASONING_EFFORTS.map(effort => ({ id: effort, settings: { reasoningEffort: effort } }));
}

// DeepSeek v4 models support reasoning via reasoning_effort and return reasoning_content.
const DEEPSEEK_REASONING_MODELS = /^deepseek-v4-/;
const DEEPSEEK_REASONING_EFFORTS = ["none", "low", "high", "max"];

function applyDeepseekReasoning(model) {
  model.capabilities = { ...model.capabilities, reasoning: { supported: true, effort: DEEPSEEK_REASONING_EFFORTS } };
  model.variants = DEEPSEEK_REASONING_EFFORTS.map(effort => ({ id: effort, settings: { reasoningEffort: effort } }));
}

// display defaults to "omitted" on these models, which returns thinking blocks with
// an empty `thinking` field (only the opaque `signature` is populated) even though
// reasoning tokens are spent and billed. "summarized" is required to get back
// readable thinking text. Models that already exist in the user's config keep their
// metadata, but they still need this shape: the transform used to skip them, which
// left them on the classic thinking.enabled path that the gateway rejects.
function applyAdaptiveThinking(model) {
  model.compatibility = { ...model.compatibility, supportsEffortUpdates: true };
  model.capabilities = { ...model.capabilities, reasoning: { supported: true, effort: ADAPTIVE_THINKING_EFFORTS } };
  model.settings = { ...model.settings, thinking: { type: "adaptive", display: "summarized" } };
  // capabilities.reasoning drives auto-built variants only for models with a backing
  // provider template; a model discovered and created purely through this plugin has
  // none, so the variants are declared explicitly here. Confirmed live: reasoningEffort
  // reaches output_config.effort for this protocol once compatibility.supportsEffortUpdates
  // is set above.
  model.variants = ADAPTIVE_THINKING_EFFORTS.map(effort => ({ id: effort, settings: { reasoningEffort: effort } }));
}

async function setupScheduling(ctx, endpoint) {
  await ctx.rpc.register(schedulingRpc, { async control(command) {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) throw new Error("Session scheduling requires a local proxy");
    // `connection: close` avoids reusing a pooled loopback socket right at
    // Node's 5s keepAliveTimeout boundary (which matches the 5s focus renewal
    // interval and otherwise surfaces sporadic ECONNRESET 500s).
    const response = await fetch(new URL('/admin/scheduling', endpoint), {
      method:'POST', headers:{'x-prism-admin':'1','content-type':'application/json','connection':'close'}, body:JSON.stringify(command), redirect:'error', signal:AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error(`Scheduling control returned HTTP ${response.status}`);
    return true;
  }});
  await ctx.command.transform(editor => editor.add({ name:'prism-background', description:'Send this question with background Prism priority',
    execute: async ({sessionID,prompt,delivery}) => { await ctx.session.prompt({...prompt, sessionID, delivery, metadata:{prismPriority:'background'}}); },
  }));
  await ctx.session.hook('prompt', async e => {
    if (e.metadata?.prismPriority === 'background') return;
    const result = await ctx.session.get({sessionID:e.sessionID});
    const pid = (result?.data ?? result)?.model?.providerID;
    if (pid && managedProviderIds().has(pid)) e.metadata = {...e.metadata, prismPriority:'normal'};
  });
  const turnPriority = new Map();
  const families = new Map();
  // A child can issue its first call after the parent has started another
  // turn. Match its creation time to the parent's actual background intervals.
  async function recordTurn(id, priority) {
    if (turnPriority.get(id) === priority) return;
    const key = `background-turns:${id}`;
    const periods = await ctx.storage.get(key) || [];
    const last = periods.at(-1);
    if (priority === 'background' && !last?.open) {
      periods.push({start:Date.now(),open:true});
      await ctx.storage.set(key, periods);
    } else if (priority !== 'background' && last?.open) {
      periods[periods.length - 1] = {start:last.start, end:Date.now()};
      await ctx.storage.set(key, periods);
    }
    turnPriority.set(id, priority);
  }
  async function family(sessionID) {
    if (families.has(sessionID)) return families.get(sessionID);
    const ancestors = [];
    let inherited = false;
    let id = sessionID;
    while (ancestors.length < 64) {
      const result = await ctx.session.get({sessionID:id});
      const info = result?.data ?? result;
      if (!info?.parentID || info.fork || info.parentID === sessionID || ancestors.includes(info.parentID)) break;
      id = info.parentID;
      ancestors.push(id);
      // Whether THIS session inherits from THIS specific ancestor depends on
      // this session's own creation time against that ancestor's background
      // window, so this check can never be skipped for the immediate parent.
      if (!inherited) {
        const periods = await ctx.storage.get(`background-turns:${id}`) || [];
        inherited = periods.some(p => p.start <= info.time.created && (p.open || info.time.created < p.end));
      }
      // Past the immediate parent, reuse an already-resolved ancestor's own
      // family instead of continuing to walk the rest of the chain one level
      // at a time from scratch: this turns an O(depth) walk, two awaited
      // calls per level, into amortized O(1) once any ancestor in the chain
      // has been resolved even once. Switching to a session deep in a
      // subagent tree - common after a long session with many nested
      // subagents - could otherwise take seconds, since this runs on every
      // 'context' hook invocation for an uncached session, not just once ever.
      if (families.has(id)) {
        const cached = families.get(id);
        ancestors.push(...cached.ancestors);
        inherited = inherited || cached.inherited;
        break;
      }
    }
    const value = {ancestors,inherited};
    families.set(sessionID,value);
    return value;
  }
  await ctx.session.hook('context', async e => {
    const current = e.messages.findLast(m => m.role === 'user' && m.metadata?.prismPriority);
    const {inherited} = await family(e.sessionID);
    await recordTurn(e.sessionID,inherited || current?.metadata.prismPriority === 'background' ? 'background' : 'normal');
  });
  await ctx.session.hook('http.request', async e => {
    if (new URL(e.request.url).origin !== endpoint.origin) return;
    const {ancestors,inherited} = await family(e.sessionID);
    const headers = e.request.headers;
    headers.set('x-opencode-session-id',e.sessionID);
    headers.set('x-prism-ancestors',ancestors.join(','));
    headers.set('x-prism-priority',inherited ? 'background' : turnPriority.get(e.sessionID) || 'normal');
  });
}

export default {
  id: "prism",
  async setup(ctx) {
    // Hot reload starts the proxy with an empty ctx. There is no plugin surface
    // to wire then, and the host already owns the existing registration.
    if (!ctx?.rpc) return () => {};
    const endpoint = new URL("v1/models", new URL(".", ctx.options?.usageEndpoint || "http://127.0.0.1:17334/usage"));
    await setupScheduling(ctx,endpoint);
    const cacheKey = `chat-catalog-v1:${endpoint.href}`;
    const saved = await ctx.storage.get(cacheKey);
    let ids = Array.isArray(saved) ? saved : [];
    const stop = new AbortController();
    let inFlight;

    const proxyOrigin = endpoint.origin;

    // Register custom proxy-managed gateways directly into OpenCode's provider
    // registry so users can add any OpenAI-compatible, Responses, or
    // Anthropic-compatible provider from the Desktop UI without hand-editing
    // opencode.json (or needing OpenCode's removed built-in custom OpenAI flow).
    if (typeof ctx.provider?.transform === "function") {
      await ctx.provider.transform((editor) => {
        for (const gw of activeGateways()) {
          if (gw.primary) continue;
          const pkg = PROTOCOL_PACKAGES[gw.protocol] || CHAT;
          const localBaseURL = gw.localBaseURL || `${proxyOrigin}${gw.routePrefix || `/gw/${gw.id}/v1`}`;
          const modelIds = new Set(Array.isArray(gw.modelList) ? gw.modelList : []);
          const metaMap = gw.modelMeta && typeof gw.modelMeta === "object" ? gw.modelMeta : {};
          const autoCfg = gw.autoConfig;
          if (autoCfg?.candidates) {
            for (const c of autoCfg.candidates) if (c?.model) modelIds.add(c.model);
          }
          const models = [];
          if (autoCfg?.id) {
            models.push(buildModelInfo(gw.id, autoCfg.id, pkg, editor, `Auto Router (${autoCfg.id})`, null));
          }
          for (const mid of modelIds) {
            if (autoCfg?.id && mid === autoCfg.id) continue;
            models.push(buildModelInfo(gw.id, mid, pkg, editor, null, metaMap[mid]));
          }
          const existing = editor.get?.(gw.id);
          if (existing) {
            editor.update(gw.id, (p) => {
              p.name = gw.label || gw.id;
              p.activation = "enabled";
              p.package = pkg;
              p.settings = { ...(p.settings || {}), baseURL: localBaseURL, apiKey: p.settings?.apiKey || "managed-by-proxy" };
            });
            // Merge new/auto models into existing user-configured models instead
            // of wiping models defined in opencode.json(c), and enrich existing
            // models (matched by id or upstream modelID alias) with discovered
            // variants / limits without overriding explicit user variants.
            if ((models.length || Object.keys(metaMap).length) && typeof editor.models?.set === "function") {
              const merged = new Map();
              if (existing.models && typeof existing.models.forEach === "function") {
                existing.models.forEach((m, k) => {
                  const meta = metaMap[m?.modelID] || metaMap[m?.id] || metaMap[k];
                  merged.set(k, meta ? enrichExistingModel(m, meta) : m);
                });
              }
              for (const m of models) {
                if (!merged.has(m.id)) merged.set(m.id, m);
              }
              editor.models.set(gw.id, [...merged.values()]);
            }
          } else {
            editor.add({
              info: {
                id: gw.id,
                name: gw.label || gw.id,
                activation: "enabled",
                package: pkg,
                settings: {
                  baseURL: localBaseURL,
                  apiKey: "managed-by-proxy",
                },
              },
              models,
            });
          }
        }
      });
    }

    await ctx.model.transform(editor => {
      // Also apply discovered metadata (variants, limits, image support) for
      // non-primary gateways during model.transform. This ensures models loaded
      // from opencode.json(c) — including aliased IDs whose `modelID` points at
      // an upstream model ID — always receive their upstream variants even if
      // provider.transform ran before user model overrides were merged.
      for (const gw of activeGateways()) {
        if (gw.primary) continue;
        const metaMap = gw.modelMeta && typeof gw.modelMeta === "object" ? gw.modelMeta : null;
        if (!metaMap || !Object.keys(metaMap).length) continue;
        const listed = typeof editor.list === "function" ? editor.list(gw.id) : [];
        if (!Array.isArray(listed)) continue;
        for (const m of listed) {
          if (!m?.id) continue;
          const meta = metaMap[m.modelID] || metaMap[m.id];
          if (!meta) continue;
          const metaVariants = normalizeVariants(meta.variants);
          const needsVariants = metaVariants.length > 0 && (!Array.isArray(m.variants) || m.variants.length === 0);
          const needsCtx = meta.limit?.context > 0 && (!m.limit?.context || m.limit.context === 128000);
          const needsOut = meta.limit?.output > 0 && (!m.limit?.output || m.limit.output === 16384);
          const needsImg = typeof meta.image === "boolean" && Array.isArray(m.capabilities?.input) && m.capabilities.input.includes("image") !== meta.image;
          if (!needsVariants && !needsCtx && !needsOut && !needsImg) continue;
          editor.update(gw.id, m.id, (model) => {
            if (needsVariants) model.variants = structuredClone(metaVariants);
            if (needsCtx || needsOut) {
              model.limit = { context: 128000, output: 16384, ...(model.limit || {}) };
              if (needsCtx) model.limit.context = meta.limit.context;
              if (needsOut) model.limit.output = meta.limit.output;
            }
            if (needsImg && model.capabilities) {
              const curInput = Array.isArray(model.capabilities.input) ? model.capabilities.input.slice() : ["text"];
              if (!curInput.includes("text")) curInput.unshift("text");
              model.capabilities.input = meta.image
                ? (curInput.includes("image") ? curInput : [...curInput, "image"])
                : curInput.filter((x) => x !== "image");
            }
          });
        }
      }

      const provider = editor.provider.get("prism");
      if (!provider) return;
      const primaryGw = activeGateways().find((g) => g.primary);
      const primaryAutoId = primaryGw?.autoConfig?.id || null;
      // Drop models this transform added before the gateway removed them from
      // its catalog; a model the user configured stays.
      for (const model of editor.list("prism")) {
        if (primaryAutoId && model.id === primaryAutoId) continue;
        if (!ids.includes(model.id) && !provider.models.has(model.id)) editor.remove("prism", model.id);
      }
      if (primaryAutoId && !editor.get("prism", primaryAutoId)) {
        editor.update("prism", primaryAutoId, (model) => {
          model.package = CHAT;
          model.name = `Auto Router (${primaryAutoId})`;
          model.capabilities = { input: ["text", "image"], output: ["text"], tools: true };
          model.limit = { context: 200000, output: 16384 };
        });
      }
      for (const id of ids) {
        const adapter = rootChat.get(id) || (/^gpt-[56](?:[.-]|$)/.test(id) ? RESPONSES : CHAT);
        const adaptive = adapter === MESSAGES && isAdaptiveThinkingId(id);
        const kimiReasoning = KIMI_REASONING_MODELS.test(id);
        const deepseekReasoning = DEEPSEEK_REASONING_MODELS.test(id);
        if (editor.get("prism", id)) {
          // Keep user settings, including disabled entries, but repair the adaptive
          // shape a bare-major Claude model needs to accept an effort field.
          if (adaptive) editor.update("prism", id, applyAdaptiveThinking);
          if (kimiReasoning) editor.update("prism", id, applyKimiReasoning);
          if (deepseekReasoning) editor.update("prism", id, applyDeepseekReasoning);
          continue;
        }
        const template = editor.provider.get(adapter === MESSAGES ? "anthropic" : "openai")?.models.get(id);
        editor.update("prism", id, model => {
          model.package = adapter;
          model.name = template?.name || id;
          if (template) {
            model.limit = structuredClone(template.limit);
            model.cost = structuredClone(template.cost);
            model.capabilities = structuredClone(template.capabilities);
          }
          if (adapter === RESPONSES) model.settings = { ...model.settings, reasoningSummary: "detailed" };
          if (adaptive) applyAdaptiveThinking(model);
          if (kimiReasoning) applyKimiReasoning(model);
          if (deepseekReasoning) applyDeepseekReasoning(model);
        });
      }
    });

    const onGatewaysChanged = async () => {
      if (typeof ctx.provider?.reload === "function") await ctx.provider.reload();
      if (typeof ctx.model?.reload === "function") await ctx.model.reload();
    };
    const listeners = (globalThis.__prismGatewayListeners ||= new Set());
    listeners.add(onGatewaysChanged);

    async function readCatalog() {
      const response = await fetch(endpoint, { cache: "no-store", redirect: "error", signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]) });
      if (!response.ok) throw new Error(`Prism catalog returned HTTP ${response.status}`);
      const next = chatCatalog((await response.json()).data);
      if (JSON.stringify(next) !== JSON.stringify(ids)) {
        const old = ids;
        ids = next;
        try { await ctx.model.reload(); } catch (error) { ids = old; throw error; }
        await ctx.storage.set(cacheKey, next);
      }
      return ids;
    }
    function sync() {
      return inFlight ||= readCatalog().finally(() => { inFlight = undefined; });
    }
    await ctx.rpc.register(catalogRpc, { sync });
    void sync().catch(() => {});
    const timer = setInterval(() => void sync().catch(() => {}), 15 * 60000);
    return () => {
      listeners.delete(onGatewaysChanged);
      stop.abort();
      clearInterval(timer);
    };
  },
};
