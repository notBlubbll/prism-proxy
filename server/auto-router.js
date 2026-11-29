// server/auto-router.js
//
// Picks one model id from a gateway's weighted `models.auto.candidates` list,
// fails over to the next-best candidate when the active one looks unhealthy,
// and recovers back toward the most-preferred candidate once it is healthy
// again. Pure, synchronous, and fully unit-testable: the caller supplies
// `now()` for deterministic tests and reports outcomes with reportSuccess /
// reportFailure from whatever retry logic already decides a request is
// "done" or "exhausted".
//
// ---------------------------------------------------------------------------
// Weight convention (deliberate, explicit, NOT a universal standard):
//   HIGHER weight = MORE preferred. Candidates are tried most-preferred
//   first. Equal weights break ties by original list order (earlier wins).
//   This is the opposite of e.g. nginx `weight=` load-balancing (where weight
//   is a traffic SHARE, not a preference rank) - there is no traffic
//   splitting here at all, only an ordered preference list with failover.
// ---------------------------------------------------------------------------
// Health / failover / recovery policy (deliberate, documented so it can be
// sanity-checked):
//   - Every candidate starts healthy.
//   - reportFailure(model) increments that candidate's consecutive-failure
//     streak. Once the streak reaches `failureThreshold` (default 3) with no
//     intervening success, the candidate is marked unhealthy for a cooldown
//     window (default 60s). The streak then resets to 0 so the NEXT
//     cooldown's duration is judged on failures that happen after it, not
//     ones already counted.
//   - Repeated unhealthy episodes for the same candidate double the cooldown
//     each time (simple exponential backoff), capped at `maxCooldownMs`
//     (default 15 minutes), so a candidate that is down for a long time is
//     not repeatedly reprobed every 60s forever.
//   - reportSuccess(model) immediately clears the failure streak AND any
//     active cooldown/backoff state for that candidate: one real success is
//     stronger evidence than a timer, so a candidate recovers the instant it
//     is confirmed healthy rather than waiting out the rest of its cooldown.
//   - pick() returns the highest-weight candidate that is currently healthy
//     (not inside a cooldown window). This IS the recovery policy: as soon as
//     a more-preferred candidate's cooldown elapses, pick() starts returning
//     it again automatically, with no separate probation step.
//   - If every candidate is inside a cooldown window, pick() still returns
//     one (whichever recovers soonest) instead of returning nothing: the
//     existing proxy philosophy is "queue, don't reject", and the model-
//     choice equivalent of that is "degrade to the least-bad option, don't
//     refuse the request".
// ---------------------------------------------------------------------------

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_MS = 60000;
export const DEFAULT_MAX_COOLDOWN_MS = 15 * 60000;

export function normalizeCandidates(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("auto router requires a non-empty candidates array");
  }
  const seen = new Set();
  return candidates.map((c, i) => {
    if (!c || typeof c.model !== "string" || !c.model.trim()) {
      throw new Error(`candidate[${i}] needs a non-empty "model" string`);
    }
    const model = c.model.trim();
    if (seen.has(model)) throw new Error(`candidate[${i}] duplicates model "${model}"`);
    seen.add(model);
    const weight = c.weight == null ? 1 : Number(c.weight);
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new Error(`candidate "${model}" needs a positive numeric weight (higher = more preferred)`);
    }
    return { model, weight };
  });
}

export class AutoRouter {
  constructor(candidates, opts = {}) {
    this.order = normalizeCandidates(candidates)
      .map((c, i) => ({ ...c, seq: i }))
      .sort((a, b) => b.weight - a.weight || a.seq - b.seq);
    this.candidateModels = new Set(this.order.map((c) => c.model));
    this.failureThreshold = opts.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxCooldownMs = opts.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
    this.now = opts.now || (() => Date.now());
    this.state = new Map(this.order.map((c) => [c.model, {
      streak: 0, unhealthySince: 0, cooldownUntil: 0, nextCooldownMs: this.cooldownMs,
    }]));
  }

  has(model) {
    return this.candidateModels.has(model);
  }

  healthy(model, now = this.now()) {
    const s = this.state.get(model);
    if (!s) return true; // not one of ours: no opinion
    return now >= s.cooldownUntil;
  }

  // Most-preferred healthy candidate, or (if none are healthy) whichever one
  // recovers soonest - see the module header for why this never returns
  // nothing.
  pick() {
    const now = this.now();
    const eligible = this.order.find((c) => this.healthy(c.model, now));
    if (eligible) return eligible.model;
    let soonest = this.order[0];
    for (const c of this.order) {
      if (this.state.get(c.model).cooldownUntil < this.state.get(soonest.model).cooldownUntil) soonest = c;
    }
    return soonest.model;
  }

  // Next-most-preferred candidate not in `exclude` (used for mid-request
  // failover after an attempt fails). Prefers healthy untried candidates first,
  // then falls back to whichever untried candidate recovers soonest; returns
  // null once every candidate has already been tried for this request.
  pickNext(exclude) {
    const skip = exclude instanceof Set ? exclude : new Set(exclude || []);
    const remaining = this.order.filter((c) => !skip.has(c.model));
    if (remaining.length === 0) return null;
    const now = this.now();
    const eligible = remaining.find((c) => this.healthy(c.model, now));
    if (eligible) return eligible.model;
    let soonest = remaining[0];
    for (const c of remaining) {
      if (this.state.get(c.model).cooldownUntil < this.state.get(soonest.model).cooldownUntil) soonest = c;
    }
    return soonest.model;
  }

  reportSuccess(model) {
    const s = this.state.get(model);
    if (!s) return;
    s.streak = 0;
    s.unhealthySince = 0;
    s.cooldownUntil = 0;
    s.nextCooldownMs = this.cooldownMs;
  }

  reportFailure(model) {
    const s = this.state.get(model);
    if (!s) return;
    s.streak++;
    if (s.streak < this.failureThreshold) return;
    const now = this.now();
    s.unhealthySince = now;
    s.cooldownUntil = now + s.nextCooldownMs;
    s.nextCooldownMs = Math.min(s.nextCooldownMs * 2, this.maxCooldownMs);
    s.streak = 0; // this cooldown episode is "spent"; a fresh streak starts the next one
  }

  // Full state for the GUI / RPC status surface: which candidate is active,
  // why (if it's not the most-preferred one), and each candidate's health.
  describe() {
    const now = this.now();
    const active = this.pick();
    const preferred = this.order[0].model;
    const candidates = this.order.map((c) => {
      const s = this.state.get(c.model);
      const unhealthy = now < s.cooldownUntil;
      return {
        model: c.model,
        weight: c.weight,
        healthy: !unhealthy,
        unhealthySince: unhealthy ? s.unhealthySince : null,
        cooldownRemainingMs: unhealthy ? s.cooldownUntil - now : 0,
      };
    });
    let reason = null;
    if (active !== preferred) {
      const p = candidates.find((c) => c.model === preferred);
      const since = p?.unhealthySince ? new Date(p.unhealthySince).toISOString() : "unknown time";
      reason = `fallback: ${preferred} unhealthy since ${since}`;
    }
    return { active, preferred, reason, candidates };
  }
}
