# prism-proxy

An OpenCode V2 plugin and standalone daemon for the PrismRouter
(`claude.c00l.site`) Doway and root endpoints. It adds a **global 30 requests/minute** and
**10M tokens/minute** sliding window per key, so OpenCode's fan-out (subagents,
retries, parallel tool calls) queues instead of hitting the gateway's `429`.
It also owns the credentials through a small key pool.

The request body (including the model id) is forwarded byte-exact. The proxy
does not rewrite prompts or model names.

## Why

PrismRouter meters the whole key, not each model: `30 requests per minute` plus
a token budget. OpenCode fans out requests and surfaces the `429` as a failed
turn. The proxy estimates each request's size, reserves a slot in both windows,
waits for room, and forwards only when the budget allows it.

## Limits

| Window | Default | Env |
| --- | --- | --- |
| Requests | 30 / 60s per key | `PRISM_PROXY_GLOBAL_LIMITS` |
| Tokens | 10,000,000 / 60s per key | `PRISM_PROXY_GLOBAL_TOKEN_LIMITS` |

For a 30 RPM key the normal target is 25, with pacing starting above 20 at the default 80% threshold. Two burst credits allow a 26th and 27th request if the full session forecast is at most 250k tokens and 20% token headroom remains. Credits refill when usage falls to 23 or fewer. Retries also need a slot.

For identified text sessions, admission budgets twice the larger of the estimated full input and the session's latest observed input-plus-output count, plus the explicit output budget. The proxy keeps 20% token headroom when possible. Under contention, smaller eligible requests go first; the focused Desktop session can take precedence when both fit. After three bypasses or five seconds of waiting, an older request can only be passed without delaying its estimated start. Requests within a session stay ordered. An oversized forecast waits for an empty token window. Forecasts do not increase usage or billing.

In the Prism usage panel, **Pause until quiet** holds new requests from the selected session and its descendants; open streams finish normally. The family resumes after five seconds without competing queued work on its keys, after one minute, or with **Resume now**. Use `/prism-background <question>` for a single low-priority turn. Background turns can use spare capacity and do not inherit the Desktop focus preference. The session list shows queued estimates and the next waiting session on each key.

The windows are global across models. Per-model limits are available with
`PRISM_PROXY_LIMITS` and `PRISM_PROXY_TOKEN_LIMITS` (format `model=30/60s`).
Each attempt reserves the estimated input plus the requested output budget.
Reported usage can increase that reservation. If PrismRouter sends a key-wide
429, the proxy pauses new requests on that key for the advertised delay and
retries the rejected request. Rejected attempts count toward RPM but release
their token reservation.

## Install

```sh
git clone https://github.com/notBlubbll/prism-proxy.git
cd prism-proxy
cp keys.json.example keys.json   # then paste the key
node index.js                    # or: bun index.js
```

`keys.json` is git-ignored. Send bare, case-sensitive model IDs to
`http://127.0.0.1:17334/v1`. The proxy sends GPT chat models to `/doway/v1`
and the following IDs to `/v1` on the same PrismRouter host:

| Local endpoint | Root model IDs |
| --- | --- |
| `/v1/messages` | `claude-opus-4-5`, `claude-sonnet-4-6`, `claude-sonnet-5`, `prism/auto-jb` |
| `/v1/chat/completions` | `deepseek-v4-flash`, `deepseek-v4-pro`, `Kimi-K2.6`, `Kimi-K2.7-Code`, `grok-4.7`, `fas/deepseek-v4.1-flash-1017`, `fas/glm-5.2`, `fas/glm-5.3-flash`, `fas/qwen-3.8-27b-uncensored`, `prism/auto`, `prism/auto-human`, `prism/caveman` |
| `/v1/images/generations`, `/v1/images/edits` | `gpt-image-2` |

`GET /v1/models` also includes these root IDs when the key's root catalog lists
them. The panel's default ping list covers the root models. PrismRouter can
remove a Doway model from a key's catalog; the panel then stops offering it and
the ping list never names it.

## OpenCode

