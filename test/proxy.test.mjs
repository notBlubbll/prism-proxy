import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

async function startProxy(t, handler, limits = {}, clock) {
  const upstream = createServer(handler);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());

  const freePort = createServer();
  freePort.listen(0, "127.0.0.1");
  await once(freePort, "listening");
  const { port } = freePort.address();
  await new Promise(resolve => freePort.close(resolve));
  const dir = await mkdtemp(join(tmpdir(), "prism-retry-"));
  const entry = join(dir, "proxy.mjs");
  await copyFile(new URL("../index.js", import.meta.url), entry);
  await copyFile(new URL("../queue-policy.mjs", import.meta.url), join(dir, "queue-policy.mjs"));
  await mkdir(join(dir, "server"), { recursive: true });
  await copyFile(new URL("../server/usage.js", import.meta.url), join(dir, "server", "usage.js"));
  await copyFile(new URL("../server/image-tool.js", import.meta.url), join(dir, "server", "image-tool.js"));
  await copyFile(new URL("../server/gateway-config.js", import.meta.url), join(dir, "server", "gateway-config.js"));
  await copyFile(new URL("../server/auto-router.js", import.meta.url), join(dir, "server", "auto-router.js"));
  const args = [];
  if (clock) {
    const preload = join(dir,'clock.mjs');
    await writeFile(preload, `const epoch=Date.now();let ms=0;Date.now=()=>epoch+ms;process.on('message',value=>{ms=value;process.send(ms)});`);
    args.push('--import', pathToFileURL(preload).href);
  }
  const proxy = spawn(process.execPath, [...args,entry], {
    cwd: dir,
    env: { ...process.env, ...limits, PRISM_PROXY_KEYS: "test", PRISM_PROXY_KEYS_FILE: join(dir, "keys.json"), PRISM_PROXY_PORT: String(port), PRISM_PROXY_UPSTREAM: `http://127.0.0.1:${upstream.address().port}/doway/v1` },
    stdio: clock ? ["ignore", "pipe", "inherit", "ipc"] : ["ignore", "pipe", "inherit"],
  });
  const stopped = once(proxy, "exit");
  if(clock) clock.set = async ms => { const ack=once(proxy,'message');proxy.send(ms);assert.equal((await ack)[0],ms); };
  t.after(async () => { proxy.kill(); await stopped; await rm(dir, { recursive: true, force: true }); });
  await Promise.race([
    new Promise(resolve => proxy.stdout.on("data", bytes => { if (bytes.toString().includes("listening (standalone)")) resolve(); })),
    stopped.then(() => { throw new Error("Proxy exited before listening"); }),
  ]);

  return `http://127.0.0.1:${port}`;
}

for (const dimension of ["requests", "tokens"]) {
  test(`Paces queued requests near the per-key ${dimension} limit before exhausting it`, async (t) => {
    const times = [];
    const body = JSON.stringify({ model: "gpt-6.2-astra", input: "ping", stream: true });
    const estimate = Math.ceil(body.length / 4);
    const base = await startProxy(t, (req, res) => {
      times.push(Date.now());
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end('{"usage":{"input_tokens":1,"output_tokens":1}}');
    }, {
      PRISM_PROXY_PACE_START_PERCENT: "50",
      PRISM_PROXY_GLOBAL_LIMITS: dimension === "requests" ? "global=4/1600ms" : "off",
      PRISM_PROXY_GLOBAL_TOKEN_LIMITS: dimension === "tokens" ? `global=${4 * estimate}/1600ms` : "off",
    });
    const post = () => fetch(`${base}/v1/responses`, { method: "POST", body }).then(r => r.json());
    const pending = Promise.all([post(), post(), post(), post()]);
    let wait;
    for (let i = 0; i < 30 && !wait; i++) {
      const status = await (await fetch(`${base}/status`)).json();
      assert.equal(status.globalLimits.paceStartPercent, 50);
      wait = status.global['global|1']?.wait;
      if (!wait) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(wait?.reason, dimension === 'requests' ? 'rpm-pacing' : 'tpm-pacing');
    assert.ok(wait.remainingMs > 0 && wait.remainingMs <= 400);
    await pending;
    assert.equal((await (await fetch(`${base}/status`)).json()).global['global|1'].wait, null);
    assert.equal(times.length, 4);
    assert.ok(times[1] - times[0] < 300, "no pacing through threshold");
    for (const i of [2, 3]) assert.ok(times[i] - times[i-1] >= 350, "separate consecutive near-cap sends");
  });
}

for (const dimension of ["requests", "tokens"]) {
  test(`Resumes pacing early when old ${dimension} leave the rolling window`, async (t) => {
    const body = JSON.stringify({ model: "gpt-6.2-astra", input: "ping", stream: true });
    const estimate = Math.ceil(body.length / 4);
    const base = await startProxy(t, (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end('{"usage":{"input_tokens":1,"output_tokens":1}}');
    }, {
      PRISM_PROXY_PACE_START_PERCENT: "80",
      PRISM_PROXY_GLOBAL_LIMITS: dimension === "requests" ? "global=3/3000ms" : "off",
      PRISM_PROXY_GLOBAL_TOKEN_LIMITS: dimension === "tokens" ? `global=${3 * estimate}/3000ms` : "off",
    });
    const post = () => fetch(`${base}/v1/responses`, { method: "POST", body }).then(r => r.json());
    await post();
    await new Promise(resolve => setTimeout(resolve, 2500));
    await post();
    const start = Date.now();
    const pending = post();
    let wait;
    for (let i = 0; i < 20 && !wait; i++) {
      wait = (await (await fetch(`${base}/status`)).json()).global['global|1'].wait;
      if (!wait) await new Promise(resolve => setTimeout(resolve, 10));
    }
    await pending;
    assert.equal(wait?.releaseAmount, dimension === "requests" ? 1 : estimate);
    assert.ok(wait.remainingMs <= 550);
    assert.ok(Date.now() - start < 850, 'should not wait the full one-second gap');
  });
}

test("A short session follow-up budgets twice its measured context plus shared headroom", async (t) => {
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end('{"usage":{"input_tokens":350,"output_tokens":0}}');
  }, { PRISM_PROXY_GLOBAL_LIMITS: "off", PRISM_PROXY_GLOBAL_TOKEN_LIMITS: "global=1000/1000ms", PRISM_PROXY_PACE_START_PERCENT: "100" });
  const post = () => fetch(`${base}/v1/responses`, { method: "POST", headers: { "x-opencode-session-id":"ses_context" }, body:JSON.stringify({model:"gpt-6.2-astra",input:"ok"}) }).then(r => r.json());
  await post();
  const pending = post();
  let wait;
  for (let i=0; i<20 && !wait; i++) {
    wait = (await (await fetch(`${base}/status`)).json()).global['global|1'].wait;
    if (!wait) await new Promise(resolve=>setTimeout(resolve,10));
  }
  await pending;
  assert.equal(wait?.reason, "session-budget");
  assert.equal((await (await fetch(`${base}/status`)).json()).global['global|1'].tokensUsed,350);
});

