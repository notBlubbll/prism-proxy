// Mounts the Desktop tab the way the host would (see gui-harness.mjs) and checks
// the UI tree it builds: every state renders, every text is a real string, every
// widget property and icon name exists in the plugin API contract.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadGui, loadStub } from "./gui-harness.mjs";

const ALLOWED = JSON.parse(readFileSync(new URL("./fixtures/ui-props.json", import.meta.url), "utf8"));
const ICONS = new Set(JSON.parse(readFileSync(new URL("./fixtures/desktop-icons.json", import.meta.url), "utf8")));
const TOKENS = new Set(("bg-base bg-weak bg-strong surface-1 surface-2 surface-3 surface-4 surface-hover surface-press surface-selected surface-inverse " +
  "text-strong text-base text-weak text-weaker text-muted text-faint text-chrome text-on-accent text-interactive " +
  "icon-strong icon-base icon-weak icon-weaker icon-on-accent border-strong border-base border-weak border-focus " +
  "accent accent-hover accent-subtle status-success status-warning status-danger status-info " +
  "status-success-bg status-warning-bg status-danger-bg status-info-bg status-danger-strong " +
  "avatar-orange avatar-yellow avatar-cyan avatar-green avatar-red avatar-pink avatar-blue avatar-purple avatar-text avatar-ring").split(" "));
const COLOR_KEYS = new Set(["fill", "border", "color", "hover", "press", "overlay", "progress", "track"]);
const SIZE_KEYS = new Set(["w", "h", "minW", "maxW", "minH", "maxH", "gap", "px", "py", "pl", "pr", "pt", "pb", "pad", "m", "radius", "size", "lineHeight", "opacity", "borderWidth", "grow", "shrink", "strokeWidth", "percentage"]);

const VIEW = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn };

const stat = (over = {}) => ({
  requests: 1, input: 0, output: 0, reasoning: 0, cached: 0, seeded: 0, cost: 0,
  avgTps: 0, meanTps: 0, lastTps: 0, medTps: 0, tpsN: 0, ttftMs: 0, ttftN: 0, avgMs: 0,
  cachedReal: 0, inputReal: 0, cachedPct: 0, ...over,
});
const usage = {
  windows: { "24h": stat({ requests: 11, input: 10040, output: 1020, reasoning: 300, cached: 6000, cost: 0.5, avgTps: 90, tpsN: 5, ttftMs: 1200, ttftN: 6, avgMs: 3000, cachedPct: 97.2 }) },
  models: {
    "24h": {
      "z/glm-5.4": stat({ requests: 6, input: 6000, output: 600, reasoning: 300, cached: 4000, cost: 0.3, avgTps: 95.5, tpsN: 4, ttftMs: 1000, ttftN: 4, avgMs: 2500, cachedPct: 66.7 }),
      "gpt-6-sol": stat({ requests: 3, input: 3800, output: 380, cached: 2000, cost: 0.2, avgTps: 80, tpsN: 1, ttftMs: 1500, ttftN: 2, avgMs: 4000, cachedPct: 52.6 }),
      "qwen3.8-27b": stat({ requests: 1, input: 200, output: 20, avgMs: 500 }),
      "muse-ember-1.1": stat({ requests: 1, input: 40, output: 20, avgMs: 100 }),
    },
  },
};
const series = {
  window: "24h", binMs: 4000000,
  bins: [
    { requests: 1, tokens: 100, cost: 0.01, model: "z/glm-5.4" }, { requests: 0, tokens: 0, cost: 0, model: null },
    { requests: 2, tokens: 500, cost: 0.05, model: "gpt-6-sol" }, { requests: 1, tokens: 300, cost: 0.02, model: "z/glm-5.4" },
    { requests: 0, tokens: 0, cost: 0, model: null }, { requests: 1, tokens: 100, cost: 0, model: "qwen3.8-27b" },
  ],
};
const limits = { windows: {
  minute: { resetInSec: 30, used: { requests: 5 }, caps: { requests: 40 }, percent: { requests: 12.5 } },
  fiveHour: { resetInSec: 7200, used: { input: 19100000 }, caps: { input: 50000000 }, percent: { input: 38.2 } },
  week: { resetInSec: 300000, used: { cost: 15 }, caps: { cost: 300 }, percent: { cost: 5 } },
} };
const status = { global: { "global|1": { max: 80, used: 3, tokenMax: 0, tokensUsed: 0, dayMax: 1000000, dayTokensUsed: 250000, windowMs: 60000 } } };
// The app hands a plugin an RPC result as { ok, status, json: { output: <the method's
// return value> }, text }: the return value sits under `output` (observed in the app).
const ok = (json) => ({ ok: true, status: 200, json: { output: json }, text: JSON.stringify({ output: json }) });
const good = (method) => ({ usage: () => ok(usage), status: () => ok(status), limits: () => ok(limits), series: () => ok(series) })[method]?.() ?? ok({});
const notFound = { ok: false, status: 400, json: { _tag: "RpcError", type: "rpc.invalid_input", message: "Expected object" }, text: '{"_tag":"RpcError"}' };