Copy [`opencode.prism.json`](./opencode.prism.json) into your OpenCode config,
or merge its `providers.prism` block. It points at
`http://127.0.0.1:17334/v1` and ships the original nine models. The usage panel
adds any other model the proxy's `/v1/models` lists, so new root aliases appear
without editing the file.
Use `prism/gpt-image-2` for image generation; it is not a session chat model.

### Prism image tool

The Prism server plugin registers a direct `prism_generate_image` tool for
requests to create an image. It takes a prompt and an optional output path,
and generates one PNG through the proxy using `gpt-image-2`. The result includes
the saved file and its path; without an output path it uses a unique file in the
system's OpenCode temporary directory. A specified parent directory must
already exist, and the tool never overwrites an existing file.

The tool honors OpenCode's `generate_image`, `edit`, and external-directory
permissions as applicable. Requests use the session's pinned proxy key and
normal rate limits and usage accounting. Image generation can incur charges.
This tool creates new images; it does not edit or accept reference images.
Older tool results with local file attachments are omitted from outgoing model
context so they cannot block a conversation; their saved files and path text
are left unchanged.

The provider's `apiKey` is `{env:PRISM_API_KEY}`. With a key in `keys.json` the
proxy replaces whatever the client sends, so the env var only needs to be
non-empty. Set it in the OpenCode server environment:

```powershell
[Environment]::SetEnvironmentVariable("PRISM_API_KEY", "unused-with-a-key-pool", "User")
```

Or put the real key there and leave `keys.json` empty.

The provider defaults to the Responses API for Doway; root models select their
own runtime. That matters for the GPT-6.x models: the chat
completions endpoint rejects function tools combined with reasoning
(`Function tools with reasoning_effort are not supported ...`), while the
Responses API accepts them. Responses-only models (`gpt-5*-codex`,
`gpt-5*-pro`) can be added to the `models` map as well.

Bare-major Claude IDs (`claude-sonnet-5`) reject the classic
`thinking: {type:"enabled"}` request. The usage panel's catalog transform gives
them `thinking: {type:"adaptive", display:"summarized"}`, marks them as
supporting per-turn effort, and adds `low`/`medium`/`high`/`xhigh`/`max`
variants. It does this for models already present in the config too, since a
bare-major model without the adaptive shape fails with
`output_config.effort requires a model that supports per-turn effort`.
The proxy also rewrites that classic shape to adaptive before forwarding, so a
session started before a config change keeps working.

Text requests stream by default: a request that omits `stream` is forwarded with
streaming enabled, while an explicit `stream: false` keeps a buffered reply.

If a text endpoint returns HTTP 502 or its connection resets before any response
bytes reach the client, the proxy waits and retries the same request. For HTTP 502
the delay is 1 second, then 5 seconds, then 10 seconds between subsequent attempts.
Rate-limit waits can delay dispatch further. Each attempt
uses a rate-limit slot. Canceling the request stops further retries. If a reset
interrupts a partially delivered answer, the proxy closes the stream without
replaying it. Other transient gateway errors are retried up to five times.

## Keys

`keys.json` supports up to 8 keys. The pool exists so a second key is a second
set of windows, but one key is the normal setup:

```json
{
  "keys": ["sk-ant-..."],
  "pins": {},
  "seen": {}
}
```

One session is pinned to one key and keeps using it. New sessions take the key
with the fewest live sessions. Pins expire after 14 days. `PRISM_PROXY_KEYS`
adds keys from the environment; `PRISM_PROXY_KEYS_FILE` moves the file.

`GET /keys` shows masked keys, pins and live sessions. `POST /keys` (with
`x-prism-admin: 1`) accepts `{"add":"..."}`, `{"set":1,"key":"..."}`,
`{"remove":1}` and `{"pin":{"session":"ses_...","key":1}}`.
`GET /keys/reveal?slot=1` (with `x-prism-admin: 1`) returns the full key to a
loopback client only, and refuses any request that carries an `Origin` header.

## Billing

`/usage` reports requests, input/output/cached/reasoning tokens, estimated USD
cost, time-to-first-token and decode speed per model. Prices come from
[models.dev](https://models.dev) (the `opencode` table, falling back to
`openai`), including model-specific context tiers. Claude cache reads and writes
and GPT Image 2 image-input tokens use their own rates when reported. Override a model's flat rates with:

```sh
PRISM_PROXY_PRICING="gpt-6.2-sol=2/10/0.1"
```

Costs are list-price estimates, not what PrismRouter bills.

## Endpoints

Management routes that change state or return secrets require the
`x-prism-admin: 1` header; `GET` routes do not.

- `GET /healthz` -> `prism-proxy OK`
- `GET /status` -> limits, queue, per-model counters, key slots, global window
- `GET /usage` -> 24u / 24h / 7d / 30d / all windows
- `GET /limits` -> plan quota progress: minute, 5-hour and week windows (requests, input, cache write/read, output, cost), with caps and reset times. It fetches the gateway's own `/usage` rate-limit list (falling back to `/limits` for older gateways, including a 429 cost/token limit response), refreshes after each completed request, and overlays its figures; local usage records are the fallback when neither endpoint is reachable.
- `GET /keys` -> masked pool and session pins
- `POST /keys` with `x-prism-admin: 1` -> add, set, remove, pin
- `GET /keys/reveal?slot=1` with `x-prism-admin: 1` -> full key, loopback only, no `Origin` header
- `GET /gateways` -> configured gateways
- `POST /gateways`, `DELETE /gateways/:id`, `POST /gateways/discover` with `x-prism-admin: 1` -> save, delete, discover models
- `POST /ping` with `x-prism-admin: 1` -> ping models
- `POST /admin/reload` with `x-prism-admin: 1` -> hot-reload `index.js`

## Env vars

| Var | Default | Meaning |
| --- | --- | --- |
| `PRISM_PROXY_PORT` | `17334` | listen port (127.0.0.1 only) |
| `PRISM_PROXY_UPSTREAM` | `https://claude.c00l.site/doway/v1` | upstream base URL |
| `PRISM_PROXY_KEYS` | - | comma list added to the pool |
| `PRISM_PROXY_KEYS_FILE` | `keys.json` | key/pin store |
| `PRISM_PROXY_GLOBAL_LIMITS` | `global=30/60s` | global request window |
| `PRISM_PROXY_GLOBAL_TOKEN_LIMITS` | `global=10000000/60s` | global token window |
| `PRISM_PROXY_PACE_START_PERCENT` | `80` | Above this projected per-key utilization, space requests by the tighter request or estimated token rate. `100` disables soft pacing; hard limits always apply. |
| `PRISM_PROXY_LIMITS` | empty | per-model request windows |
| `PRISM_PROXY_TOKEN_LIMITS` | empty | per-model token windows |
| `PRISM_PROXY_PRICING` | models.dev table | `model=in/out/cached` USD per 1M |
| `PRISM_PROXY_RL_BUDGET_MS` | `600000` | 429 wait ceiling per request |
| `PRISM_PROXY_VISION` | on | `0` disables caption fallback |
| `PRISM_PROXY_VISION_TARGETS` | empty | text-only models to caption for |
| `PRISM_PROXY_VISION_MODEL` | `gpt-5.4-nano` | captioning model |
| `PRISM_PROXY_VISION_PROMPT` | built-in | caption prompt override |
| `PRISM_PROXY_COMPACTION` | on | `0` disables compaction protection |
| `PRISM_PROXY_COMPACTION_MODEL` | `gpt-6.2-sol` | handoff for blocked summaries |
| `PRISM_PROXY_COMPACTION_MIN_BYTES` | `20000` | prompt size that marks a tool-less request as compaction |
| `PRISM_PROXY_OVERFLOW` | none | `from=to:wait` spill rules |
| `PRISM_PROXY_IMAGE_SHRINK_MB` | `8` | body size where the oldest images are replaced |
| `PRISM_PROXY_MAX_IMAGES` | `6` | max image parts kept in a request |
| `PRISM_PROXY_PING_TIMEOUT_MS` | `30000` | hard limit for one ping |
| `PRISM_PROXY_PING_WAIT_MS` | `180000` | slot wait for a ping |
| `PRISM_PROXY_PLAN` | built-in plan | JSON caps for `/limits`, e.g. `{"week":{"cost":300}}` |
| `PRISM_PROXY_PLAN_ANCHOR` | `2026-12-12T19:00:00Z` | ISO instant on a 5-hour quota boundary |
| `PRISM_PROXY_PLAN_START` | none | ISO instant the current plan's quota clock started; older history is ignored |

