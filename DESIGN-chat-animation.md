# PRISM Desktop — Chat Animation & SSE Pacer Integration Design

**Date:** 2026-12-05  
**Scope:** Merge `text-fade` plugin into the PRISM desktop `gui-experimental.cjs` plugin, port Android chat entrance animations, and expose SSE token-pacer controls.  
**Target files:** `prism-panel-controls/gui-experimental.cjs` (primary), potentially `prism-panel-controls/index.js` (no backend changes needed).  

---

## 1. Architecture Overview

The PRISM desktop plugin (`gui-experimental.cjs`) gains a **unified animation + streaming control layer** that runs alongside the existing usage panel. It is NOT a separate plugin tab — it is an **embedded section inside the existing PRISM side-panel**, inserted directly before the existing "Pacing threshold" UI (`paceBox`, ~line 1973).

### Three subsystems

| Subsystem | Source | Where it lives | Responsibility |
|-----------|--------|----------------|----------------|
| **Text & Block Fade** | Merged from `text-fade` plugin | Injected `<style>` + `MutationObserver` | Overrides desktop app's `markdown-word-enter` timing, adds stagger delays, and animates new markdown blocks (paragraphs, code blocks, lists) with `translateY(3px)` fade. |
| **Message Row Entrance** | Ported from Android | Injected CSS + `MutationObserver` | Detects brand-new `[data-timeline-row]` elements and animates them with `opacity: 0→1` + `translateY` lift. |
| **SSE Token Pacer UI** | New | Plain DOM sliders in the side-panel | Reads/writes the backend's mutable `paceMs` and `tokenBurst` values via HTTP `/pacing` or RPC `prism.panel.pacing`. |

### Data flow

```
┌─────────────────────────────────────────────┐
│  Desktop DOM (SolidJS reactive tree)        │
│  └── [data-timeline-row] (new message)      │
│  └── [data-streaming] host (markdown root)  │
│      └── [data-markdown-word] (words)       │
│      └── [data-markdown-block] (blocks)     │
└────────────────────┬────────────────────────┘
                     │ childList / subtree / characterData
                     ▼
┌─────────────────────────────────────────────┐
│  MutationObserver (single instance)         │
│  1. Detect new rows  → trigger row-enter    │
│  2. Detect streaming → trigger stagger      │
│  3. Detect blocks    → trigger block-enter  │
└────────────────────┬────────────────────────┘
                     │ rAF batch
                     ▼
┌─────────────────────────────────────────────┐
│  ONE injected <style>                       │
│  - `--tf-*` vars (merged text-fade)         │
│  - `--prism-*` vars (new row entrance)      │
│  - `@keyframes markdown-block-enter`        │
│  - `@keyframes prism-row-enter`             │
│  - `:root[data-motion=reduce]` overrides    │
└─────────────────────────────────────────────┘
```

---

## 2. Files to Modify

### Primary: `prism-panel-controls/gui-experimental.cjs`

All changes happen in this single prebuilt CJS bundle.

1. **Add RPC method definition** (~line 34, inside `panelRpc.methods`):
   Add `pacing: { input: panelObj, output: panelObj }` to the `panelRpc` contract so `ctx.client.rpc` can call the backend pacing endpoint (fallback to raw HTTP remains).

2. **HTTP helper reuse** (`httpJson`, ~line 54):
   The existing `httpJson` function is reused for `GET /pacing` and `POST /pacing` against `baseOrigin`.

3. **CSS injection + observer setup** (new module-level code, placed after existing imports):
   - `PRISM_ANIMATION_CSS` string
   - `ensureStyle()` / `removeStyle()`
   - `createAnimator(getPrefs)` factory (merges text-fade logic + row-entrance logic)
   - `applyAnimationVars(prefs)` / `removeAnimationVars()`

4. **Settings loader / saver** (new module-level code):
   - `loadAnimPrefs()` / `saveAnimPrefs()` operating on `localStorage` key `prism:chat-animation:v1`
   - Migration helper that reads legacy `text-fade:v2` on first boot

5. **Panel UI construction** (near ~line 1970, before existing `paceBox`):
   - `buildStreamingSection(prefs, onChange)` returns a DOM fragment with all sliders
   - `root.insertBefore(streamSection, paceBox)`

6. **Plugin teardown** (inside the existing returned disposal function at the end of `setup`):
   - Call `animator.stop()`
   - Call `removeStyle()` and `removeAnimationVars()`

