import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../server/usage.js";

test("Model overrides assign image support and accepted reasoning levels", async t => {
  const catalog = [
    { id: "z/glm-5.4" },
    { id: "z/glm-5.2" },
    { id: "z/glm-5.3-flash" },
    { id: "gemini-4-helium" },
    { id: "claude-opus-4-5" },
    { id: "gpt-3.5-turbo" },
    { id: "gpt-oss-120b", metadata: { attachment: false, modalities: { input: ["text"], output: ["text"] }, reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }] } },
    { id: "gpt-6-astra" },
    { id: "glm-5.4" },
    { id: "blind/claude-opus-5-5", metadata: { name: "Claude Opus 5.5" } },
    { id: "MiniMax-M2.1" },
    { id: "MiniMax-M3.1-Flash" },
    { id: "deepseek-v4.1-flash-1214" },
    { id: "qwen3.8-flash" },
    { id: "qwen4-35b-a3b" },
    { id: "kimi-k3.1-pro" },
    { id: "gpt-oss-20b" },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: catalog }));
  const storage = new Map();
  const models = {};
  const configured = new Map();
  let transform;
  const implementations = {};
  const ctx = {
    model: { transform: async callback => { transform = callback; }, reload: async () => {} },
    rpc: { register: async (definition, implementation) => { implementations[definition.id] = implementation; } },
    command: { transform: async callback => callback({ add: () => {} }) },
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    session: { hook: async () => {} },
  };
  const dispose = await plugin.setup(ctx);
  t.after(dispose);
  await implementations["prism.catalog"].sync();
  transform({
    provider: { get: id => (id === "prism" ? { models: configured } : undefined) },
    list: providerID => (providerID === "prism" ? Object.values(models) : []),
    get: (_providerID, id) => models[id],
    update: (_providerID, id, callback) => callback(models[id] ??= {}),
    remove: (_providerID, id) => { delete models[id]; },
  });

  assert.deepEqual(models["z/glm-5.4"].variants.map(v => v.id), ["low", "high", "max"]);
  assert.ok(models["z/glm-5.4"].capabilities.input.includes("image"), "GLM 5.4 reads images");
  assert.ok(models["z/glm-5.3-flash"].capabilities.input.includes("image"), "GLM 5.3 Flash reads images");
  assert.ok(!models["z/glm-5.2"].capabilities.input.includes("image"), "GLM 5.2 is text-only");
  assert.deepEqual(models["z/glm-5.2"].variants.map(v => v.id), ["low", "high", "max"]);

  const helium = models["gemini-4-helium"];
  assert.equal(helium.name, "Gemini 4 Helium");
  assert.ok(helium.capabilities.input.includes("image"));
  assert.deepEqual(helium.variants.map(v => v.id), ["minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(helium.limit, { context: 1048576, output: 65536 });

  assert.ok(!models["gpt-3.5-turbo"].capabilities.input.includes("image"));
  assert.ok(!models["gpt-oss-120b"].capabilities.input.includes("image"));
  assert.deepEqual(models["gpt-oss-120b"].variants.map(v => v.id), ["low", "medium", "high"]);
  assert.deepEqual(models["gpt-6-astra"].variants.map(v => v.id), ["low", "medium", "high", "xhigh", "max"]);

  assert.equal(models["z/glm-5.4"].name, "z/GLM-5.4", "the z/ prefix stays on alias names");
  assert.equal(models["glm-5.4"].name, "GLM-5.4");
  assert.equal(models["blind/claude-opus-5-5"].name, "blind/Claude Opus 5.5", "the blind/ prefix stays on alias names");
  assert.equal(models["MiniMax-M2.1"].name, "MiniMax M2.1");
  assert.equal(models["MiniMax-M3.1-Flash"].name, "MiniMax M3.1 Flash");
  assert.equal(models["deepseek-v4.1-flash-1214"].name, "DeepSeek V4.1 Flash 1214");
  assert.equal(models["qwen3.8-flash"].name, "Qwen 3.8 Flash");
  assert.equal(models["qwen4-35b-a3b"].name, "Qwen 4 35B A3B");
  assert.equal(models["kimi-k3.1-pro"].name, "Kimi K3.1 Pro");
  assert.equal(models["gpt-oss-20b"].name, "GPT OSS 20B");

  const opus = models["claude-opus-4-5"];
  assert.deepEqual(opus.settings.thinking, { type: "enabled", budgetTokens: 16000 });
  assert.deepEqual(opus.variants.map(v => v.id), ["none", "low", "medium", "high", "max"]);
  assert.deepEqual(opus.variants.find(v => v.id === "none").settings.thinking, { type: "disabled" });
});

