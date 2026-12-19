import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import plugin from "../index.js";

// A real 1x1 PNG; the provider boundary is local HTTP, not a stubbed fetch.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);

async function imageFixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "prism-image-tool-"));
  const requests = [];
  const permissions = [];
  const hooks = [];
  let registered;
  let disposed = false;
  let cleanup;
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      return res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (options.respond) return options.respond(req, res);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      created: 1,
      data: [{ b64_json: PNG.toString("base64") }],
      usage: { input_tokens: 5, output_tokens: 12 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await cleanup?.();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const ctx = {
    options: { proxy: false, usageEndpoint: `${base}/usage` },
    location: { directory, project: { canonical: directory } },
    tool: { transform: async callback => {
      callback({ add: definition => { registered = definition; } });
      return { dispose: async () => { disposed = true; } };
    } },
    permission: { assert: async request => {
      permissions.push(request);
      if (request.action === options.denyAction) throw new Error(`Denied ${request.action}`);
    } },
    rpc: { register: async () => ({ dispose: async () => {} }) },
    command: { transform: async () => {} },
    session: { hook: async (kind, callback) => { const hook = { kind, callback, disposed: false }; hooks.push(hook); return { dispose: async () => { hook.disposed = true; } }; }, get: async () => undefined, prompt: async () => {} },
    storage: { get: async () => undefined, set: async () => {} },
    ...(options.apiKey || options.providerError ? { provider: { get: async () => {
      if (options.providerError) throw new Error("provider unavailable");
      return { data: { settings: { apiKey: options.apiKey } } };
    } } } : {}),
    model: { transform: async () => {}, reload: async () => {} },
  };
  cleanup = await (options.plugin || plugin).setup(ctx);
  return { directory, requests, permissions, hooks, ctx, tool: registered, dispose: async () => cleanup?.(), isDisposed: () => disposed };
}

function callContext() {
  return {
    sessionID: "ses_image_test",
    messageID: "msg_image_test",
    id: "call_image_test",
    agent: "build",
    signal: new AbortController().signal,
    progress: async () => {},
  };
}

test("the Prism plugin registers an executable image tool that saves its proxy result", async t => {
  const f = await imageFixture(t);
  assert.ok(f.tool, "the plugin must register an image-generation tool");
  assert.equal(f.tool.name, "prism_generate_image");
  assert.equal(f.tool.options?.codemode, false, "the requested tool is directly callable");
  const result = await f.tool.execute({ prompt: "A tiny red square", path: "example.png" }, callContext());

  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, "/v1/images/generations");
  assert.equal(f.requests[0].headers["x-opencode-session-id"], "ses_image_test");
  assert.deepEqual(f.requests[0].body, { model: "gpt-image-2", prompt: "A tiny red square", n: 1 });
  assert.ok(f.permissions.some(p => p.action === "generate_image" && p.resources.includes("prism/gpt-image-2")));
  assert.ok(f.permissions.some(p => p.action === "edit" && p.resources.includes(join(f.directory, "example.png"))));

  const saved = join(f.directory, "example.png");
  assert.deepEqual(await readFile(saved), PNG);
  const file = result.content.find(part => part.type === "file");
  assert.equal(file.mime, "image/png");
  assert.equal(result.content.find(part => part.type === "text").text, `Image saved to ${saved}`);
});

