import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoRouter, normalizeCandidates } from "../server/auto-router.js";

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

test("normalizeCandidates requires a non-empty array", () => {
  assert.throws(() => normalizeCandidates([]), /non-empty/);
  assert.throws(() => normalizeCandidates(null), /non-empty/);
});

test("normalizeCandidates requires a positive weight when one is given", () => {
  assert.throws(() => normalizeCandidates([{ model: "a", weight: 0 }]), /positive numeric weight/);
  assert.throws(() => normalizeCandidates([{ model: "a", weight: -1 }]), /positive numeric weight/);
});

test("normalizeCandidates defaults a missing weight to 1 (positive)", () => {
  assert.deepEqual(normalizeCandidates([{ model: "a" }]), [{ model: "a", weight: 1 }]);
});

test("pick() prefers the highest weight first (higher weight = more preferred)", () => {
  const router = new AutoRouter([
    { model: "low", weight: 1 },
    { model: "high", weight: 10 },
    { model: "mid", weight: 5 },
  ]);
  assert.equal(router.pick(), "high");
  assert.deepEqual(router.order.map((c) => c.model), ["high", "mid", "low"]);
});

test("equal weights keep original list order", () => {
  const router = new AutoRouter([
    { model: "first", weight: 5 },
    { model: "second", weight: 5 },
  ]);
  assert.deepEqual(router.order.map((c) => c.model), ["first", "second"]);
  assert.equal(router.pick(), "first");
});

test("fails over to the next-highest-weight candidate after the failure threshold", () => {
  const c = clock();
  const router = new AutoRouter([
    { model: "primary", weight: 10 },
    { model: "secondary", weight: 5 },
  ], { now: c.now, failureThreshold: 3 });

  router.reportFailure("primary");
  router.reportFailure("primary");
  assert.equal(router.pick(), "primary", "still healthy before the threshold is reached");

  router.reportFailure("primary");
  assert.equal(router.pick(), "secondary", "fails over once the streak reaches the threshold");
});

test("a report for a model outside the candidate list is a harmless no-op", () => {
  const router = new AutoRouter([{ model: "only", weight: 1 }]);
  assert.doesNotThrow(() => router.reportFailure("not-a-candidate"));
  assert.doesNotThrow(() => router.reportSuccess("not-a-candidate"));
  assert.equal(router.has("not-a-candidate"), false);
  assert.equal(router.has("only"), true);
});

test("recovers back to the preferred candidate once its cooldown elapses", () => {
  const c = clock();
  const router = new AutoRouter([
    { model: "primary", weight: 10 },
    { model: "secondary", weight: 5 },
  ], { now: c.now, failureThreshold: 1, cooldownMs: 1000 });

  router.reportFailure("primary");
  assert.equal(router.pick(), "secondary");

  c.advance(999);
  assert.equal(router.pick(), "secondary", "cooldown has not elapsed yet");

  c.advance(2);
  assert.equal(router.pick(), "primary", "automatically prefers primary again once healthy");
});

test("a real success clears the cooldown immediately, before the timer would", () => {
  const c = clock();
  const router = new AutoRouter([
    { model: "primary", weight: 10 },
    { model: "secondary", weight: 5 },
  ], { now: c.now, failureThreshold: 1, cooldownMs: 60000 });

  router.reportFailure("primary");
  assert.equal(router.pick(), "secondary");

  router.reportSuccess("primary");
  assert.equal(router.pick(), "primary", "a confirmed success recovers instantly, not after the full cooldown");
});

test("repeated unhealthy episodes back off exponentially, capped at maxCooldownMs", () => {
  const c = clock();
  const router = new AutoRouter([{ model: "only", weight: 1 }], {
    now: c.now, failureThreshold: 1, cooldownMs: 1000, maxCooldownMs: 3000,
  });

  router.reportFailure("only"); // episode 1: cooldown 1000ms, next scheduled at 2000
  assert.equal(router.state.get("only").cooldownUntil - c.now(), 1000);
  c.advance(1000);

  router.reportFailure("only"); // episode 2: cooldown doubles to 2000ms
  assert.equal(router.state.get("only").cooldownUntil - c.now(), 2000);
  c.advance(2000);

  router.reportFailure("only"); // episode 3: would double to 4000ms, capped at 3000ms
  assert.equal(router.state.get("only").cooldownUntil - c.now(), 3000);
});

test("when every candidate is unhealthy, pick() still returns one instead of nothing", () => {
  const c = clock();
  const router = new AutoRouter([
    { model: "a", weight: 10 },
    { model: "b", weight: 5 },
  ], { now: c.now, failureThreshold: 1, cooldownMs: 5000 });

  router.reportFailure("a");
  c.advance(1000);
  router.reportFailure("b"); // b's cooldown now ends later than a's

  const pick = router.pick();
  assert.ok(pick === "a" || pick === "b");
  // a's cooldown (started earlier) ends sooner, so it should be preferred.
  assert.equal(pick, "a");
});

test("describe() reports the active candidate, the preferred one, and why they differ", () => {
  const c = clock(5_000_000);
  const router = new AutoRouter([
    { model: "claude-sonnet-5", weight: 10 },
    { model: "claude-sonnet-4-6", weight: 5 },
  ], { now: c.now, failureThreshold: 1, cooldownMs: 60000 });

  let info = router.describe();
  assert.equal(info.active, "claude-sonnet-5");
  assert.equal(info.preferred, "claude-sonnet-5");
  assert.equal(info.reason, null);
  assert.equal(info.candidates.length, 2);
  assert.ok(info.candidates.every((cand) => cand.healthy));

  router.reportFailure("claude-sonnet-5");
  info = router.describe();
  assert.equal(info.active, "claude-sonnet-4-6");
  assert.equal(info.preferred, "claude-sonnet-5");
  assert.match(info.reason, /fallback: claude-sonnet-5 unhealthy since/);
  const primary = info.candidates.find((cand) => cand.model === "claude-sonnet-5");
  assert.equal(primary.healthy, false);
  assert.ok(primary.cooldownRemainingMs > 0);
});

test("has() reports candidate membership for callers deciding whether to report outcomes", () => {
  const router = new AutoRouter([{ model: "a", weight: 1 }, { model: "b", weight: 1 }]);
  assert.equal(router.has("a"), true);
  assert.equal(router.has("c"), false);
});

test("rejects duplicate model ids", () => {
  assert.throws(() => new AutoRouter([{ model: "a", weight: 1 }, { model: "a", weight: 2 }]), /duplicates model "a"/);
});

test("pickNext() skips already-tried candidates in weight order and returns null when exhausted", () => {
  const router = new AutoRouter([
    { model: "low", weight: 1 },
    { model: "high", weight: 10 },
    { model: "mid", weight: 5 },
  ]);
  const tried = new Set(["high"]);
  assert.equal(router.pickNext(tried), "mid");
  tried.add("mid");
  assert.equal(router.pickNext(tried), "low");
  tried.add("low");
  assert.equal(router.pickNext(tried), null);
});
