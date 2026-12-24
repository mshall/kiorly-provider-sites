import { describe, expect, it } from 'vitest';
import { NORMAL_PROPAGATION_MS, REVOCATION_PROPAGATION_MS } from '@kiorly/provider-sites-revocation';
import { prime, runScenario, type ScenarioResult } from './scenarios.js';

const N = 200; // design 4.3: fewer than 200 samples per cell is INSUFFICIENT, never PASS

/** A run only proves something if every node could serve every site before the event. */
const nonVacuous = (r: ScenarioResult): void => {
  expect(r.primed.total).toBeGreaterThan(0);
  expect(r.primed.ok).toBe(r.primed.total);
};

describe('budgets under normal conditions (N), REVALIDATE_ALWAYS', () => {
  it('SEC (suspend, takedown, consent withdrawal, host reassignment, entitlement lapse, unpublish): max <= 10 s, p99 <= 5 s, zero leaks (A1)', () => {
    const r = runScenario({ name: 'n-sec', cls: 'SEC', condition: 'N', events: N });
    nonVacuous(r);
    const m = r.evidence.metrics;
    expect(r.evidence.verdict).toBe('PASS');
    expect(m.max).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
    expect(m.p99).toBeLessThanOrEqual(5_000);
    expect(m.leakCount).toBe(0);
    expect(m.nonConverged).toBe(0);
    expect(m.heartbeatViolations).toBe(0);
    expect(r.control.probes).toBeGreaterThan(1_000);
    expect(m.falseDenyCount).toBe(0); // A13: no false deny in steady state
    // H2 (decided): lapse and unpublish are in this class, and the contract gives every SEC event the same 10 s.
    const kinds = new Set(r.events.map((e) => e.spec.commit.kind));
    expect(kinds.has('lapse') && kinds.has('unpublish')).toBe(true);
    expect(r.events.every((e) => e.spec.contractMs === REVOCATION_PROPAGATION_MS)).toBe(true);
  });

  it('ENT (entitlement restored to ACTIVE, a grant): max <= 60 s (A5); the restore is seen only once the state says ACTIVE', () => {
    const r = runScenario({ name: 'n-ent', cls: 'ENT', condition: 'N', events: N });
    nonVacuous(r); // every node answered a denial for the lapsed site before the grant
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(NORMAL_PROPAGATION_MS);
    expect(r.events.every((e) => e.spec.contractMs === NORMAL_PROPAGATION_MS)).toBe(true);
  });

  it('CONTENT (edit): max <= 60 s (A4)', () => {
    const r = runScenario({ name: 'n-content', cls: 'CONTENT', condition: 'N', events: N });
    nonVacuous(r);
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(NORMAL_PROPAGATION_MS);
    expect(r.evidence.metrics.leakCount).toBe(0);
  });
});

describe('fewer than 200 samples is INSUFFICIENT, never PASS (design 4.3)', () => {
  it('reports INSUFFICIENT for a short run even when every number is good', () => {
    const r = runScenario({ name: 'short', cls: 'SEC', condition: 'N', events: 20 });
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.verdict).toBe('INSUFFICIENT');
  });
});

describe('delayed events (D)', () => {
  it('push delayed 5 to 30 s and out of the window: the poll fallback keeps SEC inside 10 s (A2)', () => {
    const r = runScenario({ name: 'd-push-late', cls: 'SEC', condition: 'D', events: N, world: { source: { pushDelayMs: [5_000, 30_000] } } });
    nonVacuous(r);
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
  });

  it('push dropped entirely: poll only still meets 10 s', () => {
    const r = runScenario({ name: 'd-push-drop', cls: 'SEC', condition: 'D', events: N, world: { source: { pushDropP: 1 } } });
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
  });

  it('signer paused for 2 heartbeats (4 s): events still inside 10 s and no site is denied (T13; the H3 reserve shortened the tolerance from 6 s to 4 s)', () => {
    const r = runScenario({
      name: 'd-signer-pause', cls: 'SEC', condition: 'D', events: N,
      faults: (w, t) => { w.clock.after(t.firstEventMs - w.clock.now() + 20_000, () => { w.source.pausedUntilMs = w.clock.now() + 4_000; }); },
    });
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.falseDenyCount).toBe(0);
  });

  it('signer paused for 12 s: fails closed (no leak), and the availability cost is visible as false denies', () => {
    const r = runScenario({
      name: 'd-signer-long-pause', cls: 'SEC', condition: 'D', events: N,
      faults: (w, t) => { w.clock.after(t.firstEventMs - w.clock.now() + 20_000, () => { w.source.pausedUntilMs = w.clock.now() + 12_000; }); },
    });
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.metrics.heartbeatViolations).toBe(0);
    expect(r.evidence.metrics.falseDenyCount).toBeGreaterThan(0);
  });
});