### NOT modified

- `prism-panel-controls/index.js` — no backend work needed; the proxy already serves `/pacing` and `panelRpc.pacing`.
- `text-fade` plugin files — remain as-is for reference; they are superseded by this merge.

---

## 3. CSS to Inject

Injected as a single `<style id="prism-animation-style">` in `<head>`. All animation overrides use `!important` to win over the desktop app's own stylesheet, mirroring the text-fade approach.

```css
/* ── 1. Merged text-fade overrides ─────────────────────── */

[data-component="markdown"] :is([data-markdown-word], code)[data-markdown-enter] {
  animation-duration: var(--tf-text-ms, 350ms) !important;
  animation-delay: var(--tf-delay, 0ms) !important;
  animation-timing-function: cubic-bezier(0.25, 0.5, 0.6, 1) !important;
}

[data-component="markdown"][data-streaming] [data-component="markdown-code"] pre code > span[data-tf-enter] {
  animation: markdown-word-enter var(--tf-code-ms, 300ms) cubic-bezier(0.25, 0.5, 0.6, 1) both !important;
  animation-delay: var(--tf-delay, 0ms) !important;
}

[data-component="markdown"] [data-markdown-block][data-tf-block],
[data-component="markdown"] [data-component="markdown-code"][data-tf-block] {
  animation: markdown-block-enter var(--tf-block-ms, 280ms) cubic-bezier(0.25, 0.5, 0.6, 1) both !important;
  animation-delay: var(--tf-block-delay, 0ms) !important;
}

@keyframes markdown-block-enter {
  from { opacity: 0; transform: translateY(3px); }
  to   { opacity: 1; transform: translateY(0); }
}

/* ── 2. Message row entrance (ported from Android) ─────── */

[data-timeline-row][data-prism-enter] {
  animation: prism-row-enter var(--prism-row-ms, 200ms) cubic-bezier(0.4, 0.0, 0.2, 1) both;
}

@keyframes prism-row-enter {
  from { opacity: 0; transform: translateY(var(--prism-row-dy, 8px)); }
  to   { opacity: 1; transform: translateY(0); }
}

/* ── 3. Reduced motion ─────────────────────────────────── */

:root[data-motion="reduce"] [data-component="markdown"] [data-markdown-enter],
:root[data-motion="reduce"] [data-component="markdown"][data-streaming] [data-component="markdown-code"] pre code > span[data-tf-enter],
:root[data-motion="reduce"] [data-component="markdown"] [data-tf-block],
:root[data-motion="reduce"] [data-timeline-row][data-prism-enter] {
  animation: none !important;
}

/* ── 4. Panel UI styles (prism- prefix) ────────────────── */

.prism-streaming-section {
  border-top: var(--v2-border-border-muted, 1px solid rgba(128,128,128,0.25));
  padding: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.prism-streaming-header {
  font-size: 11px;
  font-weight: var(--font-weight-medium, 530);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--v2-text-text-muted);
}

.prism-streaming-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.prism-streaming-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}

.prism-streaming-label {
  font-size: 12px;
  color: var(--v2-text-text-base);
}

.prism-streaming-value {
  font-size: 11px;
  color: var(--v2-text-text-faint);
  font-variant-numeric: tabular-nums;
}

.prism-streaming-range {
  width: 100%;
  accent-color: var(--v2-interactive-idle);
}

.prism-streaming-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--v2-text-text-base);
  cursor: pointer;
}
```

**Rationale for `!important`:** The desktop app declares:
```css
[data-markdown-word][data-markdown-enter] { animation: .18s ease-out both markdown-word-enter }
```
To override its `animation-duration` and `animation-delay` we must use `!important`, because the desktop app's selector (`[data][data]`) has higher specificity than our single-attribute selectors. The text-fade plugin already proved this approach works without breaking the desktop app.

---

## 4. MutationObserver Design

### What it watches

```js
observer.observe(document.body, { childList: true, subtree: true, characterData: true });
```

Same scope as `text-fade`: `document.body` with full subtree. We cannot narrow the scope because the desktop app may mount new timeline rows or markdown hosts at any depth inside SolidJS portals or nested components.

### Batching strategy

Use a single `requestAnimationFrame` batch to avoid processing partial mutations and causing redundant reflows:

```js
let rafId;
function scheduleProcess() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    processPending();
  });
}
```

The observer callback (`onMutations`) only **collects** affected hosts/rows into two `Set` objects, then `scheduleProcess()` flushes them in the next frame.

### Detection logic

```
for each MutationRecord:
  if type === 'characterData':
    host = record.target.parentElement?.closest('[data-streaming]')
    if host: streamingHosts.add(host)

  if type === 'childList':
    // A. New nodes added
    for each addedNode:
      if addedNode.nodeType === 1:
        // 1. Direct timeline row
        if addedNode.matches('[data-timeline-row]'):
          newRows.add(addedNode)
        // 2. Timeline rows nested inside a fragment
        for row in addedNode.querySelectorAll('[data-timeline-row]'):
          newRows.add(row)
        // 3. Streaming host (markdown root)
        if addedNode.matches('[data-streaming]'):
          streamingHosts.add(addedNode)
        for host in addedNode.querySelectorAll('[data-streaming]'):
          streamingHosts.add(host)
    // B. The mutation target itself may be a streaming host
    host = record.target.closest?.('[data-streaming]')
    if host: streamingHosts.add(host)
```

### Animation triggering

**Row entrance (`processNewRows`)**
- Iterate `newRows`
- Skip if `row.hasAttribute('data-prism-enter')` — already animated or pre-existing before plugin load
- Skip if `row.closest('[data-streaming]')` is absent AND the row is extremely old (heuristic: if the row has no `[data-message-id]` or is outside the last 50 rows, ignore). This prevents re-animating all historical messages when the plugin loads.
- Add `data-prism-enter` immediately. CSS `animation` on `[data-prism-enter]` handles the rest.

**Text stagger (`processStreamingHosts`)**
- Identical logic to text-fade's `stagger(host)`:
  1. Run `animateBlocks(host)` for new `[data-markdown-block]` / `[data-component="markdown-code"]` elements
  2. Collect fresh `[data-markdown-word]` and code spans not yet in `seen` WeakSet
  3. Compute per-element delay: `delay = Math.round(i * Math.min(stagger, 260 / Math.max(1, count - 1)))`
  4. Set inline style `--tf-delay` and `data-tf-enter` on code spans

**Block entrance (`animateBlocks`)**
- Identical to text-fade: query `[data-markdown-block]:not([data-tf-block-seen])` and `[data-component="markdown-code"]:not([data-tf-block-seen])`
- Add to `seenBlocks` WeakSet, set `data-tf-block-seen`, compute block stagger via `index * stagger`, set `--tf-block-delay` and `data-tf-block`

### Avoiding conflicts with desktop app

- The desktop app animates `[data-markdown-word][data-markdown-enter]` using its own keyframe named `markdown-word-enter`.
- We do **NOT** override `animation-name` or `animation-fill-mode`. We only override `animation-duration`, `animation-delay`, and `animation-timing-function` with `!important`.
- This means the desktop app's keyframe definition stays in charge of *what* the animation looks like (opacity sweep), while we control *how long* and *when* it happens.
- `text-fade` has run successfully with this exact override strategy for months without reported conflicts.

---

## 5. Panel UI Design

### Insertion point

```js
// After existing panel construction, before paceBox (~line 1992)
const streamSection = buildStreamingSection(prefs, onAnimChange, onPacerChange);
root.insertBefore(streamSection, paceBox);
```

### DOM structure