test("Existing bare-major Claude models are repaired to adaptive thinking with xhigh", async t => {
  const catalog = ["claude-sonnet-5", "prism/auto"];
  t.mock.method(globalThis, "fetch", async () => Response.json({
    data: [{ id: "claude-sonnet-5", capabilities: { chat_completion: true } }, { id: "prism/auto" }],
  }));
  const storage = new Map([["chat-catalog-v1:http://127.0.0.1:17334/v1/models", catalog]]);
  const models = {
    "claude-sonnet-5": {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      settings: { custom: true },
      capabilities: { reasoning: { supported: true, effort: ["low", "medium", "high"] } },
    },
    "gpt-6.2-astra": { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
    "legacy-configured": { id: "legacy-configured", name: "Legacy" },
  };
  const configured = new Map([["claude-sonnet-5", {}], ["legacy-configured", {}]]);
  let transform;
  let reloads = 0;
  const ctx = {
    model: {
      transform: async callback => { transform = callback; },
      reload: async () => { reloads++; },
    },
    rpc: { register: async () => {} },
    command: { transform: async callback => callback({ add: () => {} }) },
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    session: { hook: async () => {} },
  };
  const dispose = await plugin.setup(ctx);
  t.after(dispose);
  assert.equal(reloads, 0, "an unchanged catalog must not trigger a reload");

  transform({
    provider: { get: id => (id === "prism" ? { models: configured } : undefined) },
    list: providerID => (providerID === "prism" ? Object.values(models) : []),
    get: (_providerID, id) => models[id],
    update: (_providerID, id, callback) => callback(models[id] ??= {}),
    remove: (_providerID, id) => { delete models[id]; },
  });

  assert.equal(models["gpt-6.2-astra"], undefined,
    "a catalog model that disappeared must be removed");
  assert.deepEqual(models["legacy-configured"], { id: "legacy-configured", name: "Legacy" },
    "a model configured by the user must stay");

  const auto = models["prism/auto"];
  assert.ok(auto, "a catalog id that contains a slash must be accepted");
  assert.equal(auto.package, "@opencode/ai/providers/openai-compatible");

  const sonnet = models["claude-sonnet-5"];
  assert.equal(sonnet.settings.custom, true, "existing settings must be preserved");
  assert.deepEqual(sonnet.settings.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(sonnet.compatibility.supportsEffortUpdates, true);
  assert.deepEqual(sonnet.capabilities.reasoning.effort, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(sonnet.variants.map(variant => variant.id), ["low", "medium", "high", "xhigh", "max"]);
});

test("Configured primary prism aliases keep their routing prefixes in display names", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }));
  const storage = new Map();
  let providerTransform;
  const implementations = {};
  const ctx = {
    provider: { transform: async callback => { providerTransform = callback; } },
    model: { transform: async () => {}, reload: async () => {} },
    rpc: { register: async (definition, implementation) => { implementations[definition.id] = implementation; } },
    command: { transform: async callback => callback({ add: () => {} }) },
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    session: { hook: async () => {} },
  };
  const dispose = await plugin.setup(ctx);
  t.after(dispose);

  const models = new Map([
    ["z/glm-5.4", { id: "z/glm-5.4", modelID: "z/glm-5.4", name: "GLM-5.4", capabilities: { input: ["text", "image"] } }],
    ["z/glm-5.2", { id: "z/glm-5.2", modelID: "z/glm-5.2", name: "GLM-5.2", capabilities: { input: ["text"] } }],
    ["blind/claude-opus-5-5", { id: "blind/claude-opus-5-5", modelID: "blind/claude-opus-5-5", name: "Claude Opus 5.5", capabilities: { input: ["text"] } }],
  ]);
  let saved;
  providerTransform({
    get: id => (id === "prism" ? { models } : undefined),
    models: { set: (id, list) => { saved = { id, list }; } },
  });
  assert.equal(saved.id, "prism");
  const byId = new Map(saved.list.map(m => [m.id, m]));
  assert.equal(byId.get("z/glm-5.4").name, "z/GLM-5.4");
  assert.equal(byId.get("z/glm-5.2").name, "z/GLM-5.2");
  assert.equal(byId.get("blind/claude-opus-5-5").name, "blind/Claude Opus 5.5");
});

