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

async function startLimitsUpstream(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test("limits RPC overlays the gateway's GET /limits figures (429 with error.limit)", async (t) => {
  let calls = 0;
  const upstream = await startLimitsUpstream(t, (req, res) => {
    if (req.url === "/v1/limits") {
      calls += 1;
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "5318",
        "x-ratelimit-limit": "80.0",
        "x-ratelimit-metric": "cost_usd",
        "x-ratelimit-window": "5h",
      });
      res.end(JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Cost limit exceeded: $80.00 per 5h for this API key. Retry in 5318s.",
          limit: { metric: "cost_usd", window: "5h", amount: 80.0, used: 80.23084 },
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  const { impl } = await loadProxyModule(t, { upstream });
  const report = await impl.limits({});
  const five = report.windows.fiveHour;
  assert.equal(report.source, "upstream");
  assert.equal(report.upstream.ok, true);
  assert.equal(five.used.cost, 80.23084, "the gateway's used cost replaces the local estimate");
  assert.equal(five.caps.cost, 80, "the gateway's cap replaces the $40 default");
  assert.equal(five.percent.cost, 100.29, "so the panel shows the real over-limit percentage");
  assert.equal(five.resetInSec, 5318, "the gateway's reset time is used");
  assert.equal(five.exceeded, true);
  const again = await impl.limits({});
  assert.equal(again.windows.fiveHour.used.cost, 80.23084);
  assert.equal(calls, 1, "a second read within the cache window does not hit /limits again");
});

test("limits RPC reads a 200 /limits body and falls back to local figures when it fails", async (t) => {
  let status = 200;
  const upstream = await startLimitsUpstream(t, (req, res) => {
    if (req.url === "/v1/limits") {
      res.writeHead(status, { "content-type": "application/json" });
      if (status === 200) {
        res.end(JSON.stringify({ limits: [{ metric: "cost_usd", window: "5h", amount: 80, used: 20 }] }));
      } else {
        res.end(JSON.stringify({ type: "error", error: { message: "boom" } }));
      }
      return;
    }
    res.writeHead(404).end();
  });
  const { impl } = await loadProxyModule(t, { upstream });
  const ok = await impl.limits({});
  assert.equal(ok.source, "upstream");
  assert.equal(ok.windows.fiveHour.used.cost, 20);
  assert.equal(ok.windows.fiveHour.caps.cost, 80);
  assert.equal(ok.windows.fiveHour.percent.cost, 25);

  // A new gateway URL starts with a fresh cache; its failing /limits must not
  // stop the RPC from answering with the local plan tracker.
  const failing = await startLimitsUpstream(t, (req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { message: "boom" } }));
  });
  status = 500;
  const second = await loadProxyModule(t, { upstream: failing });
  const local = await second.impl.limits({});
  assert.equal(local.source, "local");
  assert.equal(local.upstream.ok, false);
  assert.ok(local.windows.fiveHour.percent.cost != null, "local estimates remain available as a fallback");
});

test("limits RPC reads the gateway's /usage rate_limits list (all windows and metrics)", async (t) => {
  const upstream = await startLimitsUpstream(t, (req, res) => {
    if (req.url === "/v1/usage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        paid: false,
        unlimited: true,
        rate_limits: {
          source: "group",
          limits: [
            { metric: "requests", window: "minute", limit: 80, used: 8, reset_in: 9 },
            { metric: "requests", window: "week", limit: 40000, used: 3582, reset_in: 97449 },
            { metric: "input_tokens", window: "5h", limit: 100000000, used: 914343, reset_in: 249 },
            { metric: "cache_creation_tokens", window: "5h", limit: 120000000, used: 500, reset_in: 249 },
            { metric: "cache_read_tokens", window: "5h", limit: 1200000000, used: 128512, reset_in: 249 },
            { metric: "output_tokens", window: "5h", limit: 24000000, used: 9517, reset_in: 249 },
            { metric: "cost_usd", window: "5h", limit: 80, used: 1.355368, reset_in: 249 },
            { metric: "cost_usd", window: "week", limit: 600, used: 162.357622, reset_in: 97449 },
          ],
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  const { impl } = await loadProxyModule(t, { upstream });
  const report = await impl.limits({});
  assert.equal(report.source, "upstream");
  assert.equal(report.windows.minute.caps.requests, 80);
  assert.equal(report.windows.minute.used.requests, 8);
  assert.equal(report.windows.minute.resetInSec, 9);
  assert.equal(report.windows.fiveHour.caps.input, 100000000);
  assert.equal(report.windows.fiveHour.caps.cacheWrite, 120000000);
  assert.equal(report.windows.fiveHour.used.cacheWrite, 500);
  assert.equal(report.windows.fiveHour.caps.cacheRead, 1200000000);
  assert.equal(report.windows.fiveHour.caps.output, 24000000);
  assert.equal(report.windows.fiveHour.caps.cost, 80);
  assert.equal(report.windows.fiveHour.used.cost, 1.355368);
  assert.equal(report.windows.fiveHour.percent.cost, 1.69);
  assert.equal(report.windows.week.caps.cost, 600, "the gateway's weekly cost cap wins over the $300 default");
  assert.equal(report.windows.week.caps.requests, 40000);
  assert.equal(report.windows.week.used.requests, 3582);
});

test("a completed proxy request refreshes cached plan limits instead of waiting for the TTL", async (t) => {
  let limitsCalls = 0;
  let gatewayUsed = 10;
  const upstream = await startLimitsUpstream(t, (req, res) => {
    if (req.url === "/v1/limits") {
      limitsCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ limits: [{ metric: "cost_usd", window: "5h", amount: 80, used: gatewayUsed }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
        }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  const { impl } = await loadProxyModule(t, { upstream });
  const first = await impl.limits({});
  assert.equal(first.windows.fiveHour.used.cost, 10);
  assert.equal(limitsCalls, 1);

  // A second read immediately is served from the cache.
  const cached = await impl.limits({});
  assert.equal(cached.windows.fiveHour.used.cost, 10);
  assert.equal(limitsCalls, 1);

  // A completed proxy request invalidates that cache.
  const port = globalThis.__prismProxyServer.address().port;
  const reply = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "z/glm-5.4", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(reply.status, 200);
  await reply.text();

  gatewayUsed = 25;
  const after = await impl.limits({});
  assert.equal(after.windows.fiveHour.used.cost, 25, "the next read shows the gateway's updated usage");
  assert.ok(limitsCalls >= 2, "the cache was refreshed by the completed request");
});
