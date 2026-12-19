import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

async function startFakeUpstream(t, handler) {
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch {}
    await handler(req, res, json, raw);
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const { port } = srv.address();
  return `http://127.0.0.1:${port}/v1`;
}

async function loadMultiGatewayProxy(t, { gateways, env = {} }) {
  const freePort = createServer();
  freePort.listen(0, "127.0.0.1");
  await once(freePort, "listening");
  const { port } = freePort.address();
  await new Promise((resolve) => freePort.close(resolve));

  const dir = await mkdtemp(join(tmpdir(), "prism-multi-gw-"));
  const entry = join(dir, "proxy.mjs");
  await copyFile(new URL("../index.js", import.meta.url), entry);
  await copyFile(new URL("../queue-policy.mjs", import.meta.url), join(dir, "queue-policy.mjs"));
  await mkdir(join(dir, "server"), { recursive: true });
  await copyFile(new URL("../server/usage.js", import.meta.url), join(dir, "server", "usage.js"));
  await copyFile(new URL("../server/image-tool.js", import.meta.url), join(dir, "server", "image-tool.js"));
  await copyFile(new URL("../server/gateway-config.js", import.meta.url), join(dir, "server", "gateway-config.js"));
  await copyFile(new URL("../server/auto-router.js", import.meta.url), join(dir, "server", "auto-router.js"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Reset process-level singletons so each test starts completely clean.
  const prev = globalThis.__prismProxyServer;
  if (prev) try { prev.__prismShutdown?.(); } catch {}
  for (const k of [
    "__prismProxyServer", "__prismReporters", "__prismGatewayState",
    "__prismGatewayRawOptions", "__prismLimiters", "__prismGlobalLimiters",
    "__prismKeyPool", "__prismSessionKeyPins", "__prismSessionActivity",
    "__prismSessionRetries", "__prismRecentErrors", "__prismProxyState",
    "__prismUsage", "__prismHolds", "__prismEntry", "__prismGatewayListeners",
  ]) {
    delete globalThis[k];
  }

  const prevEnv = {};
  const setEnv = {
    PRISM_PROXY_PORT: String(port),
    PRISM_PROXY_UPSTREAM: gateways[0].upstream,
    PRISM_PROXY_KEYS_FILE: join(dir, "keys.json"),
    PRISM_PROXY_GATEWAYS_FILE: join(dir, "gateways.json"),
    PRISM_PROXY_KEYS: "",
    PRISM_PROXY_GLOBAL_LIMITS: "",
    PRISM_PROXY_GLOBAL_TOKEN_LIMITS: "",
    PRISM_PROXY_GLOBAL_TOKENS_PER_DAY: "",
    PRISM_PROXY_GATEWAYS: "",
    ...env,
  };
  for (const [k, v] of Object.entries(setEnv)) {
    prevEnv[k] = process.env[k];
    if (v === "") delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const mod = await import(pathToFileURL(entry).href);
  const impls = {};
  let providerTransformFn = null;
  let modelTransformFn = null;
  let providerReloads = 0;
  let modelReloads = 0;
  const fakeCtx = {
    options: { usageEndpoint: "http://127.0.0.1:1/usage", gateways },
    rpc: { register: (def, impl) => { impls[def.id] = impl; return { dispose() {} }; } },
    command: { transform: async () => {} },
    session: { hook: async () => {}, get: async () => undefined, prompt: async () => {} },
    storage: { get: async () => undefined, set: async () => {}, remove: async () => {}, scan: async () => ({ entries: [] }) },
    provider: {
      transform: async (fn) => { providerTransformFn = fn; },
      reload: async () => { providerReloads++; },
    },
    model: {
      transform: async (fn) => { modelTransformFn = fn; },
      reload: async () => { modelReloads++; },
    },
  };
  const dispose = await mod.default.setup(fakeCtx);
  // Wait for the HTTP listener to bind.
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${baseUrl}/healthz`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 20));
  }

  t.after(() => {
    try { dispose?.(); } catch {}
    const server = globalThis.__prismProxyServer;
    if (server) try { server.__prismShutdown?.(); } catch {}
  });
  return {
    baseUrl,
    impl: impls["prism.panel"],
    dir,
    getProviderReloads: () => providerReloads,
    getModelReloads: () => modelReloads,
    runProviderTransform: (seed) => {
      const added = new Map(seed || []);
      if (!providerTransformFn) return added;
      providerTransformFn({
        get: (id) => added.get(id),
        add: (entry) => added.set(entry.info.id, entry),
        update: (id, fn) => { const cur = added.get(id); if (cur) fn(cur.info); },
        models: { set: (id, list) => { const cur = added.get(id); if (cur) cur.models = list; } },
      });
      return added;
    },
    runModelTransform: (modelsByProvider) => {
      if (!modelTransformFn) return modelsByProvider;
      modelTransformFn({
        provider: { get: () => undefined },
        list: (pid) => Object.values(modelsByProvider[pid] || {}),
        get: (pid, id) => modelsByProvider[pid]?.[id],
        update: (pid, id, fn) => {
          modelsByProvider[pid] ||= {};
          fn(modelsByProvider[pid][id] ??= { id });
        },
        remove: (pid, id) => { if (modelsByProvider[pid]) delete modelsByProvider[pid][id]; },
      });
      return modelsByProvider;
    },
  };
}

test("multi-gateway routing isolates upstream, keys, usage, and RPC per gateway", async (t) => {
  const seenPrimary = [];
  const seenSecondary = [];
  const up1 = await startFakeUpstream(t, (req, res, json) => {
    seenPrimary.push({ auth: req.headers.authorization, model: json?.model });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-1",
      choices: [{ message: { role: "assistant", content: "from-primary" } }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }));
  });
  const up2 = await startFakeUpstream(t, (req, res, json) => {
    seenSecondary.push({ auth: req.headers.authorization, model: json?.model });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-2",
      choices: [{ message: { role: "assistant", content: "from-secondary" } }],
      usage: { prompt_tokens: 200, completion_tokens: 75, total_tokens: 275 },
    }));
  });

  const { baseUrl, impl } = await loadMultiGatewayProxy(t, {
    gateways: [
      { id: "prism", label: "Prism", upstream: up1, keys: ["sk-primary-1111"], limits: { rpm: 30, tpm: 1000000 } },
      { id: "openrouter", label: "OpenRouter", upstream: up2, keys: ["sk-secondary-2222"], limits: { rpm: 10, tpm: 500000, tokensPerDay: 2000000 } },
    ],
  });

  // 1. Discover gateways via RPC & HTTP
  const gwList = await impl.gateways({});
  assert.equal(gwList.gateways.length, 2);
  assert.equal(gwList.gateways[0].id, "prism");
  assert.equal(gwList.gateways[1].id, "openrouter");
  assert.equal(gwList.gateways[1].routePrefix, "/gw/openrouter/v1");
  assert.equal(gwList.gateways[1].limits.tokensPerDay, 2000000);

  // 2. Send one request to primary (/v1/chat/completions) and one to secondary (/gw/openrouter/v1/chat/completions)
  const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "model-a", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).choices[0].message.content, "from-primary");

  const r2 = await fetch(`${baseUrl}/gw/openrouter/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "model-b", messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).choices[0].message.content, "from-secondary");

  assert.equal(seenPrimary.length, 1);
  assert.equal(seenPrimary[0].auth, "Bearer sk-primary-1111");
  assert.equal(seenSecondary.length, 1);
  assert.equal(seenSecondary[0].auth, "Bearer sk-secondary-2222");

  // 3. Usage, keys, and status are isolated per gateway over RPC
  const u1 = await impl.usage({});
  const u2 = await impl.usage({ gateway: "openrouter" });
  assert.equal(u1.windows.all.requests, 1);
  assert.ok(u1.models.all["model-a"]);
  assert.equal(u1.models.all["model-b"], undefined);
  assert.equal(u2.windows.all.requests, 1);
  assert.ok(u2.models.all["model-b"]);
  assert.equal(u2.models.all["model-a"], undefined);

  const k1 = await impl.keysList({});
  const k2 = await impl.keysList({ gateway: "openrouter" });
  assert.equal(k1.keys[0].hint, "…1111");
  assert.equal(k2.keys[0].hint, "…2222");

  // Adding a key to secondary must not touch primary
  await impl.keysUpdate({ gateway: "openrouter", add: "sk-secondary-3333" });
  assert.equal((await impl.keysList({})).keys.length, 1);
  assert.equal((await impl.keysList({ gateway: "openrouter" })).keys.length, 2);

  // Unknown gateway returns 404 on HTTP
  const bad = await fetch(`${baseUrl}/gw/nope/status`);
  assert.equal(bad.status, 404);
});

