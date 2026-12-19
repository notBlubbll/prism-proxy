import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeGatewayList, normalizeGateway, normalizeAutoCandidates } from "../server/gateway-config.js";

test("no gateways configured normalizes to an empty list (backward-compat default)", () => {
  assert.deepEqual(normalizeGatewayList(undefined), []);
  assert.deepEqual(normalizeGatewayList(null), []);
  assert.deepEqual(normalizeGatewayList([]), []);
});

test("a minimal gateway gets its defaults filled in", () => {
  const [g] = normalizeGatewayList([{ id: "prism", upstream: "https://claude.c00l.site/doway/v1" }]);
  assert.equal(g.id, "prism");
  assert.equal(g.label, "prism", "label defaults to the id");
  assert.equal(g.upstream, "https://claude.c00l.site/doway/v1");
  assert.equal(g.keysFile, null);
  assert.equal(g.keys, null);
  assert.deepEqual(g.limits, { rpm: 0, tpm: 0, tokensPerDay: 0, paceStart: 0 });
  assert.equal(g.models, null);
});

test("a fully specified gateway keeps every field", () => {
  const [g] = normalizeGatewayList([{
    id: "prism",
    label: "Prism usage",
    upstream: "https://claude.c00l.site/doway/v1",
    keysFile: "keys.json",
    limits: { rpm: 30, tpm: 10000000, tokensPerDay: 5000000 },
    models: { auto: { candidates: [
      { model: "claude-sonnet-5", weight: 10 },
      { model: "claude-sonnet-4-6", weight: 5 },
    ] } },
  }]);
  assert.equal(g.label, "Prism usage");
  assert.equal(g.keysFile, "keys.json");
  assert.deepEqual(g.limits, { rpm: 30, tpm: 10000000, tokensPerDay: 5000000, paceStart: 0 });
  assert.equal(g.models.auto.id, "auto");
  assert.deepEqual(g.models.auto.candidates, [
    { model: "claude-sonnet-5", weight: 10 },
    { model: "claude-sonnet-4-6", weight: 5 },
  ]);
});

test("limits.tokensPerDay: null means unlimited (0), not an error", () => {
  const [g] = normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { tokensPerDay: null } }]);
  assert.equal(g.limits.tokensPerDay, 0);
});

test("rejects a missing or malformed id", () => {
  assert.throws(() => normalizeGatewayList([{ upstream: "http://x/v1" }]), /needs an "id"/);
  assert.throws(() => normalizeGatewayList([{ id: "1bad", upstream: "http://x/v1" }]), /needs an "id"/);
});

test("rejects a missing or invalid upstream URL", () => {
  assert.throws(() => normalizeGatewayList([{ id: "a" }]), /non-empty "upstream"/);
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "not a url" }]), /not a valid URL/);
});

test("rejects duplicate gateway ids", () => {
  assert.throws(() => normalizeGatewayList([
    { id: "a", upstream: "http://x/v1" },
    { id: "a", upstream: "http://y/v1" },
  ]), /duplicate id "a"/);
});

test("rejects a negative or non-numeric limit", () => {
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { rpm: -1 } }]), /limits\.rpm/);
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { tpm: "fast" } }]), /limits\.tpm/);
});

test("rejects an out-of-range paceStart", () => {
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { paceStart: -1 } }]), /limits\.paceStart/);
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { paceStart: 101 } }]), /limits\.paceStart/);
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { paceStart: "fast" } }]), /limits\.paceStart/);
});

test("paceStart is included in limits and defaults to 0", () => {
  const [g1] = normalizeGatewayList([{ id: "a", upstream: "http://x/v1" }]);
  assert.equal(g1.limits.paceStart, 0);
  const [g2] = normalizeGatewayList([{ id: "a", upstream: "http://x/v1", limits: { paceStart: 80 } }]);
  assert.equal(g2.limits.paceStart, 80);
});

test("rejects an empty or missing auto-router candidate list", () => {
  assert.throws(() => normalizeGateway({ id: "a", upstream: "http://x/v1", models: { auto: {} } }, 0),
    /candidates must be a non-empty array/);
  assert.throws(() => normalizeGateway({ id: "a", upstream: "http://x/v1", models: { auto: { candidates: [] } } }, 0),
    /candidates must be a non-empty array/);
});

test("rejects an auto-router candidate with no weight or a non-positive weight", () => {
  assert.throws(() => normalizeAutoCandidates([{ model: "m" }, { model: "n", weight: 0 }]),
    /needs a positive numeric weight/);
  assert.throws(() => normalizeAutoCandidates([{ model: "m", weight: -5 }]),
    /needs a positive numeric weight/);
});

test("a candidate with no weight given at all defaults to a positive weight of 1", () => {
  const candidates = normalizeAutoCandidates([{ model: "m" }]);
  assert.equal(candidates[0].weight, 1);
});

test("rejects duplicate model ids in the candidate list", () => {
  assert.throws(() => normalizeAutoCandidates([{ model: "m", weight: 1 }, { model: "m", weight: 2 }]),
    /duplicates model "m"/);
});

test("models.auto.id defaults to \"auto\" but can be overridden", () => {
  const [g] = normalizeGatewayList([{
    id: "a", upstream: "http://x/v1",
    models: { auto: { id: "router", candidates: [{ model: "m", weight: 1 }] } },
  }]);
  assert.equal(g.models.auto.id, "router");
});

test("rejects keys/keysFile of the wrong type", () => {
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", keysFile: 5 }]), /"keysFile" must be a string/);
  assert.throws(() => normalizeGatewayList([{ id: "a", upstream: "http://x/v1", keys: "sk-1" }]), /"keys" must be an array/);
});

test("gateways must be an array when present", () => {
  assert.throws(() => normalizeGatewayList({ id: "a" }), /must be an array/);
});
