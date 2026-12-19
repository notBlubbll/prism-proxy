import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGui } from "./gui-harness.mjs";

const { resolve, FAMILIES } = await loadGui("palette.js");

const TOKENS = {
  "bg-base": "#161616", surface1: "", surface: "",
  "surface-1": "#1d1d1d", "surface-2": "#262626", "surface-3": "#303030",
  "border-base": "#343434", "text-chrome": "#ececec", "text-muted": "#b4b4b4", "text-faint": "#8a8a8a",
  "status-success": "#7fbf5f", "status-warning": "#f59e0b", "status-info": "#60a5fa",
  "avatar-purple": "#a78bfa", "avatar-pink": "#f472b6", "avatar-orange": "#fb923c",
  "avatar-yellow": "#facc15", "avatar-cyan": "#22d3ee", "avatar-blue": "#3b82f6",
};
delete TOKENS.surface1;
delete TOKENS.surface;

const makeTheme = (dark) => ({ Current: () => ({ id: "oc-2" }), IsDark: () => dark, Resolve: (token) => TOKENS[token] || "#808080" });

function luminance(hex8) {
  const c = [1, 3, 5].map((i) => parseInt(hex8.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("every family gets opaque hex colours and its own ink", () => {
  const pal = resolve(makeTheme(true));
  assert.ok(FAMILIES.length >= 9);
  for (const id of FAMILIES) {
    const cat = pal.family(id);
    for (const key of ["dotHex", "iconHex", "fillHex"]) assert.match(cat[key], /^#[0-9a-f]{8}$/, `${id}.${key}`);
    assert.notEqual(cat.dotHex, cat.fillHex, `${id} ink differs from its tile fill`);
  }
  assert.notEqual(pal.family("claude").dotHex, pal.family("gpt").dotHex, "families are told apart by colour");
});

test("tile ink stays readable on its own tinted fill", () => {
  for (const dark of [true, false]) {
    const pal = resolve(makeTheme(dark));
    for (const id of FAMILIES) {
      const cat = pal.family(id);
      assert.ok(contrast(cat.iconHex, cat.fillHex) >= 4.5, `${id} icon on fill contrast ${contrast(cat.iconHex, cat.fillHex).toFixed(1)} (dark=${dark})`);
    }
  }
});

test("the palette is cached per theme and scheme", () => {
  const theme = makeTheme(true);
  assert.equal(resolve(theme), resolve(theme));
  assert.notEqual(resolve(theme), resolve(makeTheme(false)));
  assert.equal(resolve(theme).key, "oc-2:true");
});

test("an unknown family falls back to the neutral one", () => {
  const pal = resolve(makeTheme(true));
  assert.equal(pal.family("nope"), pal.family("other"));
});