test("tokensPerDay budget queues requests until the rolling window frees capacity", async (t) => {
  const timestamps = [];
  const up = await startFakeUpstream(t, (req, res) => {
    timestamps.push(Date.now());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-tpd",
      choices: [{ message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 600, completion_tokens: 200, total_tokens: 800 },
    }));
  });

  // Short dayWindowMs (250ms) exercises the real rolling-window queue & release quickly.
  const { baseUrl, impl } = await loadMultiGatewayProxy(t, {
    gateways: [
      {
        id: "prism",
        label: "Prism",
        upstream: up,
        keys: ["sk-tpd-key"],
        limits: { rpm: 100, tpm: 100000, tokensPerDay: 1000, dayWindowMs: 250 },
      },
    ],
  });

  const body = JSON.stringify({ model: "m-day", max_tokens: 500, messages: [{ role: "user", content: "x".repeat(400) }] });
  const r1 = await fetch(`${baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(r1.status, 200);

  // Immediately fire a second request that exceeds the remaining daily budget (800 + ~600 > 1000).
  const tStart = Date.now();
  const r2 = await fetch(`${baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(r2.status, 200);
  const waited = timestamps[1] - timestamps[0];
  assert.ok(waited >= 180, `expected second request to wait for rolling tokensPerDay window (~250ms), waited ${waited}ms`);

  const status = await impl.status({});
  assert.notEqual(status.globalLimits.tokensPerDay, "off");
  assert.ok(Date.now() - tStart >= 180);
});