test("Waits for the queued sessions as a group before admitting the first", async (t) => {
  const calls = [];
  const base = await startProxy(t, (req, res) => {
    req.resume();
    calls.push(Date.now());
    const input = [270, 450][calls.length - 1] ?? 1;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ usage: { input_tokens: input, output_tokens: 0 } }));
  }, { PRISM_PROXY_GLOBAL_LIMITS: "off", PRISM_PROXY_GLOBAL_TOKEN_LIMITS: "global=1000/1600ms", PRISM_PROXY_PACE_START_PERCENT: "80" });
  const post = (id, size) => fetch(`${base}/v1/responses`, {
    method: "POST", headers: { "x-opencode-session-id": id },
    body: JSON.stringify({ model: "gpt-6.2-astra", input: "x".repeat(size) }),
  }).then(r => r.json());
  await post('seed-1', 1);
  await new Promise(resolve => setTimeout(resolve, 650));
  await post('seed-2', 1);
  await Promise.all([post('session-a', 360), post('session-b', 360)]);
  assert.ok(calls[2] - calls[1] >= 1500, 'both contexts plus headroom must fit');
  assert.ok(calls[3] - calls[2] < 350, 'admitted group fits without another window reset');
  // A forecast larger than the usable window must eventually proceed alone.
  await post('oversized-session', 3000);
  assert.ok(calls[4] - calls[3] >= 1500);
});

test("Small sessions can pass a blocked session, but not indefinitely or out of session order", {timeout:10000}, async t => {
  const order = [];
  const base = await startProxy(t, async (req,res) => {
    const body = await new Response(req).json();
    order.push(body.tag);
    res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({usage:{input_tokens:body.tag === 'seed' ? 400 : 1,output_tokens:1}}));
  }, {PRISM_PROXY_GLOBAL_LIMITS:'off', PRISM_PROXY_GLOBAL_TOKEN_LIMITS:'global=1000/1400ms', PRISM_PROXY_PACE_START_PERCENT:'100'});
  const post=(id,tag,size=1)=>fetch(`${base}/v1/responses`,{method:'POST',headers:{'x-opencode-session-id':id},body:JSON.stringify({model:'gpt-6.2-astra',tag,input:'x'.repeat(size)})}).then(r=>r.json());
  await post('seed','seed');
  const large=post('large','large',1200);
  for(let i=0;i<40;i++) {
    if((await (await fetch(`${base}/status`)).json()).global['global|1'].wait) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const sibling=post('large','sibling');
  for(let i=0;i<3;i++) await post('small'+i,'small'+i);
  assert.deepEqual(order,['seed','small0','small1','small2']);
  await Promise.all([large,sibling,post('last','last')]);
  assert.deepEqual(order.slice(4), ['last','large','sibling'], 'a fourth harmless bypass is allowed, and the sibling stays behind its own session');
});

const schedule = (base,action,session) => fetch(`${base}/admin/scheduling`,{method:'POST',headers:{'x-prism-admin':'1'},body:JSON.stringify({action,session})}).then(r=>r.json());
const turn = (base,session,extra={}) => fetch(`${base}/v1/responses`,{method:'POST',signal:AbortSignal.timeout(8000),headers:{'x-opencode-session-id':session,...extra},body:JSON.stringify({model:'gpt-6.2-astra',input:'hi'})}).then(r=>r.json());

test('Operating target spaces at 25/min, spends two small-only credits and never sends a 28th', async t => {
  const clock={}, calls=[];
  const base=await startProxy(t,(req,res)=>{
    calls.push(req.headers['x-opencode-session-id']); req.resume();
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({usage:{input_tokens:calls.length===1?700000:10,output_tokens:1}}));
  },{},clock);
  await turn(base,'large');
  for(let i=1;i<20;i++) await turn(base,'small');
  for(let i=1;i<=5;i++){await clock.set(i*2400);await turn(base,'small');}
  await clock.set(14400);
  const big=turn(base,'large');
  await turn(base,'small');
  await clock.set(16800);await turn(base,'small');
  await clock.set(19200);
  const extra=turn(base,'other');
  const status=await (await fetch(`${base}/status`)).json();
  assert.equal(status.global['global|1'].used,27);
  assert.equal(calls.length,27);
  await clock.set(60500);await schedule(base,'focus','large');
  await Promise.all([big,extra]);assert.equal(calls.length,29);
});