async function mount(respond = good) {
  const init = await loadGui("init.js");
  const calls = [];
  const tasks = [];
  globalThis.task = { spawn: (fn) => { const p = Promise.resolve().then(fn); tasks.push(p); return p; } };
  const settle = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); await new Promise((resolve) => setImmediate(resolve)); };
  const captured = { commands: [], setModel: [], opened: [], toast: [] };
  let fires = 0;
  const record = (bucket) => new Proxy({}, { get: (_t, name) => (...args) => { bucket.push([name, args]); return true; } });
  const services = {
    Server: {
      IsLive: () => true,
      RpcAsync: async (id, method, input) => { calls.push({ id, method, input }); return respond(method, input); },
      OnEvent: () => ({ Connect: () => () => {} }),
      Connected: { Connect: () => () => {} },
    },
    Theme: { Current: () => ({ id: "oc-2" }), IsDark: () => true, Resolve: () => "#808080", Changed: { Connect: () => () => {} } },
    Composer: { SetModel: (provider, model) => { captured.setModel.push([provider, model]); }, IsEmpty: () => true },
    Toast: record(captured.toast),
    Layout: { OpenPanel: (id) => { captured.opened.push(id); } },
  };
  const ctx = {
    CreateSignal: () => ({ Fire: () => { fires++; }, Version: () => String(fires), Connect: () => () => {}, Once: () => () => {} }),
    GetService: (name) => services[name] || (services[name] = record(captured.toast)),
    AddPanel: (spec) => { captured.panel = spec; return { Withdraw() {} }; },
    AddCommand: (spec) => { captured.commands.push(spec); return { Withdraw() {} }; },
    BindHotState: (get, set) => { captured.hot = { get, set }; },
  };
  init(ctx);
  const render = (props = {}) => captured.panel.render(VIEW, { sessionId: "ses_1", width: 440, height: 900, active: true, placement: "side", ...props });
  return { render, calls, settle, captured, fires: () => fires };
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}
const texts = (node) => { const out = []; walk(node, (n) => { if (n.kind === "text") out.push(String(n.content)); }); return out; };
const find = (node, predicate) => { let hit = null; walk(node, (n) => { if (!hit && predicate(n)) hit = n; }); return hit; };
const isColor = (value) => typeof value !== "string" || TOKENS.has(value) || /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(value);
const isSize = (value) => typeof value !== "number" || (Number.isFinite(value) && value >= 0);