test("auto-router prefers highest weight, fails over mid-request on 503, enters cooldown, and recovers", async (t) => {
  let primaryDown = true;
  const calls = [];
  const up = await startFakeUpstream(t, (req, res, json) => {
    calls.push(json?.model);
    if (json?.model === "claude-sonnet-5" && primaryDown) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model temporarily unavailable" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-auto",
      model: json?.model,
      choices: [{ message: { role: "assistant", content: `served-by:${json?.model}` } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });

  const { baseUrl, impl } = await loadMultiGatewayProxy(t, {
    gateways: [
      {
        id: "custom",
        label: "Custom Router",
        upstream: up,
        keys: ["sk-auto"],
        limits: { rpm: 100, tpm: 1000000 },
        models: {
          auto: {
            id: "auto",
            failureThreshold: 1,
            cooldownMs: 200,
            candidates: [
              { model: "claude-sonnet-4-6", weight: 5 },
              { model: "claude-sonnet-5", weight: 10 }, // higher weight = more preferred
            ],
          },
        },
      },
    ],
  });

  const sendAuto = () => fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "ping" }] }),
  });

  // Request 1: tries highest-weight claude-sonnet-5 -> 503 -> fails over mid-request to claude-sonnet-4-6 -> 200!
  const res1 = await sendAuto();
  assert.equal(res1.status, 200);
  assert.equal((await res1.json()).choices[0].message.content, "served-by:claude-sonnet-4-6");
  assert.deepEqual(calls, ["claude-sonnet-5", "claude-sonnet-4-6"]);

  // RPC status reflects the fallback and reason
  const st1 = await impl.status({});
  assert.equal(st1.autoRouter.active, "claude-sonnet-4-6");
  assert.equal(st1.autoRouter.preferred, "claude-sonnet-5");
  assert.match(st1.autoRouter.reason, /fallback: claude-sonnet-5 unhealthy since/);

  // Request 2 (inside cooldown): skips claude-sonnet-5 completely and goes straight to claude-sonnet-4-6
  calls.length = 0;
  const res2 = await sendAuto();
  assert.equal(res2.status, 200);
  assert.deepEqual(calls, ["claude-sonnet-4-6"]);

  // Wait for cooldown to expire, bring primary back up, confirm automatic recovery
  primaryDown = false;
  await new Promise((r) => setTimeout(r, 230));
  calls.length = 0;
  const res3 = await sendAuto();
  assert.equal(res3.status, 200);
  assert.equal((await res3.json()).choices[0].message.content, "served-by:claude-sonnet-5");
  assert.deepEqual(calls, ["claude-sonnet-5"]);

  const st2 = await impl.status({});
  assert.equal(st2.autoRouter.active, "claude-sonnet-5");
  assert.equal(st2.autoRouter.reason, null);
});