test('A family hold includes new descendants, leaves other sessions runnable, and expires after quiet',async t=>{
  const clock={},calls=[];
  const base=await startProxy(t,(req,res)=>{
    calls.push(req.headers['x-opencode-session-id']);assert.equal(req.headers['x-prism-ancestors'],undefined);req.resume();res.end('{}');
  },{},clock);
  await turn(base,'parent'); await schedule(base,'pause','parent');
  const child=turn(base,'new-child',{'x-prism-ancestors':'parent'});
  const grand=turn(base,'grand',{'x-prism-ancestors':'new-child,parent'});
  await turn(base,'other');assert.deepEqual(calls,['parent','other']);
  const before=await (await fetch(`${base}/keys`)).json();
  assert.equal(before.sessions.find(s=>s.id==='new-child').heldBy,'parent');
  assert.equal(before.sessions.find(s=>s.id==='grand').sending,0);
  await clock.set(5001);await schedule(base,'focus','other');await Promise.all([child,grand]);
  await schedule(base,'pause','parent');const pending=turn(base,'parent');await schedule(base,'resume','parent');await pending;
  assert.equal(calls.length,5);
});

test('Focused and background turns are ordered by the proxy; pause has a hard expiry',async t=>{
  const clock={}, order=[];
  const base=await startProxy(t,(req,res)=>{order.push(req.headers['x-opencode-session-id']);req.resume();res.end('{}')},{},clock);
  await schedule(base,'pause','parent');
  const tasks=['background','small','viewed'].map(id=>turn(base,id,{'x-prism-ancestors':'parent','x-prism-priority':id==='background'?'background':'normal'}));
  for(let i=0;i<30;i++){
    const s=await(await fetch(`${base}/status`)).json();if(s.queued===3)break;
    await new Promise(r=>setTimeout(r,10));
  }
  await schedule(base,'focus','viewed');await schedule(base,'resume','parent');await Promise.all(tasks);
  assert.deepEqual(order,['viewed','small','background']);
  await schedule(base,'pause','viewed');const paused=turn(base,'viewed');await clock.set(60001);await schedule(base,'focus','viewed');await paused;assert.equal(order.length,4);
});

test("Recent HTTP errors survive successful retries", async t => {
  const statuses=[520,503,502,200];
  const base=await startProxy(t,(req,res)=>{req.resume();res.writeHead(statuses.shift(),{'content-type':'application/json'}).end('{}');});
  const reply=await fetch(`${base}/v1/responses`,{method:'POST',headers:{'x-opencode-session-id':'test-session'},body:JSON.stringify({model:'gpt-6.2-astra',input:'hi'})});
  assert.equal(reply.status,200);
  const {recentErrors}=await (await fetch(`${base}/status`)).json();
  assert.deepEqual(recentErrors.map(e=>e.status),[502,503,520]);
  assert.ok(recentErrors.every(e=>e.sessionID==='test-session' && e.at>0 && e.model==='gpt-6.2-astra'));
});

test("Responses waits past the former 502 retry limit and delivers a single stream", { timeout: 70000 }, async (t) => {
  const requests = [];
  const times = [];
  const failures = 7;
  const stream = 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":8,"output_tokens":1}}}\n\n';
  const base = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, body: Buffer.concat(chunks).toString() });
    times.push(Date.now());
    if (requests.length <= failures) res.writeHead(502, { "content-type": "text/html", "retry-after": requests.length === 1 ? "60" : "1" }).end("Bad Gateway");
    else if (requests.length === failures + 1) res.writeHead(200, { "content-type": "text/event-stream" }).end(stream);
    else res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid input"}');
  });
  const body = JSON.stringify({ model: "gpt-6.2-astra", input: "ping", stream: true });
  const post = () => fetch(`${base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const reply = await post();
  assert.equal(reply.status, 200);
  assert.equal(await reply.text(), stream);
  assert.deepEqual(requests, Array(failures + 1).fill({ url: "/doway/v1/responses", body }));
  for (const [i, delay] of [1000, 5000, 10000, 10000, 10000, 10000, 10000].entries()) {
    const elapsed = times[i + 1] - times[i];
    assert.ok(elapsed >= delay - 100 && elapsed < delay + 2000, `retry ${i + 1}: ${elapsed} ms`);
  }
  const status = await (await fetch(`${base}/status`)).json();
  assert.equal(status.global["global|1"].total, failures + 1);
  assert.equal(status.retries5xx, failures);
  const rejected = await post();
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: "invalid input" });
  assert.equal(requests.length, failures + 2);
});

test("Canceling a request awaiting gateway recovery clears its retry state", { timeout: 10000 }, async (t) => {
  let attempts = 0;
  const base = await startProxy(t, (req, res) => {
    req.resume();
    attempts++;
    res.writeHead(502, { "retry-after": "10" }).end("Bad Gateway");
  });
  const controller = new AbortController();
  const post = fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-opencode-session-id": "ses_cancel" },
    body: JSON.stringify({ model: "gpt-6.2-astra", input: "hello", stream: true }),
    signal: controller.signal,
  });
  const aborted = assert.rejects(post, { name: "AbortError" });
  let status;
  for (let i = 0; i < 40; i++) {
    status = await (await fetch(`${base}/status`)).json();
    if (status.sessions.ses_cancel?.status === 502) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(status.sessions.ses_cancel?.status, 502);
  controller.abort();
  await aborted;
  for (let i = 0; i < 40; i++) {
    status = await (await fetch(`${base}/status`)).json();
    if (status.active === 0) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(status.active, 0);
  assert.equal(status.sessions.ses_cancel, undefined);
  assert.equal(attempts, 1);
});

test("Text requests survive an upstream reset before headers or before the first body chunk", { timeout: 15000 }, async (t) => {
  const attempts = [];
  const stream = 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
  const base = await startProxy(t, async (req, res) => {
    attempts.push({ path: req.url, key: req.headers.authorization, body: await new Response(req).text() });
    if (attempts.length === 1) return req.socket.destroy();
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (attempts.length === 2) {
      res.flushHeaders();
      return setTimeout(() => req.socket.destroy(), 25);
    }
    res.end(stream);
  });
  const body = JSON.stringify({ model: "gpt-6.2-astra", input: "ping", stream: true });
  const reply = await fetch(`${base}/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json" }, body,
  });
  assert.equal(reply.status, 200);
  assert.equal(await reply.text(), stream);
  assert.deepEqual(attempts, Array(3).fill({ path: "/doway/v1/responses", key: "Bearer test", body }));
  const status = await (await fetch(`${base}/status`)).json();
  assert.equal(status.global["global|1"].total, attempts.length);
  assert.equal(status.retries5xx, 2);
});