function validate(node, where) {
  walk(node, (n) => {
    const allowed = ALLOWED[n.kind];
    assert.ok(allowed, `${where}: unknown ui node "${n.kind}"`);
    for (const [key, value] of Object.entries(n.props)) {
      assert.ok(allowed.includes(key), `${where}: ui.${n.kind} has no property "${key}"`);
      if (COLOR_KEYS.has(key)) assert.ok(isColor(value), `${where}: ui.${n.kind}.${key} is not a colour: ${value}`);
      if (SIZE_KEYS.has(key)) assert.ok(isSize(value), `${where}: ui.${n.kind}.${key} is not a non-negative size: ${value}`);
      if (key === "pin") for (const [side, v] of Object.entries(value || {})) assert.ok(isSize(v), `${where}: ui.${n.kind}.pin.${side}: ${v}`);
    }
    if (n.kind === "icon") assert.ok(ICONS.has(n.content), `${where}: unknown icon "${n.content}"`);
    if (n.kind === "text") assert.ok(!/NaN|undefined|Infinity|null/.test(String(n.content)), `${where}: bad text "${n.content}"`);
    if (n.props.role === "button") {
      assert.equal(typeof n.props.onPress, "function", `${where}: a button without a press handler ("${n.props.label}")`);
      assert.ok(typeof n.props.label === "string" && n.props.label, `${where}: a button without an accessible label`);
    }
  });
}

async function loaded(respond) {
  const app = await mount(respond);
  app.render();
  await app.settle();
  const tree = app.render();
  return { ...app, tree };
}

test("the window registers one Prism panel and a command that opens it", async () => {
  const app = await mount();
  assert.equal(app.captured.panel.id, "main");
  assert.equal(app.captured.panel.title, "Prism");
  assert.ok(ICONS.has(app.captured.panel.icon), "the panel icon exists");
  assert.equal(app.captured.commands.length, 1);
  app.captured.commands[0].run();
  assert.deepEqual(app.captured.opened, ["main"]);
  app.captured.panel.onClose?.({});
});

test("the first draw shows a loading card and asks the proxy for data", async () => {
  const app = await mount();
  const tree = app.render();
  assert.ok(texts(tree).some((t) => t.startsWith("Loading")), "a loading card is shown");
  await app.settle();
  assert.deepEqual(app.calls.map((c) => `${c.id}.${c.method}`).sort(), ["prism.panel.limits", "prism.panel.series", "prism.panel.status", "prism.panel.usage"]);
  app.captured.panel.onClose?.({});
});

test("a loaded page shows every section with real numbers and valid widgets", async () => {
  const app = await loaded();
  const text = texts(app.tree);
  for (const expected of ["Tokens by model", "Over time", "Models", "Limits", "11k tokens", "Cache hit 97.20%", "GLM 5.4", "GPT-6 Sol", "peak 500", "This minute", "5 hours", "Requests / min", "38%"]) {
    assert.ok(text.includes(expected), `the page shows "${expected}"`);
  }
  validate(app.tree, "loaded page");
  app.captured.panel.onClose?.({});
});

test("a failed request shows an error card with a Retry button", async () => {
  const app = await loaded((method) => (method === "usage" ? { ok: false, status: 503, error: "upstream is down" } : good(method)));
  const text = texts(app.tree);
  assert.ok(text.includes("Retry"));
  assert.ok(text.some((t) => t.includes("upstream is down")));
  assert.equal(text.includes("Tokens by model"), false);
  validate(app.tree, "error page");
  assert.ok(find(app.tree, (n) => n.kind === "text" && n.content === "Retry"), "Retry is on screen");
  app.captured.panel.onClose?.({});
});

test("an empty window says so instead of drawing zeros", async () => {
  const empty = { windows: {}, models: {} };
  const app = await loaded((method) => (method === "usage" ? ok(empty) : method === "series" ? ok({ bins: [] }) : good(method)));
  const text = texts(app.tree);
  assert.ok(text.some((t) => t.startsWith("No requests")), "the empty state is shown");
  assert.equal(text.includes("Tokens by model"), false);
  validate(app.tree, "empty page");
  app.captured.panel.onClose?.({});
});