test("the returned image can be sent to a model without a local file reference", async t => {
  const f = await imageFixture(t);
  const result = await f.tool.execute({ prompt: "A tiny red square", path: "inline.png" }, callContext());
  const file = result.content.find(part => part.type === "file");
  assert.equal(file.uri, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.equal(file.name, "inline.png");
  assert.deepEqual(await readFile(join(f.directory, "inline.png")), PNG);
});

for (const kind of ["context", "compaction", "generate"]) {
  test(`${kind} drops only legacy Prism local-file attachments from outgoing history`, async t => {
    const f = await imageFixture(t);
    const legacy = { type: "file", uri: "file:///C:/old/image.png", mime: "image/png" };
    const inline = { type: "file", uri: `data:image/png;base64,${PNG.toString("base64")}`, mime: "image/png" };
    const text = { type: "text", text: "Image saved to C:\\old\\image.png" };
    const part = (name, value) => ({ type: "tool-result", name, result: { type: "content", value } });
    const content = [part("prism_generate_image", [text, legacy]), part("prism_generate_image", [legacy]), part("prism_generate_image", [inline]), part("unrelated_tool", [legacy])];
    const event = { sessionID: "ses_image_test", messages: [{ role: "tool", content }] };
    const handlers = f.hooks.filter(hook => hook.kind === kind);
    assert.ok(handlers.length, `the ${kind} hook is registered`);
    for (const handler of handlers) await handler.callback(event);
    assert.deepEqual(content[0].result.value, [text]);
    assert.equal(content[1].result.value[0].type, "text");
    assert.deepEqual(content[2].result.value, [inline]);
    assert.deepEqual(content[3].result.value, [legacy]);
  });
}

test("the tool tells the model image generation is billable and requires a user request", async t => {
  const f = await imageFixture(t);
  assert.match(f.tool.description, /only use this when the user asks/i);
  assert.match(f.tool.description, /billed|charge/i);
});

test("an existing destination is rejected before paying for an image", async t => {
  const f = await imageFixture(t);
  const destination = join(f.directory, "existing.png");
  await writeFile(destination, "do not overwrite");

  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "existing.png" }, callContext()), /exist/i);
  assert.equal(f.requests.length, 0, "do not generate when the requested file already exists");
  assert.equal(await readFile(destination, "utf8"), "do not overwrite");
});

test("the tool forwards the configured Prism credential when no key pool is used", async t => {
  const f = await imageFixture(t, { apiKey: "client-test-key", respond: (req, res) => {
    if (req.headers.authorization !== "Bearer client-test-key") return res.writeHead(401).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString("base64") }] }));
  } });
  await f.tool.execute({ prompt: "A cat", path: "authenticated.png" }, callContext());
  assert.equal(f.requests[0].headers.authorization, "Bearer client-test-key");
  assert.deepEqual(await readFile(join(f.directory, "authenticated.png")), PNG);
});

test("the environment credential is used if provider metadata cannot be read", async t => {
  const old = process.env.PRISM_API_KEY;
  process.env.PRISM_API_KEY = "env-test-key";
  t.after(() => { if (old === undefined) delete process.env.PRISM_API_KEY; else process.env.PRISM_API_KEY = old; });
  const f = await imageFixture(t, { providerError: true, respond: (req, res) => {
    if (req.headers.authorization !== "Bearer env-test-key") return res.writeHead(401).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString("base64") }] }));
  } });
  await f.tool.execute({ prompt: "A cat", path: "environment.png" }, callContext());
  assert.deepEqual(await readFile(join(f.directory, "environment.png")), PNG);
});

for (const action of ["generate_image", "edit"]) {
  test(`denied ${action} permission prevents generation and file creation`, async t => {
    const f = await imageFixture(t, { denyAction: action });
    await assert.rejects(f.tool.execute({ prompt: "A cat", path: "denied.png" }, callContext()), /Denied/);
    assert.equal(f.requests.length, 0);
    await assert.rejects(readFile(join(f.directory, "denied.png")), { code: "ENOENT" });
  });
}

test("a missing destination directory is rejected before paying for an image", async t => {
  const f = await imageFixture(t);
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "missing/result.png" }, callContext()), /directory|ENOENT/i);
  assert.equal(f.requests.length, 0);
});

test("external destinations require external-directory permission before generation", async t => {
  const outside = await mkdtemp(join(tmpdir(), "prism-image-external-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const f = await imageFixture(t, { denyAction: "external_directory" });
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: join(outside, "result.png") }, callContext()), /Denied external_directory/);
  assert.equal(f.requests.length, 0);
  await assert.rejects(readFile(join(outside, "result.png")), { code: "ENOENT" });
});