```html
<div class="prism-streaming-section">
  <div class="prism-streaming-header">Streaming &amp; Animation</div>

  <!-- SSE Token Pacer (NEW) -->
  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Token pace</span>
      <span class="prism-streaming-value" id="prism-val-pace">40 ms</span>
    </div>
    <input id="prism-range-pace" type="range" class="prism-streaming-range"
           min="0" max="200" step="5" value="40" />
  </div>

  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Token burst</span>
      <span class="prism-streaming-value" id="prism-val-burst">5</span>
    </div>
    <input id="prism-range-burst" type="range" class="prism-streaming-range"
           min="1" max="20" step="1" value="5" />
  </div>

  <!-- Text Fade (merged from text-fade) -->
  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Text fade</span>
      <span class="prism-streaming-value" id="prism-val-text">350 ms</span>
    </div>
    <input id="prism-range-text" type="range" class="prism-streaming-range"
           min="0" max="600" step="10" value="350" />
  </div>

  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Code fade</span>
      <span class="prism-streaming-value" id="prism-val-code">300 ms</span>
    </div>
    <input id="prism-range-code" type="range" class="prism-streaming-range"
           min="0" max="600" step="10" value="300" />
  </div>

  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Stagger</span>
      <span class="prism-streaming-value" id="prism-val-stagger">70 ms</span>
    </div>
    <input id="prism-range-stagger" type="range" class="prism-streaming-range"
           min="0" max="100" step="5" value="70" />
  </div>

  <!-- Message Animation (ported from Android) -->
  <div class="prism-streaming-row">
    <label class="prism-streaming-toggle">
      <input id="prism-check-row" type="checkbox" checked />
      Enable message entrance
    </label>
  </div>

  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Entrance duration</span>
      <span class="prism-streaming-value" id="prism-val-row-ms">200 ms</span>
    </div>
    <input id="prism-range-row-ms" type="range" class="prism-streaming-range"
           min="50" max="400" step="10" value="200" />
  </div>

  <div class="prism-streaming-row">
    <div class="prism-streaming-head">
      <span class="prism-streaming-label">Lift distance</span>
      <span class="prism-streaming-value" id="prism-val-row-dy">8 px</span>
    </div>
    <input id="prism-range-row-dy" type="range" class="prism-streaming-range"
           min="0" max="12" step="1" value="8" />
  </div>
</div>
```

### Signals and interactivity

Inside `buildStreamingSection`, create SolidJS signals for live readout updates:

```js
const [textMs, setTextMs] = createSignal(prefs.textFade);
const [codeMs, setCodeMs] = createSignal(prefs.codeFade);
const [stagger, setStagger] = createSignal(prefs.stagger);
const [rowEnabled, setRowEnabled] = createSignal(prefs.messageEntrance.enabled);
const [rowMs, setRowMs] = createSignal(prefs.messageEntrance.duration);
const [rowDy, setRowDy] = createSignal(prefs.messageEntrance.translateY);
const [paceMs, setPaceMs] = createSignal(prefs.ssePacer.paceMs ?? 40);
const [tokenBurst, setTokenBurst] = createSignal(prefs.ssePacer.tokenBurst ?? 5);
```

**Event wiring:**
- Each range input listens to `"input"` → updates its signal → updates the readout `<span>` text content → triggers debounced save.
- The checkbox listens to `"change"` → toggles `rowEnabled` → sets `--prism-row-ms` to `0ms` when disabled (or removes `[data-prism-enter]` injection entirely).

**Debounced persistence:**
```js
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveAnimPrefs(prefs), 200);
}
```

**SSE pacer persistence is different:** it must post to the server immediately (or with a short debounce) rather than saving to `localStorage` alone. The localStorage copy acts as a cache for panel boot, but the source of truth is the backend.

```js
async function savePacer(body) {
  try {
    // Try RPC first, fall back to HTTP exactly like other panel calls
    await panel.pacing(body);
  } catch {
    await httpJson(baseOrigin + "/pacing", { method: "POST", body: JSON.stringify(body) });
  }
}
```

### Initialization flow

1. `loadAnimPrefs()` reads `prism:chat-animation:v1` from `localStorage`.
2. If missing, attempt migration from `text-fade:v2`.
3. Apply CSS vars immediately (`applyAnimationVars`).
4. Fetch current SSE pacer state from server (`GET /pacing` or RPC) and override cached defaults.
5. Create the animator instance and start observing.
6. Build panel UI with signal-driven readouts initialized from the merged prefs.

---

## 6. Settings Schema

### localStorage key

```
prism:chat-animation:v1
```

### Schema & defaults

```ts
interface AnimationPrefs {
  textFade: number;          // 0 – 600 ms
  codeFade: number;          // 0 – 600 ms
  stagger: number;           // 0 – 100 ms
  messageEntrance: {
    enabled: boolean;        // default true
    duration: number;        // 50 – 400 ms
    translateY: number;      // 0 – 12 px
  };
  ssePacer: {
    paceMs: number | null;   // 0 – 200 (clamped UI; backend allows 0–500)
    tokenBurst: number | null; // 1 – 20 (clamped UI; backend allows 1–1000)
  };
}
```

```js
const DEFAULT_PREFS = {
  textFade: 350,
  codeFade: 300,
  stagger: 70,
  messageEntrance: { enabled: true, duration: 200, translateY: 8 },
  ssePacer: { paceMs: null, tokenBurst: null }, // null means "fetch from server"
};
```

