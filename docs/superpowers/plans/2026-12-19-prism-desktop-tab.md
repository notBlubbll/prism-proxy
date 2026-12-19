# Prism Desktop Tab (new plugin format, Context-style) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring back the Prism sidebar tab as a Desktop GUI plugin in the new `plugin.toml` format, redesigned to match OpenCode's built-in Context page.

**Architecture:** A `gui/` folder of CommonJS modules (no build step), structured like OpenCode's own `plugins/desktop/context` plugin: a thin `init.js` window half registers one panel and fetches data from the proxy's existing `prism.panel` RPC; pure modules shape data, lay out the tile map and derive theme colours; render modules compose `ui.*` nodes. One additive server method (`series`) supplies the time-binned usage the "Over time" strip needs.

**Tech Stack:** Desktop plugin API contract 1.15 (`plugin.defineWindow`, `ui.*`, `Server.RpcAsync`); Node built-in test runner (`node --test`); no dependencies.

**Spec:** Option "A. Usage overview only" approved in conversation on 2026-12-19 (user: "build sure"). Layout mirrors the Context page: ring header, share rail, tinted "Tokens by model" tiles, "Over time" strip (Requests Â· Tokens Â· Cost), "Models" rows with expandable details, "Limits" rows.

## Status

Built and verified on 2026-12-19: all tasks complete. Full suite 157/157 (node --test, 84 s). Real-payload render checked in every window and at 440 and 300 points wide with no contract problems. The tab is not yet deployed: the installed plugin still ships the legacy bundle.

## Global Constraints

- GUI files are plain CommonJS `.js` (host loads `plugin.toml`, `*.js|jsx|ts|tsx|json|html|css|wgsl`, `icons/**/*.svg` only). Target ES2021: no `#private` fields, no `static {}`.
- Every file under 2 MiB; no circular objects across the host boundary; no `Proxy`/`Symbol()` keys.
- `plugin.toml`: `id = "prism"`, `contract = "1.15"`, `entry = "init.js"`, `capabilities = ["server-rpc"]`.
- Render callbacks stay synchronous; async work goes through `task.spawn` and ends with a redraw signal.
- `package.json` `./gui-experimental` must point at `./gui/plugin.toml`; `files` includes `gui`.
- Colours are semantic tokens or `#RRGGBBAA` hex; icon names must exist in the host's `IconName` set.
- The installed plugin is not modified by this plan.

## Review Focus

1. Proxy not running or RPC failing: the tab shows a quiet error card with Retry, never a blank tab or a thrown error. (Task 7)
2. A window with no requests (e.g. "Today" early morning): empty card "No requests in this window", hero falls back to tokens, no `NaN`/`undefined` text. (Tasks 3, 7)
3. Old proxy without the `series`/`limits` methods (404 / rpc method missing): "Over time" and plan rows degrade to an explicit "needs a proxy update" line; the rest of the page works. (Tasks 1, 7)
4. Very large numbers (30d/all windows, 1.7B tokens, $910) and tiny ones (4 tokens, $0.000049, <0.1%): formatting stays short and never shows exponent notation. (Task 2)
5. Narrow panel width (below 380): tiles and rows adapt; no negative sizes; at least one model row visible. (Tasks 4, 7)

---

### Task 1: Server `series` method (additive)

**Files:**
- Modify: `index.js` (`windowStats` neighbourhood: add `seriesReport`; `ProxyRpc.methods`: add `series`; RPC handlers: add `series`; reporters bundle: add `seriesReport`, bump `REPORTERS_VERSION` to 5)
- Test: `test/proxy.test.mjs`

**Interfaces:**
- Produces: `seriesReport(gw, windowName = "24h", binCount = 36) -> { gateway, window, from, to, binMs, bins: Array<{ start, end, requests, tokens, cost, model }> } | null` (`null` for an unknown window). RPC `prism.panel.series` input `{ gateway?, window?, bins? }`.

- [x] **Step 1: Write the failing test** in `test/proxy.test.mjs`: "The series RPC bins a window's requests by time" â€” three recorded requests at known times; `series({ window: "24h", bins: 4 })` returns 4 bins, `requests` sum equals the window's, `tokens` = input + output per record, cost to 6 decimals, `model` is the bin's token-dominant model.
- [x] **Step 2: Run** `node --test --test-name-pattern="series RPC" test/proxy.test.mjs` â€” expect FAIL (method not registered).
- [x] **Step 3: Implement** `seriesReport` with the same window starts and skips (`RETIRED_PRICING`) as `usageReport`; cost via `recordCost`.
- [x] **Step 4: Run** the test â€” expect PASS; then the full `test/proxy.test.mjs`.
- [x] **Step 5: Commit** â€” skipped: this repo's work stays uncommitted by the user's current practice.

### Task 2: Formatting helpers

**Files:**
- Create: `gui/format.js`; Test: `test/gui-format.test.mjs`

**Interfaces:**
- Produces: `fmtTokens(n)`, `fmtPct(p)`, `fmtPct2(p)`, `fmtCost(c)`, `fmtMs(ms)`, `fmtTps(row)`, `windowLabel(win)`, `displayName(modelId)`, `familyOf(modelId)`.