// A streamed reply must reach the client as it arrives unless the user switched
// buffering on. Upstream's tool-call repair forced buffering on every request
// that carries tools, which is every OpenCode session, whatever the switch said.
for (const [label, env, buffered] of [["off by default", {}, false], ["switched on", { PRISM_PROXY_BUFFER: "1" }, true]]) {
  test(`A streamed chat reply with tools is ${buffered ? "held back" : "not held back"} when buffering is ${label}`, { timeout: 15000 }, async (t) => {
    const first = 'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n';
    const rest = 'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    const base = await startProxy(t, (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(first);
      setTimeout(() => res.end(rest), 400);
    }, env);
    const started = Date.now();
    const reply = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "z/glm-5.4",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      }),
    });
    const reader = reply.body.getReader();
    const firstAt = Date.now() - started;
    const head = new TextDecoder().decode((await reader.read()).value);
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
    }
    assert.ok(head.includes('"hel"'), "the first chunk arrives unchanged");
    if (buffered) assert.ok(firstAt >= 350, `buffering waits for the whole reply (first chunk at ${firstAt} ms)`);
    else assert.ok(firstAt < 350, `the first chunk streams straight through (arrived at ${firstAt} ms)`);
  });
}

test("Streamed usage is visible while tokens arrive and final usage replaces the estimate", { timeout: 15000 }, async (t) => {
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n');
    setTimeout(() => {
      res.end('data: {"choices":[{"delta":{"content":" again"},"finish_reason":"stop"}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10,"total_tokens":30}}\n\ndata: [DONE]\n\n');
    }, 400);
  });
  const reply = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "Kimi-K2.6", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(reply.status, 200);
  const reader = reply.body.getReader();
  await reader.read();

  const mid = await (await fetch(`${base}/usage`)).json();
  const live = mid.models.all["Kimi-K2.6"];
  assert.ok(live, "the streaming request is already listed by model");
  assert.equal(live.requests, 1);
  assert.ok(live.output > 0, "tokens are counted while the response is still streaming");

  for (;;) {
    const next = await reader.read();
    if (next.done) break;
  }
  const after = await (await fetch(`${base}/usage`)).json();
  const final = after.models.all["Kimi-K2.6"];
  assert.equal(final.requests, 1, "the provisional record is replaced, not duplicated");
  assert.equal(final.input, 20, "the final usage replaces the live prompt estimate");
  assert.equal(final.output, 10, "the final usage replaces the live output estimate");
});

test("A client closing right after finish_reason still records the final usage", { timeout: 15000 }, async (t) => {
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n');
    setTimeout(() => {
      res.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10,"total_tokens":30}}\n\ndata: [DONE]\n\n');
    }, 150);
  });
  const controller = new AbortController();
  const reply = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "Kimi-K2.6", stream: true, messages: [{ role: "user", content: "hi" }] }),
    signal: controller.signal,
  });
  const reader = reply.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (/"finish_reason"\s*:\s*"stop"/.test(text)) {
      controller.abort();
      break;
    }
  }
  await new Promise(resolve => setTimeout(resolve, 400));
  const usage = await (await fetch(`${base}/usage`)).json();
  const final = usage.models.all["Kimi-K2.6"];
  assert.ok(final, "the model stays listed after the client closes at finish_reason");
  assert.equal(final.requests, 1, "the completed request is recorded once");
  assert.equal(final.input, 20, "the trailing usage frame replaces the live estimate");
  assert.equal(final.output, 10, "the trailing usage frame keeps the real output count");
});