### Validation / clamping

```js
function clampMs(v, fallback = 0) {
  return Number.isFinite(v) && v >= 0 && v <= 600 ? v : fallback;
}
function clampStagger(v, fallback = 70) {
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : fallback;
}
function clampRowMs(v, fallback = 200) {
  return Number.isFinite(v) && v >= 50 && v <= 400 ? v : fallback;
}
function clampRowDy(v, fallback = 8) {
  return Number.isFinite(v) && v >= 0 && v <= 12 ? v : fallback;
}
function clampPaceMs(v) {
  return Number.isFinite(v) && v >= 0 && v <= 200 ? v : 40;
}
function clampTokenBurst(v) {
  return Number.isFinite(v) && v >= 1 && v <= 20 ? v : 5;
}
```

### CSS variable mapping

| Pref | CSS custom property | Applied to |
|------|---------------------|------------|
| `textFade` | `--tf-text-ms` | word spans |
| `codeFade` | `--tf-code-ms` | code spans |
| `codeFade * 0.9` (rounded) | `--tf-block-ms` | blocks (inherited from text-fade convention) |
| `messageEntrance.duration` | `--prism-row-ms` | row entrance animation duration |
| `messageEntrance.translateY` | `--prism-row-dy` | row entrance translateY distance |

---

## 7. Teardown Plan

When the plugin unloads (user disables PRISM, or desktop window closes, or plugin hot-reloads), the `setup()` disposal function must execute in this exact order:

1. **Disconnect observer**
   ```js
   animator.stop(); // disconnects MutationObserver
   ```

2. **Remove injected style**
   ```js
   const style = document.getElementById("prism-animation-style");
   if (style) style.remove();
   ```

3. **Remove CSS custom properties**
   ```js
   const root = document.documentElement.style;
   root.removeProperty("--tf-text-ms");
   root.removeProperty("--tf-code-ms");
   root.removeProperty("--tf-block-ms");
   root.removeProperty("--prism-row-ms");
   root.removeProperty("--prism-row-dy");
   // Also remove any inline --tf-delay / --tf-block-delay set on elements?
   // No — those are harmless without the stylesheet, and searching the whole tree is expensive.
   ```

4. **Cancel pending persistence timer**
   ```js
   clearTimeout(saveTimer);
   ```

5. **Drop panel references**
   ```js
   panel = undefined;
   disposed = true;
   ```

6. **WeakSets are garbage-collected naturally** — no manual cleanup needed for `seen`, `seenBlocks`, `newRows`, `streamingHosts`.

### Important: `data-prism-enter` attributes are NOT removed

Removing every `data-prism-enter` attribute from the timeline would require traversing the entire DOM on every unload. This is O(n) over all messages and is not worth the cost. The attribute is inert once the style tag is gone — it matches no rules and consumes negligible memory.

---

## 8. Edge Cases

### Reduced motion

The desktop app sets `data-motion="reduce"` on `:root` when the OS prefers reduced motion. Our injected CSS already contains:

```css
:root[data-motion="reduce"] [data-timeline-row][data-prism-enter] { animation: none !important; }
```

This disables row entrance, text fade, and block entrance simultaneously. No extra JS logic required.

### Theme switching / dark mode

All animations use `opacity` and `transform` — these are not color-dependent and do not need theme-aware values. The panel UI uses desktop app CSS variables (`--v2-text-text-base`, etc.) which adapt automatically to theme changes.

### Plugin reload while streaming

1. Old instance teardown removes style + disconnects observer.
2. New instance startup injects fresh style, creates fresh WeakSets, and restarts observer.
3. **Previously-entered words are NOT re-animated** because they are already in the `seen` WeakSet of the *old* instance, and that WeakSet is gone. However, the words still have `data-markdown-enter` from the desktop app, and since our new style re-applies immediately, any *new* words entering after reload will animate. This is acceptable — we intentionally do not want to re-animate old content.
4. **Previously-entered rows are NOT re-animated** because the new instance only checks for `data-prism-enter`, and old rows already have it. Good.

### Very long messages (1000+ words)

The stagger cap (`260 / (count - 1)`) ensures no word waits more than ~260ms to start fading, regardless of message length. This prevents users from staring at invisible text at the bottom of a long streaming response. This logic is inherited directly from text-fade.