- [x] **Step 1: Write failing tests** with the exact strings: `fmtTokens(0)="0"`, `842="842"`, `8500="8.5k"`, `104000="104k"`, `1900000="1.9M"`, `1721162581="1.7B"`; `fmtPct(0)="0%"`, `fmtPct(0.05)="<0.1%"`, `fmtPct(41.4)="41%"`; `fmtPct2(98.01)="98.01%"`; `fmtCost(0)="$0"`, `fmtCost(0.000049)="<$0.01"`, `fmtCost(1.864457)="$1.86"`, `fmtCost(910.196515)="$910.20"`; `fmtMs(597)="597 ms"`, `fmtMs(3907)="3.9 s"`, `fmtMs(73200)="1m 12s"`; `fmtTps({ avgTps: 93.5, tpsN: 18 })="94 tok/s"`, `fmtTps({ avgTps: 0, tpsN: 0 })="â€”"`; `displayName("z/glm-5.4")="glm-5.4"`, `displayName("claude-opus-4-5")="Claude Opus 4.5"`; `familyOf("gpt-6.1-terra")="gpt"`, `familyOf("blind/claude-opus-5-5")="claude"`.
- [x] **Step 2: Run** `node --test test/gui-format.test.mjs` â€” FAIL (module not found).
- [x] **Step 3: Implement** `gui/format.js` (CommonJS).
- [x] **Step 4: Run** â€” PASS.

### Task 3: View model

**Files:**
- Create: `gui/shape.js`; Test: `test/gui-shape.test.mjs`

**Interfaces:**
- Consumes: `format.familyOf`.
- Produces: `buildView({ usage, status, limits, series, win, timeMode, now }) -> { totals, hero, rail, tileItems, rows, bins, planRows, rateRows, stale }` where `hero = { pct: number|null, text, detail }`, `rows[i] = { id, name, family, tokens, share, requests, input, output, reasoning, cached, uncached, cachedPct, cost, avgTps, tpsN, ttftMs, ttftN, avgMs }` sorted by tokens desc, `bins = { cols, list: [{ h (0..1), value, family, requests, tokens, cost }], leftText, midText, rightText }`.

- [x] **Step 1: Write failing tests**: shares sum to 1 across rows; `uncached = input - cached`; models under 1.8% fold into one `__other` tile; hero uses the busiest plan window when `limits` is present and falls back to tokens when absent; empty window yields zero rows without throwing; bins normalise to the peak and pick the dominant family.
- [x] **Step 2: Run** â€” FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** â€” PASS.

### Task 4: Treemap layout and palette

**Files:**
- Create: `gui/treemap.js`, `gui/palette.js`; Test: `test/gui-treemap.test.mjs`, `test/gui-palette.test.mjs`

**Interfaces:**
- Produces: `layoutTreemap(items, x0, y0, w, h) -> [{ item, x, y, w, h }]` (items `{ id, value }`, value-descending order); `resolve(theme) -> { key, dark, family(id) -> { dotHex, iconHex, fillHex } }` where `theme` has `Current()`, `IsDark()`, `Resolve(token)`.

- [x] **Step 1: Write failing tests**: rects cover the area within 1 unit and never overlap; single item fills the box; zero-value items are skipped; palette returns 8-char hex for every family and caches by theme key.
- [x] **Step 2: Run** â€” FAIL. - [x] **Step 3: Implement**. - [x] **Step 4: Run** â€” PASS.

### Task 5: Render modules

**Files:**
- Create: `gui/charts.js` (tile tray, time strip), `gui/ledger.js` (row card, stat lines), `gui/panel.js` (page composition and states)

**Interfaces:**
- Consumes: Tasks 2â€“4; `ui.*` nodes with prop names valid for contract 1.15.
- Produces: `panel(env, view, props) -> UiNode`; env = `{ state, Server, Theme, Toast, Layout, refresh }`.

- [x] **Step 1â€“4:** covered by the Task 6 smoke test (no host available for unit tests).

### Task 6: Window half, manifest, package wiring, smoke test

**Files:**
- Create: `gui/init.js`, `gui/plugin.toml`, `test/gui-render.test.mjs`, `test/fixtures/ui-props.json`; Modify: `package.json` (exports, files)

- [x] **Step 1: Write the failing smoke test**: copy `gui/` to a temp dir as CommonJS with stub `@opencode/ui` / `@opencode/plugin` that record nodes; load `init.js`; call the window definition with a fake ctx; render the panel for every window Ã— time mode with fixture payloads and for loading / error / empty states; assert: no text contains `NaN`, `undefined`, `Infinity`; every `ui.icon` name is in the allowed set; every node's props are within the contract's prop list for that node; numeric layout props are finite and â‰¥ 0.
- [x] **Step 2: Run** â€” FAIL (no `gui/`).
- [x] **Step 3: Implement** `init.js` (state, 5 s refresh while the tab is active, `ctx.AddPanel`, `ctx.AddCommand`), `plugin.toml`, `package.json`.
- [x] **Step 4: Run** `node --test test/gui-render.test.mjs` â€” PASS.

### Task 7: Review Focus checks and full suite

- [x] Add fixture cases to the Task 6 test for Review Focus 1, 2, 3, 5; run the whole suite `node --test --test-timeout=30000` â€” expect all pass (113 + new).
- [x] Confirm `package.json` validity (`node -e "require('./package.json')"`) and that `gui/plugin.toml` parses with a TOML reader (`node -e` with a minimal parse or Python `tomllib` if available).