test("A reset after a streamed event does not replay the request", { timeout: 10000 }, async (t) => {
  let attempts = 0;
  let upstreamSocket;
  const event = 'event: response.output_text.delta\ndata: {"delta":"partial"}\n\n';
  const base = await startProxy(t, (req, res) => {
    attempts++;
    upstreamSocket = req.socket;
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(event);
  });
  const reply = await fetch(`${base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.2-astra", input: "ping", stream: true }) });
  const reader = reply.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), event);
  upstreamSocket.destroy();
  await assert.rejects(reader.read());
  const status = await (await fetch(`${base}/status`)).json();
  assert.equal(attempts, 1);
  assert.equal(status.retries5xx, 0);
});

test("Compaction waits out 502s and resets without delivering partial buffered replies", { timeout: 12000 }, async (t) => {
  const called = [];
  const base = await startProxy(t, async (req, res) => {
    const { model } = await new Response(req).json();
    called.push(model);
    if (called.length === 1 || called.length === 4) return res.writeHead(502).end("Bad Gateway");
    if (called.length === 2 || called.length === 5) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[');
      return setTimeout(() => req.socket.destroy(), 25);
    }
    if (called.length === 3) return res.writeHead(400).end('{"error":"Refused"}');
    res.writeHead(200, { "content-type": "application/json" }).end('{"choices":[{"finish_reason":"stop"}]}');
  });
  const body = { model: "gpt-6.2-astra", messages: [{ role: "user", content: "x".repeat(21000) }] };
  const result = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).choices[0].finish_reason, "stop");
  assert.deepEqual(called, [...Array(3).fill("gpt-6.2-astra"), ...Array(3).fill("claude-sonnet-4-6")]);
  const status = await (await fetch(`${base}/status`)).json();
  assert.equal(status.global["global|1"].total, called.length);
});

test("An interrupted image generation is not resubmitted or exposed as a raw socket error", { timeout: 10000 }, async (t) => {
  let attempts = 0;
  const base = await startProxy(t, (req) => { attempts++; req.socket.destroy(); });
  const reply = await fetch(`${base}/v1/images/generations`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-image-2", prompt: "test" }),
  });
  assert.equal(reply.status, 502);
  const { error } = await reply.json();
  assert.ok(error.message);
  assert.doesNotMatch(error.message, /ECONNRESET|EPIPE|socket hang up|prism-proxy upstream error/i);
  assert.equal(attempts, 1);
});

test("Root aliases use their native APIs, the pooled key, and the shared usage window", { timeout: 15000 }, async (t) => {
  const routes = {
    messages: ["claude-opus-4-5", "claude-sonnet-4-6", "claude-sonnet-5"],
    "chat/completions": ["Kimi-K2.6", "Kimi-K2.7-Code", "deepseek-v4-pro", "deepseek-v4-flash", "grok-4.7"],
    "images/generations": ["gpt-image-2"],
  };
  const ids = Object.values(routes).flat();
  const config = JSON.parse(await readFile(new URL("../opencode.prism.json", import.meta.url), "utf8")).providers.prism;
  const seen = [];
  const base = await startProxy(t, async (req, res) => {
    if (req.method === "GET") {
      const list = req.url === "/doway/v1/models" ? ["gpt-6.2-astra", "gpt-image-2"] : ids;
      return res.end(JSON.stringify({ object: "list", data: list.map(id => ({ id })) }));
    }
    const bytes = [];
    for await (const b of req) bytes.push(b);
    const body = Buffer.concat(bytes);
    const edit = req.url === "/v1/images/edits";
    const model = edit ? (await new Response(body, { headers: req.headers }).formData()).get("model") : JSON.parse(body).model;
    seen.push({ model, url: req.url, auth: req.headers.authorization, apiKey: req.headers["x-api-key"] });
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":20,"cache_creation_input_tokens":4,"output_tokens":0}}}\n\n');
      res.write(`data: ${JSON.stringify({ type: "content_block_delta", delta: { text: "x".repeat(10000) } })}\n\n`);
      return res.end('data: {"type":"message_delta","usage":{"output_tokens":2}}\n\n');
    }
    const usage = model === "gpt-image-2" ? { input_tokens: 5, output_tokens: 1, input_tokens_details: { text_tokens: 3, image_tokens: 2 } } : { prompt_tokens: 5, completion_tokens: 1 };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ usage }));
  });
  const list = await (await fetch(`${base}/v1/models`)).json();
  // The proxy always advertises the kly/* reroute alias for gpt-6.1-sol.
  assert.deepEqual(list.data.map(x => x.id).sort(), ["gpt-6.2-astra", "kly/gpt-6.1-sol", ...ids].sort());
  for (const [route, models] of Object.entries(routes)) {
    for (const model of models) {
      const m = config.models[model];
      assert.ok(m);
      const headers = { "content-type": "application/json" };
      if (route === "messages") headers["x-api-key"] = "client-placeholder";
      const r = await fetch(`${base}/v1/${route}`, { method: "POST", headers, body: JSON.stringify({ model }) });
      await r.arrayBuffer();
      assert.equal(r.status, 200);
      assert.deepEqual(seen.at(-1), { model, url: `/v1/${route}`, auth: "Bearer test", apiKey: route === "messages" ? "test" : undefined });
    }
  }
  const form = new FormData();
  form.set("image", new Blob([Uint8Array.of(0, 255, 42)], { type: "image/png" }), "test.png");
  form.set("model", "gpt-image-2");
  const edit = await fetch(`${base}/v1/images/edits`, { method: "POST", body: form });
  await edit.arrayBuffer();
  assert.equal(edit.status, 200);
  assert.equal(seen.at(-1).model, "gpt-image-2");
  const usage = (await (await fetch(`${base}/usage`)).json()).models["24h"];
  assert.equal(usage["claude-sonnet-5"].input, 34);
  assert.equal(usage["claude-sonnet-5"].cost, (10*2 + 20*0.2 + 4*2.5 + 2*10)/1e6);
  assert.equal(usage["gpt-image-2"].requests, 2);
  assert.equal(usage["gpt-image-2"].cost, 2*(3*5 + 2*8 + 1*30)/1e6);
  assert.equal((await (await fetch(`${base}/status`)).json()).global["global|1"].total, seen.length);
});

test("A Responses token 429 pauses the key across models and retries the unchanged body", { timeout: 15000 }, async (t) => {
  const calls = [];
  const statusPath = "/status";
  const body = JSON.stringify({ model: "gpt-6.2-astra", input: "ping", max_output_tokens: 128000, stream: true });
  const base = await startProxy(t, async (req, res) => {
    const request = await new Response(req).text();
    calls.push({ request, at: Date.now() });
    if (calls.length === 1) {
      res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({
        error: { message: "Token limit exceeded: 10000000 tokens per minute for this API key. Retry in 1s." },
      }));
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end('{"usage":{"input_tokens":8,"output_tokens":1}}');
    }
  });
  const post = (body, session) => fetch(`${base}/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": session }, body,
  });
  const retry = post(body, "ses_astra");
  let cooldown;
  for (let i = 0; i < 40; i++) {
    cooldown = await (await fetch(base + statusPath)).json();
    if (cooldown.sessions.ses_astra?.status === 429) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(cooldown.sessions.ses_astra?.status, 429);
  assert.ok(cooldown.global["global|1"].blockedMs > 0 && cooldown.global["global|1"].blockedMs <= 1000);
  const other = JSON.stringify({ model: "gpt-6.2-sol", input: "ping", max_output_tokens: 64, stream: true });
  const results = await Promise.all([retry, post(other, "ses_sol")]);
  for (const response of results) {
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.deepEqual(calls.map(call => call.request).sort(), [body, body, other].sort());
  assert.ok(calls.slice(1).every(call => call.at - calls[0].at >= 990));
  const status = await (await fetch(base + statusPath)).json();
  assert.equal(status.retries429, 1);
  assert.equal(status.global["global|1"].total, calls.length);
  assert.ok(status.global["global|1"].tokensUsed >= 128000 && status.global["global|1"].tokensUsed < 256000);
  assert.equal(status.sessions.ses_astra, undefined);
});

test("Bare-major Claude requests are rewritten to adaptive thinking before forwarding", { timeout: 15000 }, async (t) => {
  const seen = [];
  const base = await startProxy(t, async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    seen.push(JSON.parse(Buffer.concat(bytes)));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\n');
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const post = body => fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test" },
    body: JSON.stringify(body),
  });
  await (await post({ model: "claude-sonnet-5", max_tokens: 16, thinking: { type: "enabled", budget_tokens: 1024 }, output_config: { effort: "high" } })).arrayBuffer();
  assert.deepEqual(seen.at(-1).thinking, { type: "adaptive" });
  assert.deepEqual(seen.at(-1).output_config, { effort: "high" });
  await (await post({ model: "claude-opus-4-5", max_tokens: 16, thinking: { type: "enabled", budget_tokens: 1024 }, output_config: { effort: "high" } })).arrayBuffer();
  assert.deepEqual(seen.at(-1).thinking, { type: "enabled", budget_tokens: 1024 }, "a model without adaptive support keeps its shape");
  await (await post({ model: "claude-sonnet-5", max_tokens: 16, thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" } })).arrayBuffer();
  assert.deepEqual(seen.at(-1).thinking, { type: "adaptive", display: "summarized" }, "an adaptive request is left alone");
  await (await post({ model: "blind/claude-opus-5-5", max_tokens: 16, thinking: { type: "enabled", budget_tokens: 1024 }, output_config: { effort: "high" } })).arrayBuffer();
  assert.deepEqual(seen.at(-1).thinking, { type: "adaptive" }, "a prefixed Claude 5 model is rewritten too");
});

test("Claude 5.x usage is priced from the catalog rates, including past requests", { timeout: 15000 }, async (t) => {
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_read_input_tokens":200,"output_tokens":0}}}\n\n');
    res.end('data: {"type":"message_delta","usage":{"output_tokens":100}}\n\n');
  });
  const response = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test" },
    body: JSON.stringify({ model: "blind/claude-opus-5-5", max_tokens: 128, messages: [{ role: "user", content: "hi" }] }),
  });
  await response.arrayBuffer();
  assert.equal(response.status, 200);
  const usage = (await (await fetch(`${base}/usage`)).json()).models["24h"]["blind/claude-opus-5-5"];
  assert.equal(usage.requests, 1);
  assert.equal(usage.cost, (1000*4 + 200*0.2 + 100*20)/1e6,
    "input, cached input and output use the gateway's published rates");
});