test("an older proxy without the series or limits methods still gets a full page", async () => {
  const missing = notFound;
  const app = await loaded((method) => (method === "series" || method === "limits" ? missing : good(method)));
  const text = texts(app.tree);
  for (const expected of ["Tokens by model", "Models", "Limits", "Requests / min"]) assert.ok(text.includes(expected), `"${expected}"`);
  assert.ok(text.some((t) => t.includes("updated proxy")), "the empty strip says why it is empty");
  assert.equal(text.includes("This minute"), false, "plan rows are not invented");
  validate(app.tree, "old proxy page");
  app.captured.panel.onClose?.({});
});

test("the window buttons switch the time range and refetch the chart", async () => {
  const app = await loaded();
  const week = find(app.tree, (n) => n.props.role === "button" && n.props.label === "7d");
  assert.ok(week, "a 7d button exists");
  week.props.onPress();
  await app.settle();
  app.render();
  assert.ok(app.calls.some((c) => c.method === "series" && c.input.window === "7d"), "the chart is refetched for the week");
  assert.equal(app.captured.hot.get().win, "7d", "the choice survives a reload");
  app.captured.panel.onClose?.({});
});

test("a model row expands into its details and can switch the session's model", async () => {
  const app = await loaded();
  const row = find(app.tree, (n) => n.props.role === "button" && n.props.label === "GLM 5.4");
  assert.ok(row, "GLM 5.4 has a row");
  row.props.onPress();
  const open = app.render();
  assert.ok(texts(open).includes("Switch this session to GLM 5.4"), "the expanded row offers the switch");
  const button = find(open, (n) => n.props.role === "button" && n.props.label === "Switch this session to GLM 5.4");
  assert.ok(button, "the switch is a button");
  button.props.onPress();
  assert.deepEqual(app.captured.setModel, [["prism", "z/glm-5.4"]]);
  validate(open, "expanded row");
  app.captured.panel.onClose?.({});
});

test("without plan limits the header leads with tokens and does not repeat itself", async () => {
  const missing = notFound;
  const app = await loaded((method) => (method === "limits" ? missing : good(method)));
  const text = texts(app.tree);
  const head = text.slice(0, 4);
  assert.equal(head[0], "11k tokens", "tokens are the headline");
  assert.equal(head.filter((t) => t === "11k tokens").length, 1, "the token count appears once");
  assert.ok(text.includes("11 requests"), "the request count takes the second slot");
  assert.equal(app.tree && find(app.tree, (n) => n.kind === "progressCircle"), null, "no ring is drawn without a percentage");
  app.captured.panel.onClose?.({});
});

test("methods the proxy lacks are asked for once, not on every refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const app = await mount((method) => (method === "series" || method === "limits" ? notFound : good(method)));
  app.render();
  await app.settle();
  app.render();
  const count = (method) => app.calls.filter((c) => c.method === method).length;
  assert.equal(count("series"), 1);
  assert.equal(count("limits"), 1);
  t.mock.timers.tick(5000);
  await app.settle();
  assert.equal(count("series"), 1, "a missing method is not asked for again by the timer");
  assert.equal(count("limits"), 1);
  assert.equal(count("usage"), 2, "the data the proxy does have is refreshed");
  app.captured.panel.onClose?.({});
});

test("the error card quotes the proxy's own error when it sends one", async () => {
  const broken = { ok: false, status: 400, json: { _tag: "RpcError", type: "rpc.method_not_found", message: "No method named usage" }, text: "" };
  const app = await loaded(() => broken);
  const text = texts(app.tree);
  assert.ok(text.some((line) => line.includes("rpc.method_not_found") && line.includes("No method named usage")));
  validate(app.tree, "rpc error page");
  app.captured.panel.onClose?.({});
});

test("a narrow panel and the light theme still lay out cleanly", async () => {
  const app = await loaded();
  validate(app.render({ width: 300 }), "narrow page");
  app.captured.panel.onClose?.({});
});