## One plugin: server and panel

`prism` is a single plugin package with two parts, loaded from one directory:

- **Server** (`index.js`, exporting `{ id: "prism", setup }`): the proxy itself —
  limiter, key pool, usage accounting, session scheduling, catalog sync and the
  panel's RPC surface (`prism.panel`: `usage`, `status`, `keysList`,
  `keysUpdate`, `ping`).
- **GUI** (`gui-experimental.cjs`): the **Prism usage** tab — summary cards, one
  row per model, a 24u / 24h / 7d / 30d / all switch, a refresh button, and a
  working composer pill.

Install the whole package into the global plugin directory and list it once:

```jsonc
// ~/.config/opencode/opencode.json(c)
{
  "plugins": [
    { "package": "./plugins/prism", "options": { "proxy": true } },
  ],
}
```

```sh
cp -r prism-panel-controls ~/.config/opencode/plugins/prism
opencode reload
```

`proxy` decides whether this machine serves Prism requests. Set `"proxy": true`
on the machine that runs the proxy (and holds `keys.json`), and `"proxy": false`
on a machine that only hosts the Desktop panel, so a second limiter and listener
never start there. Options also include `refreshMs` and, as a legacy local
fallback, `usageEndpoint`.

Open **Prism usage** from the session side panel's **+** menu. The panel renders
one **Working** pill for the session's active provider. Other usage panels can
contribute `{ id: providerID, show(input) }` to the GUI registry
`prism.working-providers` and omit their own pill while the `prism.working`
contract is active.

Note that OpenCode Desktop loads a plugin's GUI part from its **own** local
server, so the package must be installed on the Desktop machine too — with
`"proxy": false` when the proxy lives elsewhere. The panel reads through the
plugin's RPC on the session's own server, not a hard-coded `127.0.0.1`, so it
works when the panel and the proxy are on different machines.

## Multiple gateways, custom providers UI, limits, and auto router

You can use this plugin as a **universal local proxy** for any custom
OpenAI-compatible, OpenAI Responses, or Anthropic-compatible provider — either
directly from the Desktop panel UI or via `options.gateways` in `opencode.json`:

### Managing providers from the Desktop UI (no `opencode.json` edit required)

Click the **`+` (Add provider)** or **sliders (Configure provider)** icon in the
panel header to add, edit, or delete custom providers live:

- Configure **Display name**, **Provider ID**, **Upstream Base URL**, **API
  Protocol** (`openai-compatible`, `openai-responses`, or
  `anthropic-compatible`), an optional **API key** (stored locally in
  `keys.<id>.json`), custom **RPM / TPM / Tokens per day** limits, **Model IDs**
  (with a live **Fetch models** button that queries `<upstream>/models`), and an
  optional **Auto Router** with weighted preference & failover.
- Providers created in the UI are saved to `gateways.json` next to `keys.json`
  (git-ignored) and **automatically registered into OpenCode's model picker**
  via `ctx.provider.transform` + `ctx.provider.reload()` pointing at
  `http://127.0.0.1:17334/gw/<id>/v1` — no manual `opencode.json` provider block
  or restart required.

### Static configuration (`options.gateways`)

You can also pre-declare providers in `opencode.json` (or `PRISM_PROXY_GATEWAYS`
as a JSON array when running standalone):

```jsonc
{
  "plugins": [
    {
      "package": "./prism",
      "options": {
        "proxy": true,
        "gateways": [
          {
            "id": "prism",
            "label": "Prism usage",
            "upstream": "https://claude.c00l.site/doway/v1",
            "keysFile": "keys.json",
            "limits": { "rpm": 30, "tpm": 10000000, "tokensPerDay": null }
          },
          {
            "id": "openrouter",
            "label": "OpenRouter",
            "upstream": "https://openrouter.ai/api/v1",
            "keysFile": "keys.openrouter.json",
            "limits": { "rpm": 20, "tpm": 2000000, "tokensPerDay": 50000000 },
            "models": {
              "auto": {
                "id": "auto",
                "candidates": [
                  { "model": "anthropic/claude-sonnet-4.6", "weight": 10 },
                  { "model": "openai/gpt-5", "weight": 5 }
                ]
              }
            }
          }
        ]
      }
    }
  ]
}
```

