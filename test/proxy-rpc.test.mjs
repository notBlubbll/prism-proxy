import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

// Imports index.js in-process (not spawned), so a fake ctx.rpc.register can
// capture the RPC implementation the plugin registers in setup(). Env vars
// that index.js reads at module load time must be set before the import.
async function loadProxyModule(t, { upstream = "http://127.0.0.1:1/doway/v1" } = {}) {
  const freePort = createServer();
  freePort.listen(0, "127.0.0.1");
  await once(freePort, "listening");
  const { port } = freePort.address();
  await new Promise((resolve) => freePort.close(resolve));

  const dir = await mkdtemp(join(tmpdir(), "prism-rpc-"));
  const entry = join(dir, "proxy.mjs");
  await copyFile(new URL("../index.js", import.meta.url), entry);
  // index.js imports queue-policy.mjs and server/usage.js, so the copy needs
  // its siblings too.
  await copyFile(new URL("../queue-policy.mjs", import.meta.url), join(dir, "queue-policy.mjs"));
  await mkdir(join(dir, "server"), { recursive: true });
  await copyFile(new URL("../server/usage.js", import.meta.url), join(dir, "server", "usage.js"));
  await copyFile(new URL("../server/image-tool.js", import.meta.url), join(dir, "server", "image-tool.js"));
  await copyFile(new URL("../server/gateway-config.js", import.meta.url), join(dir, "server", "gateway-config.js"));
  await copyFile(new URL("../server/auto-router.js", import.meta.url), join(dir, "server", "auto-router.js"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  process.env.PRISM_PROXY_PORT = String(port);
  process.env.PRISM_PROXY_UPSTREAM = upstream;
  process.env.PRISM_PROXY_KEYS_FILE = join(dir, "keys.json");
  process.env.PRISM_PROXY_KEYS = "test-key";

  // The module starts a real listener in setup(); only one may run at a time
  // (startServer reuses globalThis.__prismProxyServer), so close the previous
  // test's before creating this one.
  const prev = globalThis.__prismProxyServer;
  if (prev) try { prev.__prismShutdown?.(); } catch {}

  const mod = await import(pathToFileURL(entry).href);

  // The merged package also runs the catalog/scheduling part in the same setup(),
  // so the fake context needs the surfaces that part touches.
  const impls = {};
  const fakeCtx = {
    options: { usageEndpoint: "http://127.0.0.1:1/usage" }, // never reach the real proxy
    rpc: { register: (def, impl) => { impls[def.id] = impl; return { dispose() {} }; } },
    command: { transform: async () => {} },
    session: { hook: async () => {}, get: async () => undefined, prompt: async () => {} },
    storage: { get: async () => undefined, set: async () => {}, remove: async () => {}, scan: async () => ({ entries: [] }) },
    model: { transform: async () => {}, reload: async () => {} },
  };
  const dispose = await mod.default.setup(fakeCtx);
  const impl = impls["prism.panel"];
  assert.ok(impl, "setup() must register the panel RPC on ctx.rpc");

  t.after(() => {
    try { dispose?.(); } catch {}
    const server = globalThis.__prismProxyServer;
    if (server) try { server.__prismShutdown?.(); } catch {}
  });
  return { mod, impl };
}

test("usage RPC returns the same report GET /usage would", async (t) => {
  const { impl } = await loadProxyModule(t);
  const report = await impl.usage({});
  assert.ok(report.windows, "usage report has a windows field, as GET /usage does");
  assert.ok(report.models, "usage report has a models field, as GET /usage does");
});

test("status RPC returns the proxy's live status", async (t) => {
  const { impl } = await loadProxyModule(t);
  const status = await impl.status({});
  assert.equal(status.proxy, "prism-proxy");
  assert.equal(typeof status.uptimeMs, "number");
});

test("keysList RPC reports the configured key, masked", async (t) => {
  const { impl } = await loadProxyModule(t);
  const keys = await impl.keysList({});
  assert.equal(keys.keys.length, 1);
  assert.ok(keys.keys[0].hint.startsWith("…"), "the real key is never returned by keysList");
});

test("keysUpdate RPC adds a key the same way POST /keys does", async (t) => {
  const { impl } = await loadProxyModule(t);
  const before = await impl.keysList({});
  const after = await impl.keysUpdate({ add: "sk-ant-second-key" });
  assert.equal(after.keys.length, before.keys.length + 1);
});

test("keysUpdate RPC rejects an out-of-range pin the same way POST /keys does", async (t) => {
  const { impl } = await loadProxyModule(t);
  // The implementation throws either an OpenCode declared error (patched with
  // { status, error }) or a plain Error (the fake context has no error helper).
  let caught = null;
  try {
    await impl.keysUpdate({ pin: { session: "ses_x", key: 99 } }, {});
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "an out-of-range pin must be rejected, not accepted");
  const message = caught?.modern?.data?.error || caught?.data?.error || caught?.message || "";
  assert.match(message, /no key 99/);
});

test("ping RPC runs the same ping flow as POST /ping", async (t) => {
  const { impl } = await loadProxyModule(t);
  const result = await impl.ping({ models: ["gpt-6.2-sol"] });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].model, "gpt-6.2-sol");
  assert.equal(result.results[0].ok, false); // nothing listens on 127.0.0.1:1
});

