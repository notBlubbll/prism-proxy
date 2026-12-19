// Composes the Prism tab: ring header and share rail, then the tile map, the
// time strip, the model rows and the limits, laid out like OpenCode's Context
// page. Everything here is synchronous: data arrives through env.state.
const ui = require("@opencode/ui");
const palette = require("./palette");
const { buildView } = require("./shape");
const fmt = require("./format");
const charts = require("./charts");
const ledger = require("./ledger");
const { LINE, MICRO, compact, gap, inlineDot, modeBtn, sectionHeader, statusCard } = require("./shared");
const { focusMatches } = require("./charts");

const WINDOWS = ["24u", "24h", "7d", "30d", "all"];
const QUOTA_NAMES = { minute: "per-minute", fiveHour: "5-hour", week: "weekly" };

function header(env, view, v) {
  const state = env.state;
  const hero = v.hero;
  const total = v.totals.input + v.totals.output;
  const plan = hero.pct != null
    ? (v.planRows.find((r) => r.id === hero.window) || (hero.window === "minute" ? v.rateRows.find((r) => r.id === "rpm") : null))
    : null;
  const heroHelp = plan
    ? `${fmt.fmtPct(Math.min(100, hero.pct))} of your ${QUOTA_NAMES[hero.window] || plan.label} quota used (${plan.fieldLabel || "requests"}). Resets in ${fmt.fmtCountdown(plan.resetSec)}.`
    : "Tokens sent and received in this window. The proxy reports no plan quota.";
  const hasPct = hero.pct != null;
  // With a plan percentage the ring leads; without one the token count does,
  // and the request count takes the slot the tokens would have used.
  const headline = hasPct ? fmt.fmtPct(Math.min(100, hero.pct)) : `${fmt.fmtTokens(total)} tokens`;
  const requests = Math.round(v.totals.requests);
  const second = hasPct ? `${fmt.fmtTokens(total)} tokens` : `${requests} request${requests === 1 ? "" : "s"}`;

  const left = ui.row({ align: "center", gap: 0, shrink: true, minW: 0, help: heroHelp }, compact([
    hasPct && ui.progressCircle({ appearance: "indicator", size: 16, strokeWidth: 2, percentage: Math.max(0, Math.min(100, hero.pct)), overlay: "surface-press" }),
    hasPct && gap(7),
    ui.text(headline, { size: 16, weight: "medium", lineHeight: 20, tracking: -0.04, tabular: true, color: "text-chrome", noWrap: true }),
    gap(7),
    inlineDot(),
    gap(7),
    ui.text(second, { ...LINE, tabular: true, color: "text-muted", noWrap: true }),
    gap(7),
    inlineDot(),
    gap(7),
    ui.text(`Cache hit ${fmt.fmtPct2(v.totals.cachedPct)}`, { ...MICRO, tabular: true, color: "text-faint", noWrap: true }),
  ]));

  // The usage window, where the Context page keeps its Raw and export buttons.
  const right = ui.row({ gap: 2, align: "center", shrink: false }, WINDOWS.map((win) => modeBtn(view, `pw-${win}`, fmt.windowLabel(win), state.win === win, () => {
    state.win = win;
    env.refresh();
    env.reload();
  })));

  return ui.row({ key: "prism-head", w: "full", align: "center", justify: "between", gap: 8 }, [left, right]);
}

// A thin proportional bar: each model's share of the window's tokens.
function rail(env, pal, v) {
  const state = env.state;
  if (v.rail.length === 0) return ui.box({ key: "prism-rail", w: "full", h: 4, radius: 1.5, fill: "surface-2", shrink: false });
  const focus = state.selected || state.focus;
  const bigIds = new Set(v.tileItems.map((t) => t.id).filter((id) => id !== "__other"));
  const segs = v.rail.map((seg, i) => {
    const cat = pal.family(seg.family);
    const lit = focusMatches(focus, seg.id, bigIds);
    return ui.box({
      key: `rs-${i}`,
      grow: seg.value,
      h: 4,
      radius: 1,
      fill: lit && focus ? "surface-inverse" : cat.dotHex,
      opacity: focus == null ? 0.92 : lit ? 1 : 0.3,
    });
  });
  return ui.frame({ key: "prism-rail", w: "full", h: 8, shrink: false, help: "Each model's share of the window's tokens" }, [
    ui.box({ pin: { left: 0, right: 0, top: 2 }, h: 4, radius: 1.5, fill: "surface-2" }),
    ui.row({ pin: { left: 0, right: 0, top: 2 }, h: 4, gap: 1, align: "center" }, segs),
  ]);
}

function body(env, view, pal, v, innerW, padX) {
  const state = env.state;
  const page = (parts) => ui.col({ key: "prism-body", w: "full", px: padX, pt: 10, pb: 18, gap: 9 }, parts);

  if (state.status === "error" || state.status === "loading") {
    const failed = state.status === "error";
    return page([statusCard(view, failed ? "prism-error" : "prism-loading",
      failed ? "Prism's proxy didn't answer" : "Loading usage",
      failed ? state.error : "Reading the proxy's usage log.",
      failed ? { label: "Retry", onPress: () => env.reload() } : null)]);
  }

  const total = v.totals.input + v.totals.output;
  const parts = [header(env, view, v), rail(env, pal, v)];
  if (v.rows.length === 0) {
    parts.push(statusCard(view, "prism-empty", "No requests in this window", "Usage appears here as soon as a request goes through the proxy.", null));
  } else {
    parts.push(charts.buildTiles(env, view, pal, v, innerW));
    parts.push(charts.buildStrip(env, view, pal, v, innerW));
    parts.push(ui.col({ key: "sec-models", w: "full", gap: 4 }, [
      sectionHeader("hdr-models", "Models", ui.text(fmt.fmtTokens(total), { ...MICRO, tabular: true, color: "text-faint" })),
      ledger.buildModels(env, view, pal, v, innerW),
    ]));
  }
  parts.push(ui.col({ key: "sec-limits", w: "full", gap: 4 }, [sectionHeader("hdr-limits", "Limits"), ledger.buildLimits(env, view, pal, v, innerW)]));
  return page(parts);
}

function render(env, view, props) {
  const state = env.state;
  if (env.onRender) env.onRender(props || {});

  const width = (props && props.width) || 440;
  const padX = width < 380 ? 14 : 20;
  const innerW = Math.max(210, Math.floor(width - padX * 2));
  const pal = palette.resolve(env.Theme);
  const cols = innerW >= 520 ? 48 : innerW >= 380 ? 36 : 26;
  const ready = state.status === "ready" && state.usage;
  const win = WINDOWS.includes(state.win) ? state.win : "24h";
  const seriesWindow = win === "all" ? "30d" : win;
  const v = ready ? buildView({
    usage: state.usage,
    status: state.statusReport,
    limits: state.limits,
    series: state.seriesWindow === seriesWindow ? state.series : null,
    win,
    timeMode: state.timeMode,
    cols,
    now: state.updated,
  }) : null;

  const version = [state.status, state.rev, pal.key, innerW, win, state.timeMode, state.selected || "", state.focus || "", state.showAll ? 1 : 0].join(":");
  const content = view.Memo("prism-content", version, () => (v ? body(env, view, pal, v, innerW, padX) : body(env, view, pal, null, innerW, padX)));
  return ui.col({ key: "prism-tab", w: "full", h: "full", pt: 6 }, [
    ui.col({ key: "prism-scroll", w: "full", grow: 1, minH: 0, scrollY: true }, [content]),
  ]);
}

module.exports = { render };