- **Backward compatibility:** when `options.gateways` is omitted or empty, the
  plugin behaves identically to the single-provider PrismRouter setup (all
  existing `PRISM_PROXY_*` env vars, routes, and RPC calls are unchanged).
- **Routing & isolation:** all gateways share the same localhost listener
  (`127.0.0.1:17334`). The first gateway serves `/v1/...` (and `/gw/<id>/v1/...`);
  every additional gateway serves `/gw/<id>/v1/...` with its own upstream URL,
  key pool (`keys.<id>.json` by default, or `keysFile` / inline `keys`), usage
  history (`.prism-usage.<id>.json(l)`), rate limiters, and RPC scope
  (`{ "gateway": "<id>" }` on `usage`, `status`, `keysList`, `keysUpdate`,
  `ping`, plus `prism.panel/gateways` to list them).
- **Automatic Desktop tabs:** each configured gateway gets its own side-panel
  tab (and `+` menu / command entry) automatically, and an in-panel provider
  tab switcher appears whenever more than one gateway is active so you can
  switch views even on a Desktop-only (`"proxy": false`) machine.
- **Custom limits (`rpm`, `tpm`, `tokensPerDay`):** each gateway has independent
  per-key RPM, TPM, and optional `tokensPerDay` caps (`null` or `0` disables a
  cap). `tokensPerDay` uses a **rolling 24-hour window** (configurable via
  `limits.dayWindowMs`) rather than a midnight calendar reset, so it reuses the
  same sliding-window queue as RPM/TPM and avoids sudden burst cliffs at
  midnight. When exhausted, requests queue until older reservations age out of
  the window rather than immediately failing with 429. Also available via env
  var `PRISM_PROXY_GLOBAL_TOKENS_PER_DAY` (e.g. `global=50000000/24h`).
- **Auto router (`models.auto`):** optional per-gateway alias (default model id
  `"auto"`, overridable with `models.auto.id`) backed by a weighted list of
  candidate models:
  - **Weight convention:** **higher weight = more preferred** (e.g. weight `10`
    is preferred over weight `5`; equal weights preserve list order). Weights
    are strict preference ranks, not traffic-split percentages.
  - **Failover:** if a candidate returns a 5xx/502 or transport error, an
    auto-routed request immediately fails over mid-request to the
    next-highest-weight healthy candidate so the client turn succeeds.
  - **Cooldown & recovery:** consecutive failures on a candidate increment its
    failure streak; reaching `failureThreshold` (default `3`) marks it unhealthy
    for `cooldownMs` (default `60000` ms), doubling on repeated episodes up to
    `maxCooldownMs` (default `900000` ms / 15 min). Subsequent requests skip
    candidates in cooldown until the cooldown elapses (or an explicit success
    clears it immediately), then automatically recover back toward the
    highest-weight candidate. If all candidates are in cooldown, the one
    recovering soonest is chosen rather than refusing the request.
  - **Panel visibility:** `status.autoRouter` reports `{ id, active, preferred,
    reason, candidates }`, and the Desktop panel displays the active model and
    fallback reason whenever failover is active.

## Upgrading from the split `prism-proxy` + `desktop-usage-panel` setup

If your `opencode.json` still lists the old two-package setup — a server-only
`prism-proxy` plugin plus a separate GUI-only `desktop-usage-panel` plugin —
read this before touching anything else. The two packages have been merged
into one, described above in "One plugin: server and panel", and the old
layout is no longer maintained.

**Old `opencode.json`** (two entries, two directories):

```jsonc
{
  "plugins": [
    { "package": "./plugins/prism-proxy" },
    { "package": "./plugins/desktop-usage-panel" },
  ],
}
```

