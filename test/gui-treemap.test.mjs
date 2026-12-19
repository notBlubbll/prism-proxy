import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGui } from "./gui-harness.mjs";

const { layoutTreemap } = await loadGui("treemap.js");

const items = [{ id: "a", value: 60 }, { id: "b", value: 30 }, { id: "c", value: 10 }];

function overlaps(p, q) {
  return p.x < q.x + q.w - 1e-6 && q.x < p.x + p.w - 1e-6 && p.y < q.y + q.h - 1e-6 && q.y < p.y + p.h - 1e-6;
}

test("tiles cover the box exactly, in value order, without overlapping", () => {
  const rects = layoutTreemap(items, 0, 0, 400, 100);
  assert.deepEqual(rects.map((r) => r.item.id), ["a", "b", "c"]);
  assert.ok(Math.abs(rects.reduce((n, r) => n + r.w * r.h, 0) - 40000) < 1, "the tiles fill the box");
  const [a] = rects;
  assert.ok(Math.abs((a.w * a.h) / 40000 - 0.6) < 0.01, "the biggest item takes its share of the area");
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) assert.equal(overlaps(rects[i], rects[j]), false, `${rects[i].item.id} overlaps ${rects[j].item.id}`);
});

test("a single item fills the whole box", () => {
  const [only] = layoutTreemap([{ id: "solo", value: 5 }], 0, 0, 300, 88);
  assert.equal(only.w, 300);
  assert.equal(only.h, 88);
});

test("items without a value are skipped and an empty list yields nothing", () => {
  assert.deepEqual(layoutTreemap([{ id: "a", value: 0 }, { id: "b", value: 5 }], 0, 0, 100, 50).map((r) => r.item.id), ["b"]);
  assert.deepEqual(layoutTreemap([], 0, 0, 100, 50), []);
});

test("the offset places every tile inside the given box", () => {
  for (const r of layoutTreemap(items, 10, 20, 100, 50)) {
    assert.ok(r.x >= 10 - 1e-6 && r.x + r.w <= 110 + 1e-6);
    assert.ok(r.y >= 20 - 1e-6 && r.y + r.h <= 70 + 1e-6);
  }
});

test("many small items still produce usable rectangles", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, value: 12 - i }));
  const rects = layoutTreemap(many, 0, 0, 440, 88);
  assert.equal(rects.length, 12);
  for (const r of rects) assert.ok(r.w > 0 && r.h > 0);
});