test("A rejected per-turn effort request is retried without output_config.effort", { timeout: 15000 }, async (t) => {
  const seen = [];
  const base = await startProxy(t, async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const body = JSON.parse(Buffer.concat(bytes));
    seen.push(body);
    if (body.output_config?.effort) {
      return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "output_config.effort requires a model that supports per-turn effort; this model does not" },
      }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const response = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test" },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 2048,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  await response.arrayBuffer();
  assert.equal(response.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].output_config, undefined);
  assert.deepEqual(seen[1].thinking, { type: "adaptive" });
});

test("A text request that omits stream is forwarded with streaming enabled", { timeout: 15000 }, async (t) => {
  const seen = [];
  const base = await startProxy(t, async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    seen.push(JSON.parse(Buffer.concat(bytes)));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n');
  });
  const post = body => fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test" },
    body: JSON.stringify(body),
  });
  await (await post({ model: "claude-sonnet-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] })).arrayBuffer();
  assert.equal(seen[0].stream, true, "an omitted stream defaults to streaming");
  await (await post({ model: "claude-sonnet-5", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] })).arrayBuffer();
  assert.equal(seen[1].stream, false, "an explicit false is kept");
});

test("New root aliases route to root chat completions, not Doway", { timeout: 15000 }, async (t) => {
  const seen = [];
  const base = await startProxy(t, async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    seen.push({ url: req.url, model: JSON.parse(Buffer.concat(bytes)).model });
    res.writeHead(200, { "content-type": "application/json" }).end('{"choices":[{"message":{"content":"ok"}}]}');
  });
  for (const model of ["prism/auto", "fas/glm-5.2"]) {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.deepEqual(seen, [
    { url: "/v1/chat/completions", model: "prism/auto" },
    { url: "/v1/chat/completions", model: "fas/glm-5.2" },
  ]);
});