test("a destination through a directory link cannot bypass external-directory permission", async t => {
  const outside = await mkdtemp(join(tmpdir(), "prism-image-linked-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const f = await imageFixture(t, { denyAction: "external_directory" });
  await symlink(outside, join(f.directory, "linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "linked/result.png" }, callContext()), /Denied external_directory/);
  assert.equal(f.requests.length, 0);
  await assert.rejects(readFile(join(outside, "result.png")), { code: "ENOENT" });
});

for (const [label, data] of [
  ["missing image data", []],
  ["malformed base64", [{ b64_json: `${PNG.toString("base64")}!!!` }]],
  ["a truncated PNG", [{ b64_json: PNG.subarray(0, 8).toString("base64") }]],
  ["a PNG without image data", [{ b64_json: Buffer.concat([PNG.subarray(0, 33), PNG.subarray(-12)]).toString("base64") }]],
  ["a non-PNG image", [{ b64_json: Buffer.from("not an image").toString("base64") }]],
]) {
  test(`rejects ${label} without creating an image file`, async t => {
    const f = await imageFixture(t, { respond: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ created: 1, data }));
    } });
    await assert.rejects(f.tool.execute({ prompt: "A cat", path: "invalid.png" }, callContext()), /image|PNG|base64/i);
    assert.equal(f.requests.length, 1);
    await assert.rejects(readFile(join(f.directory, "invalid.png")), { code: "ENOENT" });
  });
}

test("rejects oversized image responses without creating a file", async t => {
  const tooLarge = Buffer.alloc(20 * 1024 * 1024 + 1);
  PNG.copy(tooLarge);
  const f = await imageFixture(t, { respond: (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ created: 1, data: [{ b64_json: tooLarge.toString("base64") }] }));
  } });
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "large.png" }, callContext()), /large|size/i);
  assert.equal(f.requests.length, 1);
  await assert.rejects(readFile(join(f.directory, "large.png")), { code: "ENOENT" });
});

test("a failed upstream request is reported once without leaking its response body", async t => {
  const f = await imageFixture(t, { respond: (_req, res) => {
    res.writeHead(503, { "content-type": "application/json" }).end('{"error":{"message":"private-secret"}}');
  } });
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "failure.png" }, callContext()), error => {
    assert.match(error.message, /503/);
    assert.doesNotMatch(error.message, /private-secret/);
    return true;
  });
  assert.equal(f.requests.length, 1);
  await assert.rejects(readFile(join(f.directory, "failure.png")), { code: "ENOENT" });
});

test("canceling an in-flight generation aborts it without another request", { timeout: 10000 }, async t => {
  let started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  const f = await imageFixture(t, { respond: (_req, _res) => { started(); } });
  const controller = new AbortController();
  const pending = f.tool.execute({ prompt: "A cat", path: "cancelled.png" }, { ...callContext(), signal: controller.signal });
  await requestStarted;
  controller.abort();
  await assert.rejects(pending, error => error.name === "AbortError");
  assert.equal(f.requests.length, 1);
  await assert.rejects(readFile(join(f.directory, "cancelled.png")), { code: "ENOENT" });
});

test("a canceled tool call does not prompt for permission or send a request", async t => {
  const f = await imageFixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "cancelled.png" }, { ...callContext(), signal: controller.signal }), error => error.name === "AbortError");
  assert.equal(f.permissions.length, 0);
  assert.equal(f.requests.length, 0);
});

test("an output file created during generation is never overwritten", async t => {
  let destination;
  const f = await imageFixture(t, { respond: async (_req, res) => {
    await writeFile(destination, "created by somebody else");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString("base64") }] }));
  } });
  destination = join(f.directory, "race.png");
  await assert.rejects(f.tool.execute({ prompt: "A cat", path: "race.png" }, callContext()), { code: "EEXIST" });
  assert.equal(await readFile(destination, "utf8"), "created by somebody else");
  assert.equal(f.requests.length, 1);
});