**New `opencode.json`** (one entry, one directory):

```jsonc
{
  "plugins": [
    { "package": "./plugins/prism", "options": { "proxy": true } },
  ],
}
```

### Steps

1. Install the merged package (this repo) into a fresh directory, e.g.
   `~/.config/opencode/plugins/prism`. Do not reuse the old
   `prism-proxy`/`desktop-usage-panel` directories as-is — the merged package's
   `index.js` and `gui-experimental.cjs` now live side by side and expect each
   other's files (`server/usage.js`, `queue-policy.mjs`) next to them.
2. Copy your state out of the **old `prism-proxy` directory** into the **new**
   one, so the key pool and usage history survive the migration:
   - `keys.json` (your real keys/pins — git-ignored, not in this repo)
   - `.prism-usage.json` and `.prism-usage.jsonl` (usage history)
   - `.prism-proxy.log`, if you care about old logs
3. Delete the two old plugin entries from `opencode.json` and add the single
   new one shown above. Set `"proxy": true` only on the machine that should run
   the proxy/listener and hold `keys.json`; set `"proxy": false` on any other
   machine that should only host the Desktop panel (see "One plugin: server
   and panel" above for why this matters when the panel and proxy are on
   different machines).
4. Remove the old `./plugins/prism-proxy` and `./plugins/desktop-usage-panel`
   directories once you've confirmed the new one works.

### Why this migration needs a real restart, not just a reload

This is the part that is easy to get wrong and silently miss: after this
migration, run a genuine **`opencode service restart`** (a new OS process),
not just `opencode reload` or a plugin hot-reload.

The reason is a singleton quirk in how the proxy's HTTP listener and its RPC
handlers connect to each other:

- `startServer()` in `index.js` pins the *real* HTTP listener and all the
  in-memory traffic state it accumulates (usage counters, key pool, session
  scheduling) to `globalThis.__prismProxyServer` — a true singleton that is
  created once per **process** and never re-created by a later reload.
- `ctx.rpc.register`, on the other hand, reruns on **every** plugin reload.
  Before this was fixed, each reload's RPC handlers were closures bound to
  whichever module instance ran at reload time — which, after the very first
  load, is disconnected from the original instance that actually owns the
  listener and the real state. The panel would then show `0`/stale data
  forever, because its RPC calls were silently reaching a dead, empty
  instance instead of the live one.
- The fix (`globalThis.__prismReporters`, set once by whichever instance first
  runs `startServer()`) makes every later reload's RPC handlers delegate back
  to the *original* instance's real functions and state, so reloads stay
  correct **within an already-running process**.
- What this fix cannot do is retroactively fix a process that is still
  running the *old*, split two-package code. Moving from `prism-proxy` +
  `desktop-usage-panel` to the merged `prism` package changes which files get
  loaded and from where; the only way to guarantee the running OpenCode
  process picks up the new merged package cleanly, with its RPC handlers and
  its listener pointing at the same live instance, is to start a brand new
  process via `opencode service restart`.

In short: for routine edits to an already-migrated `prism` package, a normal
file-watched reload is correct and a forced restart is unnecessary overhead —
but for *this* migration specifically, treat the restart as a required step,
not an optional one. Skipping it can leave you with a panel that looks
upgraded (new UI, no errors) while still reading stale state from the old
process.

## Files

- `index.js` - the plugin: proxy, limiter, key pool, usage accounting, multi-gateway routing, RPC surface
- `server/usage.js` - catalog sync, session scheduling and the model transform
- `server/gateway-config.js` - `options.gateways` validation and normalization
- `server/auto-router.js` - weighted candidate preference, failover and cooldown recovery
- `gui-experimental.cjs` - OpenCode Desktop sidebar panel (single & multi-gateway tabs)
- `queue-policy.mjs` - shared focus/background pacing policy
- `opencode.prism.json` - OpenCode provider block (kept for reference)
- `keys.json.example` - placeholder key file
- `keys.json` - real key, git-ignored
- `.prism-usage.json` / `.prism-usage.jsonl` - usage history, git-ignored
- `.prism-proxy.log` - log, git-ignored

## License

MIT