test("Reasoning summary events are aliased to the names OpenCode renders", async (t) => {
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","summary_index":0,"delta":"thinking"}\n\n');
    res.write('data: {"type":"response.reasoning_summary_text.done","item_id":"rs_1","summary_index":0,"text":"thinking"}\n\n');
    res.end('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
  });
  const response = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-sol", input: "ping", stream: true }),
  });
  const text = await response.text();
  assert.match(text, /event: response\.reasoning\.delta/);
  assert.match(text, /"type":"response\.reasoning\.delta"/);
  assert.match(text, /"type":"response\.reasoning\.done"/);
  assert.doesNotMatch(text, /reasoning_summary_text/);
  assert.match(text, /"type":"response\.output_text\.delta"/);
});

test("Management routes require x-prism-admin, and a preflight does not authorize it", async (t) => {
  let upstreamCalls = 0;
  const base = await startProxy(t, (req, res) => {
    upstreamCalls++;
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end('{"usage":{"input_tokens":1,"output_tokens":1}}');
  }, { PRISM_PROXY_PING_MODELS: "gpt-6.2-astra" });

  const preflight = await fetch(`${base}/gateways`, {
    method: "OPTIONS",
    headers: { "access-control-request-method": "POST", "access-control-request-headers": "x-prism-admin, content-type" },
  });
  assert.equal(preflight.status, 204);
  assert.doesNotMatch(preflight.headers.get("access-control-allow-headers") || "", /x-prism-admin/i,
    "a preflight must not authorize the admin header");

  const routes = [
    ["POST /gateways", "/gateways", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
    ["POST /gateways/discover", "/gateways/discover", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
    ["DELETE /gateways/other", "/gateways/other", { method: "DELETE" }],
    ["POST /keys", "/keys", { method: "POST", body: '{"add":"sk-extra"}' }],
    ["POST /ping", "/ping", { method: "POST" }],
  ];
  for (const [name, path, opts] of routes) {
    const r = await fetch(`${base}${path}`, opts);
    assert.equal(r.status, 403, `${name} without x-prism-admin`);
    assert.equal((await r.json()).error, "send the x-prism-admin: 1 header");
  }
  assert.equal(upstreamCalls, 0, "an unauthorized ping must not reach upstream");

  const admin = { "x-prism-admin": "1" };
  const ping = await fetch(`${base}/ping`, { method: "POST", headers: admin });
  assert.equal(ping.status, 200);
  assert.equal((await ping.json()).results[0].ok, true);
  assert.equal(upstreamCalls, 1);

  const addKey = await fetch(`${base}/keys`, { method: "POST", headers: admin, body: '{"add":"sk-extra"}' });
  assert.equal(addKey.status, 200);
  assert.equal((await addKey.json()).keys.length, 2);

  const saved = await fetch(`${base}/gateways`, {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ id: "other", label: "Other", upstream: "http://127.0.0.1:9/v1", protocol: "openai-compatible" }),
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).gateways.length, 2);
  const deleted = await fetch(`${base}/gateways/other`, { method: "DELETE", headers: admin });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).gateways.length, 1);
});

test("Key reveal requires x-prism-admin and refuses any Origin header", async (t) => {
  const base = await startProxy(t, (req, res) => { req.resume(); res.end("{}"); });
  const reveal = (headers = {}) => fetch(`${base}/keys/reveal?slot=1`, { headers });

  let r = await reveal();
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, "send the x-prism-admin: 1 header");

  r = await reveal({ "x-prism-admin": "1" });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), null, "a loopback reveal must not reflect an origin");
  const revealed = await r.json();
  assert.equal(revealed.slot, 1);
  assert.equal(revealed.key, "test");

  r = await reveal({ "x-prism-admin": "1", origin: "null" });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get("access-control-allow-origin"), null);
  r = await reveal({ "x-prism-admin": "1", origin: "http://evil.example" });
  assert.equal(r.status, 403);
});

test("All keys disabled refuses the request instead of forwarding the client's credential", async (t) => {
  let upstreamCalls = 0;
  let forwardedAuth = null;
  const base = await startProxy(t, (req, res) => {
    upstreamCalls++;
    forwardedAuth = req.headers.authorization;
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end('{"usage":{"input_tokens":1,"output_tokens":1}}');
  });

  const disabled = await fetch(`${base}/keys`, {
    method: "POST", headers: { "x-prism-admin": "1" }, body: '{"disable":1}',
  });
  assert.equal(disabled.status, 200);

  const r = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-secret" },
    body: JSON.stringify({ model: "gpt-6.2-astra", input: "ping" }),
  });
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.error.code, "keys_disabled");
  assert.match(body.error.message, /disabled/i);
  assert.equal(upstreamCalls, 0, "a disabled pool must not send the client's credential upstream");
  assert.equal(forwardedAuth, null);
});

test("A multi-byte character split across SSE chunks survives reasoning aliasing", async (t) => {
  const event = (obj) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;
  const payload = Buffer.from(event({ type: "response.reasoning_summary_text.delta", delta: "é" }) +
    event({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }));
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Split inside the two-byte UTF-8 sequence for "é" (0xC3 0xA9).
    const split = payload.indexOf(0xc3) + 1;
    res.write(payload.subarray(0, split));
    setTimeout(() => res.end(payload.subarray(split)), 25);
  });

  const r = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.2-sol", input: "ping", stream: true }),
  });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.match(text, /response\.reasoning\.delta/);
  assert.match(text, /é/);
  assert.doesNotMatch(text, /\uFFFD/, "a split UTF-8 sequence must not become a replacement character");
});