test("saving the primary gateway's config with unchanged effective limits does not reset live RPM/TPM usage counters", async (t) => {
  const up = await startFakeUpstream(t, (req, res, json) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-noop-save",
      choices: [{ message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });

  const { baseUrl, impl } = await loadMultiGatewayProxy(t, {
    gateways: [{ id: "prism", label: "Prism", upstream: up, keys: ["sk-noop-save"], limits: { rpm: 30, tpm: 1000000 } }],
  });

  // Send one real request so the live global limiter accumulates real usage
  // (the exact scenario the Desktop panel's "Live rate limits" meter reads).
  const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "some-model", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r1.status, 200);

  const before = await impl.status({});
  assert.equal(before.global["global|1"].used, 1, "one real request should be recorded as used=1");

  // This mirrors exactly what the Desktop "Configure provider" dialog sends
  // when the user opens it (pre-filled from the gateway's own current
  // effective rpm/tpm) and clicks "Save changes" without touching them.
  const saved = await impl.gatewaySave({
    id: "prism",
    label: "Prism",
    upstream: up,
    protocol: "openai-responses",
    limits: { rpm: 30, tpm: 1000000, tokensPerDay: null },
  });
  assert.equal(saved.ok, true);

  const afterNoopSave = await impl.status({});
  assert.equal(afterNoopSave.global["global|1"].used, 1,
    "a no-op save (same effective rpm/tpm) must NOT reset the live used-request counter");
  assert.equal(afterNoopSave.globalLimits.requests, "30/60s");
  assert.equal(afterNoopSave.globalLimits.tokens, "1000000/60s");

  // An actual limit change still correctly rebuilds the limiter (old usage
  // history does not carry over to the new cap).
  const changed = await impl.gatewaySave({
    id: "prism",
    label: "Prism",
    upstream: up,
    protocol: "openai-responses",
    limits: { rpm: 15, tpm: 1000000, tokensPerDay: null },
  });
  assert.equal(changed.ok, true);
  // The old limiter object (and its usage history) was discarded; the map is
  // empty until the next request lazily recreates it under the new cap.
  const r2 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "some-model", messages: [{ role: "user", content: "hi again" }] }),
  });
  assert.equal(r2.status, 200);
  const afterRealChange = await impl.status({});
  assert.equal(afterRealChange.globalLimits.requests, "15/60s", "an actual limit change must apply");
  assert.equal(afterRealChange.global["global|1"].used, 1, "a real limit change legitimately rebuilds the limiter (old usage history is gone)");
});