describe('outage and partition (O, P)', () => {
  it('renderers partitioned from the revocation source: nothing is served later than the heartbeat bound (A3, T5)', () => {
    const r = runScenario({
      name: 'p-partition', cls: 'SEC', condition: 'P', events: N, kinds: ['suspend'],
      faults: (w, t) => { w.clock.after(t.firstEventMs - w.clock.now() + 10_000, () => { for (const x of w.renderers) x.reachable = false; }); },
    });
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.metrics.heartbeatViolations).toBe(0);
    // Past the bound the control site is denied too: that is the fail-closed cost, and it must show up as false denies.
    expect(r.evidence.metrics.falseDenyCount).toBeGreaterThan(0);
  });

  it('full-state endpoint down while docs still arrive: unsynced renderers deny after the grace instead of serving old state forever', () => {
    const r = runScenario({
      name: 'p-state-fetch-down', cls: 'SEC', condition: 'P', events: N, kinds: ['suspend', 'takedown'],
      faults: (w, t) => { w.clock.after(t.firstEventMs - w.clock.now() + 10_000, () => { w.source.stateFetchDown = true; }); },
    });
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
  });

  it('content origin down with a 24 h snapshot: stale is served only under a fresh heartbeat, and a revocation still denies in 10 s (A8, D-STALE-OVERRIDE)', () => {
    const r = runScenario({
      name: 'o-stale-override', cls: 'SEC', condition: 'O', events: N, kinds: ['suspend', 'takedown', 'consent'],
      faults: (w, t) => {
        const pre = t.firstEventMs - 3_500 - w.clock.now();
        w.clock.after(pre, () => { for (const s of t.sites) prime(w, s); });
        w.clock.after(pre + 1_000, () => { w.origin.down = true; });
      },
    });
    nonVacuous(r);
    expect(r.primed.stale).toBeGreaterThan(0); // the stale path really was exercised
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.leakCount).toBe(0);
  });

  it('vendor purge API down: SEC, ENT and CONTENT targets still hold because revalidation does not depend on purge (A4, D-PURGE-DOWN)', () => {
    for (const cls of ['SEC', 'ENT', 'CONTENT'] as const) {
      const r = runScenario({ name: `o-purge-down-${cls}`, cls, condition: 'O', events: N, world: { purgeLatencyMs: null } });
      expect(r.evidence.verdict, cls).toBe('PASS');
    }
  });
});

describe('epoch is the control, not purge', () => {
  it('entitlement lapse with purge down meets 10 s (siteEpoch and the state entitlement entry deny without any purge)', () => {
    const r = runScenario({ name: 'o-ent-purge-down', cls: 'SEC', condition: 'O', events: N, kinds: ['lapse'], world: { purgeLatencyMs: null } });
    expect(r.evidence.verdict).toBe('PASS');
  });
});

describe('negative control: the harness must be able to fail', () => {
  it('the current default (s-maxage 300 s plus 60 s SWR at the CDN, no working purger) leaks and is reported FAIL (findings F1, F2)', () => {
    const r = runScenario({ name: 'x-ttl-baseline', cls: 'SEC', condition: 'X', events: N, kinds: ['suspend', 'takedown'], world: { cdnMode: 'TTL_BASELINE', purgeLatencyMs: null } });
    nonVacuous(r);
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
    expect(r.evidence.metrics.maxExposureMs).toBeGreaterThan(REVOCATION_PROPAGATION_MS);
    expect(r.evidence.failures.length).toBeGreaterThan(0);
  });

  it('even a working purger (0.5 to 5 s) does not save the CDN default: a re-fetch between the purge and the renderer learning the revocation re-poisons the edge (finding)', () => {
    const r = runScenario({ name: 'x-ttl-with-purge', cls: 'SEC', condition: 'X', events: N, kinds: ['suspend', 'takedown'], world: { cdnMode: 'TTL_BASELINE' } });
    nonVacuous(r);
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
  });

  it('the same CDN default passes only when the purge lands after the renderers know (4 to 6 s): purge ordering, not purge speed, decides', () => {
    const r = runScenario({ name: 'x-ttl-late-purge', cls: 'SEC', condition: 'X', events: N, kinds: ['suspend', 'takedown'], world: { cdnMode: 'TTL_BASELINE', purgeLatencyMs: [4_000, 6_000] } });
    expect(r.evidence.verdict).toBe('PASS');
  });
});

describe('H2: unpublish is a 10 s SECURITY revocation and bumps siteEpoch', () => {
  const base = { cls: 'SEC' as const, condition: 'O' as const, events: N, kinds: ['unpublish' as const] };
  it('with purge down unpublish meets 10 s because it bumps siteEpoch (the epoch, not purge, is the control)', () => {
    const r = runScenario({ ...base, name: 'u-epoch', world: { purgeLatencyMs: null } });
    nonVacuous(r);
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.events.every((e) => e.spec.contractMs === REVOCATION_PROPAGATION_MS && e.spec.targetMs === REVOCATION_PROPAGATION_MS)).toBe(true);
  });
  it('NEGATIVE: an unpublish that does not bump siteEpoch takes up to the 30 s renderer TTL with purge down and FAILS the 10 s bound', () => {
    // Probed as CONTENT (5 s resolution, long horizon) with the 10 s contract target: the run must reach its clean answers to produce numbers.
    const r = runScenario({ ...base, cls: 'CONTENT', condition: 'N', name: 'u-no-epoch', targetMs: REVOCATION_PROPAGATION_MS, world: { purgeLatencyMs: null, unpublishBumpsEpoch: false } });
    nonVacuous(r);
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(NORMAL_PROPAGATION_MS); // still inside the ordinary 60 s, which is why the contract reading matters
  });
});