test("Gateway discovery rejects non-http upstream schemes before fetching", async (t) => {
  let modelFetches = 0;
  const models = createServer((req, res) => {
    modelFetches++;
    res.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"gpt-4.1"}]}');
  });
  models.listen(0, "127.0.0.1");
  await once(models, "listening");
  t.after(() => models.close());
  const base = await startProxy(t, (req, res) => { req.resume(); res.end("{}"); });

  const discover = (upstream) => fetch(`${base}/gateways/discover`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-prism-admin": "1" },
    body: JSON.stringify({ upstream }),
  });
  for (const upstream of ["file:///etc/passwd", "data:application/json,%7B%7D"]) {
    const r = await discover(upstream);
    assert.equal(r.status, 400, `${upstream} must be rejected`);
    assert.match((await r.json()).error, /http/i);
  }
  assert.equal(modelFetches, 0, "an unsupported scheme must be rejected before fetch");

  const ok = await discover(`http://127.0.0.1:${models.address().port}/v1`);
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).models, ["gpt-4.1"]);
  assert.equal(modelFetches, 1);
});

test("GLM requests clamp unsupported thinking parameters instead of failing", async (t) => {
  const bodies = [];
  const base = await startProxy(t, (req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}');
    });
  });
  const post = (extra) => fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "z/glm-5.4", messages: [{ role: "user", content: "hi" }], max_tokens: 8, ...extra }),
  });

  let r = await post({ reasoning_effort: "medium", enable_thinking: false });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(bodies[0].reasoning_effort, "high", "unsupported effort is mapped to an accepted level");
  assert.equal("enable_thinking" in bodies[0], false, "thinking cannot be disabled on GLM 5.x");

  r = await post({ reasoning_effort: "max", thinking: { type: "disabled" } });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(bodies[1].reasoning_effort, "max");
  assert.deepEqual(bodies[1].thinking, { type: "enabled" });
});

test("Compaction requests drop image parts before going upstream", { timeout: 15000 }, async (t) => {
  const bodies = [];
  const base = await startProxy(t, (req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}');
    });
  });
  const prompt = "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.";
  const image = { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(2000) } };

  // chat completions compaction request
  let r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "gpt-6-sol", stream: false, messages: [
      { role: "user", content: [{ type: "text", text: "look" }, image] },
      { role: "assistant", content: "saw" },
      { role: "user", content: prompt },
    ] }),
  });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(JSON.stringify(bodies[0]).includes("image_url"), false, "chat compaction body has no image parts");
  assert.ok(bodies[0].messages[0].content.some(p => p.type === "text" && p.text.includes("image omitted during compaction")));

  // Responses API compaction request: input_image becomes input_text
  r = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "gpt-6-sol", stream: false, input: [
      { role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64," + "B".repeat(2000) }] },
      { role: "user", content: [{ type: "input_text", text: prompt }] },
    ] }),
  });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(JSON.stringify(bodies[1]).includes("input_image"), false, "responses compaction body has no input_image parts");
  assert.ok(bodies[1].input[0].content.some(p => p.type === "input_text" && p.text.includes("image omitted during compaction")));

  // ordinary request keeps its images
  r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "gpt-6-sol", stream: false, messages: [
      { role: "user", content: [{ type: "text", text: "look" }, image] },
      { role: "user", content: "hi" },
    ] }),
  });
  assert.equal(r.status, 200);
  await r.text();
  assert.ok(JSON.stringify(bodies[2]).includes("image_url"), "ordinary turn keeps its image");
});

test("A buffered chat stream with finish_reason but no [DONE] is committed, not retried", { timeout: 15000 }, async (t) => {
  let attempts = 0;
  const base = await startProxy(t, (req, res) => {
    attempts++;
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
  }, { PRISM_PROXY_BUFFER: "1" });
  const reply = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "z/glm-5.4", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(reply.status, 200);
  const text = await reply.text();
  assert.equal(attempts, 1, "the finished stream is not retried");
  assert.match(text, /"finish_reason"\s*:\s*"stop"/);
  assert.ok(text.includes("[DONE]"), "missing [DONE] is appended");
});

test("A chat stream ending with [DONE] but no finish_reason gets one inserted before [DONE]", { timeout: 15000 }, async (t) => {
  const base = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    res.end("data: [DONE]\n\n");
  });
  const reply = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "z/glm-5.4", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(reply.status, 200);
  const text = await reply.text();
  const fin = text.indexOf('"finish_reason"');
  const done = text.indexOf("[DONE]");
  assert.ok(fin > 0 && done > fin, `finish_reason must come before [DONE]: ${text.slice(-200)}`);
  assert.equal((text.match(/"finish_reason"/g) || []).length, 1, "exactly one finish_reason chunk");
});

test("A Responses API developer role is rewritten to system before forwarding", { timeout: 15000 }, async (t) => {
  const bodies = [];
  const base = await startProxy(t, (req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  const r = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client" },
    body: JSON.stringify({ model: "kimi-k3.1-pro", stream: false, input: [
      { role: "developer", content: [{ type: "input_text", text: "You are helpful." }] },
      { role: "user", content: [{ type: "input_text", text: "hi" }] },
    ] }),
  });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(bodies[0].input[0].role, "system");
  assert.equal(bodies[0].input[1].role, "user");
});