test("Every chat model the gateway lists reaches the picker and the unused-models catalog", async t => {
  const catalog = [
    { id: "blind/claude-opus-5-5", metadata: { family: "claude-opus", provider: "anthropic", modalities: { input: ["text", "image"], output: ["text"] } } },
    { id: "gpt-6-astra", metadata: { family: "gpt-astra", provider: "openai", tool_call: true, modalities: { input: ["text", "image"], output: ["text"] } } },
    { id: "qwen3.8-27b", context_length: 131072, pricing: { prompt: "0.0000008", completion: "0.000004" } },
    { id: "blind/and/slow/claude-fable-5-2", metadata: { family: "claude-fable", provider: "anthropic", modalities: { input: ["text", "image"], output: ["text"] } } },
    { id: "brand-new-chat", metadata: { modalities: { input: ["text"], output: ["text"] } } },
    { id: "gpt-image-2", metadata: { family: "gpt-image", tool_call: false, modalities: { input: ["text", "image"], output: ["image"] } } },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: catalog }));
  const storage = new Map();
  const models = {};
  const configured = new Map();
  let transform;
  const implementations = {};
  const ctx = {
    model: { transform: async callback => { transform = callback; }, reload: async () => {} },
    rpc: { register: async (definition, implementation) => { implementations[definition.id] = implementation; } },
    command: { transform: async callback => callback({ add: () => {} }) },
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    session: { hook: async () => {} },
  };
  const dispose = await plugin.setup(ctx);
  t.after(dispose);

  const synced = await implementations["prism.catalog"].sync();
  for (const id of ["gpt-6-astra", "qwen3.8-27b", "blind/and/slow/claude-fable-5-2", "brand-new-chat"]) {
    assert.ok(synced.includes(id), `${id} must be available to the panel's unused-models list`);
  }
  assert.ok(!synced.includes("gpt-image-2"), "an image-only model is not a chat model");

  transform({
    provider: { get: id => (id === "prism" ? { models: configured } : undefined) },
    list: providerID => (providerID === "prism" ? Object.values(models) : []),
    get: (_providerID, id) => models[id],
    update: (_providerID, id, callback) => callback(models[id] ??= {}),
    remove: (_providerID, id) => { delete models[id]; },
  });
  assert.equal(models["gpt-6-astra"].package, "@opencode/ai/providers/openai-compatible/responses");
  assert.equal(models["qwen3.8-27b"].package, "@opencode/ai/providers/openai-compatible");
  assert.equal(models["blind/and/slow/claude-fable-5-2"].package, "@opencode/ai/providers/anthropic-compatible");
  assert.equal(models["gpt-image-2"], undefined);
  const opus = models["blind/claude-opus-5-5"];
  assert.deepEqual(opus.settings.thinking, { type: "adaptive", display: "summarized" }, "Claude 5.x keeps adaptive thinking even behind an alias");
  assert.deepEqual(opus.variants.map(variant => variant.id), ["low", "medium", "high", "xhigh", "max"]);
});