test("there is no keysReveal RPC method", async (t) => {
  const { impl } = await loadProxyModule(t);
  assert.equal(impl.keysReveal, undefined, "key reveal must stay HTTP-only and loopback-restricted");
});

test("keysList RPC output contains no undefined fields (strict JSON schema)", async (t) => {
  const { impl } = await loadProxyModule(t);
  // Seed a live session entry with unset optional fields (heldBy/holdUntil/parentID)
  // — the exact shape that triggered OpenCode's `rpc.invalid_output` 500.
  globalThis.__prismSessionActivity.set("ses_json_check", {
    last: Date.now(), active: 0, requests: 1, model: "claude-sonnet-5",
  });
  const keys = await impl.keysList({});
  const walk = (val, path = "$") => {
    if (val === undefined) assert.fail(`found undefined at ${path}`);
    if (Array.isArray(val)) val.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val)) walk(v, `${path}.${k}`);
    }
  };
  walk(keys);
  assert.ok(keys.sessions.some((s) => s.id === "ses_json_check"));
});

test("series RPC bins a window's requests by time", async (t) => {
  const { impl } = await loadProxyModule(t);
  assert.equal(typeof impl.series, "function", "setup() registers a series method on the panel RPC");
  const store = globalThis.__prismUsage;
  const hour = 3600_000;
  const now = Date.now();
  // Compare against a baseline taken just before seeding, so records left by
  // other tests in this process cannot change the expected per-bin deltas.
  const base = await impl.series({ window: "24h", bins: 4 });
  const rec = (at, m, i, o) => ({ t: at, m, k: 0, i, o, r: 0, c: 0, ms: 1000, ttft: 100, gm: 0, sr: 0 });
  const seeded = [
    rec(now - 23 * hour, "z/glm-5.4", 1000, 100),
    rec(now - 20 * hour, "z/glm-5.4", 3000, 300),
    rec(now - 10 * hour, "claude-opus-4-5", 5000, 500),
    rec(now - 1 * hour, "gpt-6-sol", 400, 40),
  ];
  store.records.push(...seeded);
  t.after(() => { store.records = store.records.filter((r) => !seeded.includes(r)); });

  const out = await impl.series({ window: "24h", bins: 4 });
  const delta = (i, key) => +(out.bins[i][key] - base.bins[i][key]).toFixed(6);
  assert.equal(out.window, "24h");
  assert.equal(out.bins.length, 4);
  assert.deepEqual([0, 1, 2, 3].map((i) => delta(i, "requests")), [2, 0, 1, 1], "requests land in the bin their timestamp falls in");
  assert.deepEqual([0, 1, 2, 3].map((i) => delta(i, "tokens")), [4400, 0, 5500, 440], "tokens are input + output");
  assert.equal(delta(2, "cost"), 0.0375, "cost uses the same per-record pricing as the usage report");
  assert.equal(out.bins[0].model, "z/glm-5.4", "a bin names its token-dominant model");
  assert.equal(out.bins[2].model, "claude-opus-4-5");
  assert.equal(out.bins[3].model, "gpt-6-sol");
  assert.equal(await impl.series({ window: "nope" }), null, "an unknown window yields null instead of throwing");
});