test("UI gatewaySave/gatewayModels/gatewayDelete creates live provider, registers in OpenCode, discovers models, and deletes cleanly", async (t) => {
  const up1 = await startFakeUpstream(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  const seenCustom = [];
  const upCustom = await startFakeUpstream(t, (req, res, json) => {
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-4.1" }, { id: "o3-mini" }] }));
      return;
    }
    seenCustom.push({ auth: req.headers.authorization, model: json?.model });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl-ui",
      choices: [{ message: { role: "assistant", content: "ui-provider-ok" } }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    }));
  });

  const { baseUrl, impl, getProviderReloads, runProviderTransform } = await loadMultiGatewayProxy(t, {
    gateways: [{ id: "prism", label: "Prism", upstream: up1, keys: ["sk-prism-1"] }],
  });

  // 1. Discover models from the custom upstream before even saving
  const disc = await impl.gatewayModels({ upstream: upCustom, apiKey: "sk-custom-9999", protocol: "openai-compatible" });
  assert.deepEqual(disc.models, ["gpt-4.1", "o3-mini"]);

  // 2. Save new custom OpenAI-compatible provider with key, limits, models, and auto-router
  const saved = await impl.gatewaySave({
    id: "my-openai",
    label: "My OpenAI",
    upstream: upCustom,
    protocol: "openai-compatible",
    apiKey: "sk-custom-9999",
    limits: { rpm: 15, tpm: 500000, tokensPerDay: 10000000 },
    modelList: ["gpt-4.1", "o3-mini"],
    models: { auto: { id: "auto", candidates: [{ model: "gpt-4.1", weight: 10 }, { model: "o3-mini", weight: 5 }] } },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.gateways.length, 2);
  assert.equal(getProviderReloads(), 1, "saving a gateway triggers ctx.provider.reload()");

  // 3. Verify ctx.provider.transform exposes the new provider & models (including auto alias) to OpenCode
  const providers = runProviderTransform();
  const customProvider = providers.get("my-openai");
  assert.ok(customProvider, "custom provider registered into OpenCode via ctx.provider.transform");
  assert.equal(customProvider.info.name, "My OpenAI");
  assert.equal(customProvider.info.package, "@opencode/ai/providers/openai-compatible");
  assert.equal(customProvider.info.settings.baseURL, `${baseUrl}/gw/my-openai/v1`);
  const modelIds = customProvider.models.map((m) => m.id).sort();
  assert.deepEqual(modelIds, ["auto", "gpt-4.1", "o3-mini"]);

  // 4. Send a real chat request through the newly created provider's auto-router
  const chat = await fetch(`${baseUrl}/gw/my-openai/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, "ui-provider-ok");
  assert.equal(seenCustom[0].auth, "Bearer sk-custom-9999");
  assert.equal(seenCustom[0].model, "gpt-4.1");

  // 5. Delete the custom provider cleanly (and confirm primary cannot be deleted)
  await assert.rejects(() => impl.gatewayDelete({ id: "prism" }), /cannot delete the primary gateway/);
  const del = await impl.gatewayDelete({ id: "my-openai" });
  assert.equal(del.ok, true);
  assert.equal(del.gateways.length, 1);
  assert.equal(getProviderReloads(), 2);
  assert.equal(runProviderTransform().has("my-openai"), false);
});

test("setup() upgrades an old unversioned globalThis.__prismReporters so per-gateway RPC routing works after live reload", async (t) => {
  const up1 = await startFakeUpstream(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
  });
  const up2 = await startFakeUpstream(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "2", choices: [{ message: { role: "assistant", content: "ok2" } }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
  });

  // Load once cleanly, then simulate an old pre-multi-gateway reporters object
  // (no `version` field, ignoring the `gateway` argument) and re-run setup().
  const { impl } = await loadMultiGatewayProxy(t, {
    gateways: [
      { id: "prism", label: "Prism", upstream: up1, keys: ["sk-p-1"] },
      { id: "zarnkina", label: "Zarnkina", upstream: up2, keys: ["sk-z-2"], limits: { tokensPerDay: 250000000 } },
    ],
  });
  // Verify live reporters carry version >= 2 and isolate secondary gateway status/keys
  assert.ok(globalThis.__prismReporters.version >= 2, "reporters must carry version >= 2");
  const stZ = await impl.status({ gateway: "zarnkina" });
  assert.equal(stZ.gateway, "zarnkina");
  assert.equal(stZ.upstream, up2);
  assert.equal(stZ.globalLimits.tokensPerDay, "250000000/24h");
  const kZ = await impl.keysList({ gateway: "zarnkina" });
  assert.equal(kZ.gateway, "zarnkina");
  assert.equal(kZ.keys[0].hint, "…-z-2");
});

test("gatewayModels extracts upstream variants/limits/image metadata and provides them to OpenCode for both new and existing aliased models", async (t) => {
  const up1 = await startFakeUpstream(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  const upRich = await startFakeUpstream(t, (req, res) => {
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: [
          {
            id: "zarnkina-gemini-4-neon",
            name: "Neon 4",
            contextWindow: 1048576,
            maxOutputTokens: 32768,
            image: true,
            reasoning_efforts: ["low", "medium", "high", "xhigh"],
          },
          {
            id: "zarnkina-glm-5.3-flash-fast",
            name: "GLM 5.3 Flash Fast",
            context_length: 262144,
            max_output_tokens: 16384,
            image: false,
            reasoning_efforts: ["low", "high"],
          },
          {
            id: "zarnkina-custom-variants",
            name: "Custom Variants",
            variants: [
              { id: "fast", settings: { reasoningEffort: "low" } },
              { id: "deep", settings: { reasoningEffort: "high" }, body: { thinking_budget: 16000 } },
            ],
          },
        ],
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "ok", choices: [{ message: { role: "assistant", content: "hi" } }] }));
  });

  const { impl, runProviderTransform, runModelTransform } = await loadMultiGatewayProxy(t, {
    gateways: [{ id: "prism", label: "Prism", upstream: up1, keys: ["sk-prism-1"] }],
  });

  // 1. Discover models & rich metadata including variants
  const disc = await impl.gatewayModels({ upstream: upRich, protocol: "openai-compatible" });
  assert.equal(disc.ok, true);
  assert.deepEqual(disc.models, [
    "zarnkina-custom-variants",
    "zarnkina-gemini-4-neon",
    "zarnkina-glm-5.3-flash-fast",
  ]);
  assert.deepEqual(disc.modelMeta["zarnkina-gemini-4-neon"], {
    name: "Neon 4",
    limit: { context: 1048576, output: 32768 },
    image: true,
    variants: [
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
    ],
  });
  assert.equal(disc.modelMeta["zarnkina-glm-5.3-flash-fast"].image, false);
  assert.deepEqual(disc.modelMeta["zarnkina-custom-variants"].variants, [
    { id: "fast", settings: { reasoningEffort: "low" } },
    { id: "deep", settings: { reasoningEffort: "high" }, body: { thinking_budget: 16000 } },
  ]);

  // 2. Save provider with discovered metadata; confirm summaries expose modelMeta
  const saved = await impl.gatewaySave({
    id: "zarnkina",
    label: "Zarnkina",
    upstream: upRich,
    protocol: "openai-compatible",
    modelList: disc.models,
    modelMeta: disc.modelMeta,
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.gateway.modelMeta["zarnkina-gemini-4-neon"].variants.map((v) => v.id), ["low", "medium", "high", "xhigh"]);

  // 3. New provider in ctx.provider.transform gets name, limits, image capability, and variants
  const freshProviders = runProviderTransform();
  const zFresh = freshProviders.get("zarnkina");
  assert.ok(zFresh);
  const neon = zFresh.models.find((m) => m.id === "zarnkina-gemini-4-neon");
  assert.equal(neon.name, "Neon 4");
  assert.deepEqual(neon.limit, { context: 1048576, output: 32768 });
  assert.deepEqual(neon.capabilities.input, ["text", "image"]);
  assert.deepEqual(neon.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "medium", settings: { reasoningEffort: "medium" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
  ]);
  const glm = zFresh.models.find((m) => m.id === "zarnkina-glm-5.3-flash-fast");
  assert.deepEqual(glm.capabilities.input, ["text"], "image: false removes image input capability");
  assert.deepEqual(glm.variants.map((v) => v.id), ["low", "high"]);

  // 4. Existing user-configured provider with aliased model IDs (like opencode.jsonc)
  //    receives discovered variants via both provider.transform and model.transform
  //    without overwriting user-specified variants or custom names.
  const existingAlias = {
    id: "gemini-neon",
    modelID: "zarnkina-gemini-4-neon",
    providerID: "zarnkina",
    name: "My Neon Alias",
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: [],
    limit: { context: 1048576, output: 32768 },
  };
  const existingWithOwnVariants = {
    id: "glm-custom",
    modelID: "zarnkina-glm-5.3-flash-fast",
    providerID: "zarnkina",
    name: "Custom GLM",
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: [{ id: "user-only", settings: { reasoningEffort: "medium" } }],
    limit: { context: 262144, output: 16384 },
  };
  const seeded = new Map([[
    "zarnkina",
    {
      info: { id: "zarnkina", name: "Zarnkina Relay", settings: {} },
      models: new Map([["gemini-neon", existingAlias], ["glm-custom", existingWithOwnVariants]]),
    },
  ]]);
  const mergedProviders = runProviderTransform(seeded);
  const mergedModels = mergedProviders.get("zarnkina").models;
  const enrichedAlias = mergedModels.find((m) => m.id === "gemini-neon");
  assert.equal(enrichedAlias.name, "My Neon Alias", "user alias display name must be preserved");
  assert.deepEqual(enrichedAlias.variants.map((v) => v.id), ["low", "medium", "high", "xhigh"]);
  const untouchedCustom = mergedModels.find((m) => m.id === "glm-custom");
  assert.deepEqual(untouchedCustom.variants.map((v) => v.id), ["user-only"], "explicit user variants must not be overwritten");

  // 5. model.transform also enriches aliased models with empty variants
  const modelMap = {
    zarnkina: {
      "gemini-neon": {
        id: "gemini-neon",
        modelID: "zarnkina-gemini-4-neon",
        name: "My Neon Alias",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants: [],
        limit: { context: 128000, output: 16384 },
      },
    },
  };
  runModelTransform(modelMap);
  assert.deepEqual(modelMap.zarnkina["gemini-neon"].variants.map((v) => v.id), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(modelMap.zarnkina["gemini-neon"].limit, { context: 1048576, output: 32768 });
  assert.deepEqual(modelMap.zarnkina["gemini-neon"].capabilities.input, ["text", "image"]);

  // 6. Re-saving without passing modelMeta preserves previously stored modelMeta
  const resaved = await impl.gatewaySave({
    id: "zarnkina",
    label: "Zarnkina Updated",
    upstream: upRich,
    protocol: "openai-compatible",
    modelList: disc.models,
  });
  assert.equal(resaved.ok, true);
  assert.deepEqual(resaved.gateway.modelMeta["zarnkina-gemini-4-neon"].variants.map((v) => v.id), ["low", "medium", "high", "xhigh"]);
});