### User flips "Enable message entrance" off mid-session

Set `--prism-row-ms: 0ms` dynamically. Since `[data-prism-enter]` is already on recent rows, the animation simply finishes instantly for any future rows (the CSS variable is read when the animation starts). This is graceful — no need to remove attributes.

### SSE pacer server unreachable

If both RPC and HTTP fail (e.g., proxy not running), show the cached `localStorage` values but add a subtle greyed-out state or tooltip: "Pacer state unavailable — check proxy connection." Do not throw or block the rest of the panel.

### Multiple gateway support

The existing panel already supports switching gateways. The SSE pacer settings are **global to the proxy process**, not per-gateway. Therefore the pacer sliders remain visible and functional regardless of which gateway is selected. The existing `baseOrigin` variable (used for HTTP fallbacks in the panel) is reused for `/pacing` calls.

---

## 9. What's NOT Possible

### 1. Smooth height growth (`animateContentSize` equivalent)

**Why:** Android's `animateContentSize` springs the row height as streamed text wraps to new lines. In the DOM, `height: auto` cannot be transitioned without `interpolate-size` (very new, likely unavailable in the desktop Electron build) or expensive `ResizeObserver` + explicit `min-height` manipulation that fights the browser layout engine.  
**Decision:** Skip. The desktop app already auto-scrolls to keep the new text visible.

### 2. Agent bubble glow (1.39s cubic surface reveal)

**Why:** Android's glow is implemented via Compose `Surface` elevation with a custom `drawBehind` shadow that pulses. A DOM equivalent would require multi-layer `box-shadow` animations on the assistant bubble container, which would conflict with the desktop app's existing bubble styling and theming system.  
**Decision:** Leave for a future dedicated polish pass if requested. Not part of this merge.

### 3. Auto-scroll following bottom 30% of gap per frame

**Why:** This is Android `LazyList` scroll semantics — it computes the distance to the final item and scrolls proportionally. The desktop app already has its own auto-scroll behavior tied to SolidJS reactivity and the chat viewport. Intercepting or replacing it would require monkey-patching SolidJS runtime internals, which is fragile.  
**Decision:** Skip. Rely on the desktop app's existing scroll-into-view behavior.

### 4. Message row cross-fade on replacement

**Why:** The desktop app replaces message content via SolidJS reconciliation: old DOM nodes are removed, new ones inserted. There is no "transition group" or FLIP animation system in place. Implementing a cross-fade would mean intercepting every DOM removal and insert, cloning nodes, and manually animating opacity overlap — extremely fragile and likely to desync with SolidJS's reactive updates.  
**Decision:** Skip. New rows fade in; replacements appear instantly (same as current desktop behavior).

### 5. Per-message stagger delays

**Why:** text-fade's stagger is per-batch inside a single streaming host. The Android "raise up" effect's stagger is actually emergent from row expansion + word fade combined. We do not implement a delay chain across *different* message rows because it would make multi-turn conversations feel sluggish.  
**Decision:** Row entrance is uniform per row; stagger is contained within the markdown content of a single row.

---

## Appendix A: Legacy Migration Path

On first read of `prism:chat-animation:v1`, if the key is missing:

```js
function migrateFromTextFade() {
  try {
    const raw = localStorage.getItem("text-fade:v2");
    if (!raw) return null;
    const old = JSON.parse(raw);
    return {
      textFade: clampMs(old.text, 350),
      codeFade: clampMs(old.code, 300),
      stagger: clampStagger(old.stagger, 70),
      messageEntrance: { ...DEFAULT_PREFS.messageEntrance },
      ssePacer: { ...DEFAULT_PREFS.ssePacer },
    };
  } catch { return null; }
}
```

Write the migrated object into the new key immediately so migration happens once only. Do not delete `text-fade:v2` — let the user uninstall the old plugin manually.

## Appendix B: Backend Pacer API Reference

```
GET  /pacing        → { paceMs: number, tokenBurst: number }
POST /pacing        → { paceMs?: number, tokenBurst?: number } → returns updated values
RPC  prism.panel.pacing(input) → same shape as above
```

Server-side clamping: `paceMs` 0–500, `tokenBurst` 1–1000.  
UI clamping: `paceMs` 0–200, `tokenBurst` 1–20 (intentionally narrower than backend limits to discourage extreme settings from the GUI).