test("generated images use distinct temporary paths when no destination is specified", async t => {
  const f = await imageFixture(t);
  const files = [];
  t.after(async () => { for (const file of files) await rm(file, { force: true }); });
  for (let i = 0; i < 2; i++) {
    const result = await f.tool.execute({ prompt: "A cat" }, callContext());
    const text = result.content.find(part => part.type === "text").text;
    assert.match(text, /^Image saved to /);
    const file = text.slice("Image saved to ".length);
    files.push(file);
    assert.equal(file.startsWith(join(tmpdir(), "opencode")), true);
    assert.deepEqual(await readFile(file), PNG);
  }
  assert.notEqual(files[0], files[1]);
});

test("invalid destination arguments are rejected before generation", async t => {
  const f = await imageFixture(t);
  for (const destination of ["", "   ", null, 42]) {
    await assert.rejects(f.tool.execute({ prompt: "A cat", path: destination }, callContext()), /path|destination/i);
  }
  assert.equal(f.requests.length, 0);
});

test("unloading the Prism plugin disposes the image tool registration", async t => {
  const f = await imageFixture(t);
  await f.dispose();
  assert.equal(f.isDisposed(), true);
  assert.deepEqual(f.hooks.filter(hook => hook.disposed).map(hook => hook.kind), ["context", "compaction", "generate"]);
});

test("reloading the Prism plugin loads the updated image-tool module", async t => {
  const directory = await mkdtemp(join(tmpdir(), "prism-image-reload-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => { delete globalThis.__prismTestImageModuleProtocol; });
  const entry = join(directory, "index.mjs");
  await copyFile(new URL("../index.js", import.meta.url), entry);
  await copyFile(new URL("../queue-policy.mjs", import.meta.url), join(directory, "queue-policy.mjs"));
  await mkdir(join(directory, "server"));
  for (const file of ["usage.js", "gateway-config.js", "auto-router.js", "image-tool.js"]) {
    await copyFile(new URL(`../server/${file}`, import.meta.url), join(directory, "server", file));
  }
  const toolFile = join(directory, "server", "image-tool.js");
  const source = await readFile(toolFile, "utf8");
  await writeFile(toolFile, `globalThis.__prismTestImageModuleProtocol = new URL(import.meta.url).protocol;\n${source}`);
  const first = await import(`${pathToFileURL(entry).href}?version=1`);
  const before = await imageFixture(t, { plugin: first.default });
  assert.match(before.tool.description, /Generate one image/);
  assert.equal(globalThis.__prismTestImageModuleProtocol, "data:", "changed modules must bypass Bun's file-module cache");

  const original = await readFile(toolFile, "utf8");
  await writeFile(toolFile, original.replace("Generate one image with Prism GPT Image 2.", "Updated image tool after reload."));
  const second = await import(`${pathToFileURL(entry).href}?version=2`);
  const after = await imageFixture(t, { plugin: second.default });
  assert.match(after.tool.description, /Updated image tool after reload/);
});

test("repeated setups reuse the image module when its content is unchanged", async t => {
  const directory = await mkdtemp(join(tmpdir(), "prism-image-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => { delete globalThis.__prismTestImageModuleLoads; });
  const entry = join(directory, "index.mjs");
  await copyFile(new URL("../index.js", import.meta.url), entry);
  await copyFile(new URL("../queue-policy.mjs", import.meta.url), join(directory, "queue-policy.mjs"));
  await mkdir(join(directory, "server"));
  for (const file of ["usage.js", "gateway-config.js", "auto-router.js", "image-tool.js"]) {
    await copyFile(new URL(`../server/${file}`, import.meta.url), join(directory, "server", file));
  }
  const toolFile = join(directory, "server", "image-tool.js");
  const original = await readFile(toolFile, "utf8");
  await writeFile(toolFile, `globalThis.__prismTestImageModuleLoads = (globalThis.__prismTestImageModuleLoads || 0) + 1;\n${original}`);
  const loaded = await import(`${pathToFileURL(entry).href}?same=1`);
  await imageFixture(t, { plugin: loaded.default });
  await imageFixture(t, { plugin: loaded.default });
  assert.equal(globalThis.__prismTestImageModuleLoads, 1);
});
