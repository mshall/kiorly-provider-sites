import { describe, expect, it } from 'vitest';
import { REVOCATION_PROPAGATION_MS } from '@kiorly/provider-sites-revocation';
import { assertOrdered, type PurgeOutcome } from '@kiorly/provider-sites-purge-order';
import { runScenario, type ScenarioConfig, type ScenarioResult } from './scenarios.js';
import { World, type WorldOptions } from './world.js';
import { prime } from './scenarios.js';

const N = 200;
const SEC_KINDS = ['suspend', 'takedown'] as const;

/** Runs the scenario and also returns the outcomes of the ordered purge jobs (the world is not exposed by runScenario, so rebuild via a probe world option hook). */
function run(name: string, world: WorldOptions, extra: Partial<ScenarioConfig> = {}): { r: ScenarioResult; jobs: PurgeOutcome[] } {
  const jobs: PurgeOutcome[] = [];
  const r = runScenario({
    name, cls: 'SEC', condition: 'X', events: N, kinds: [...SEC_KINDS], ...extra,
    world: { ...world, onWorld: (w: World) => { jobs.push(...w.purgeOutcomes); } } as WorldOptions,
  });
  return { r, jobs };
}

describe('H1 purge ordering (CDN default s-maxage 300 s plus 60 s SWR, vendor purge 0.5 to 5 s)', () => {
  it('BLIND purge (legacy) leaks: the purge lands before the renderer knows and the next request re-poisons the edge', () => {
    const { r } = run('h1-blind', { cdnMode: 'TTL_BASELINE', purger: 'BLIND' });
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
  });

  it('ORDERED purge closes the leak window: zero leaks, max exposure inside the 10 s budget, every job CONFIRMED and ordered', () => {
    const { r, jobs } = run('h1-ordered', { cdnMode: 'TTL_BASELINE', purger: 'ORDERED' });
    expect(r.primed.ok).toBe(r.primed.total);
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
    expect(jobs.length).toBe(N);
    for (const j of jobs) { expect(j.state).toBe('CONFIRMED'); assertOrdered(j); }
  });

  it('the purge is issued only after the renderers know: every first purge call is later than the gate and the commit', () => {
    const { jobs } = run('h1-ordered-timeline', { cdnMode: 'TTL_BASELINE', purger: 'ORDERED' });
    expect(jobs.length).toBe(N);
    for (const j of jobs) {
      expect(j.timeline.firstPurgeAtMs as number).toBeGreaterThanOrEqual(j.timeline.gatePassedAtMs as number);
      expect(j.timeline.gatePassedAtMs as number).toBeGreaterThan(j.timeline.committedAtMs); // renderers are never instantly aware
    }
  });

  it('NAMED MUTATION: removing the ordering (gate always passes, purge at commit time) fails the same scenario with leaks', () => {
    const { r, jobs } = run('h1-mutation-no-gate', { cdnMode: 'TTL_BASELINE', purger: 'ORDERED', ordered: { mutation: 'NO_GATE' } });
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
    expect(jobs.length).toBe(N);
  });
});

describe('what ordering cannot fix, and why the cache policy must not depend on purge', () => {
  const slow = [20_000, 40_000] as [number, number];

  it('a slow vendor purge (20 to 40 s) still leaks with ordering on the CDN default: ordering fixes the race, not the vendor latency', () => {
    const { r } = run('h1-ordered-slow', { cdnMode: 'TTL_BASELINE', purger: 'ORDERED', purgeLatencyMs: slow });
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
  });

  it('revalidate-always (cache-control no-cache plus ETag) passes with the same slow purger, blind or ordered: no dependence on purge', () => {
    for (const purger of ['BLIND', 'ORDERED'] as const) {
      const { r } = run(`h1-revalidate-slow-${purger}`, { cdnMode: 'REVALIDATE_ALWAYS', purger, purgeLatencyMs: slow });
      expect(r.evidence.verdict).toBe('PASS');
      expect(r.evidence.metrics.leakCount).toBe(0);
    }
  });

  it('CDN down: ordered jobs end PURGE_FAILED and fail closed (never confirmed); the CDN default leaks, revalidate-always does not', () => {
    const base = { purger: 'ORDERED' as const, purgeLatencyMs: null };
    const ttl = run('h1-cdn-down-ttl', { ...base, cdnMode: 'TTL_BASELINE' });
    expect(ttl.r.evidence.verdict).toBe('FAIL');
    expect(ttl.jobs.length).toBe(N);
    expect(ttl.jobs.every((j) => j.state === 'PURGE_FAILED' && !j.confirmed && j.failClosed && j.alarm === 'PURGE_FAILED')).toBe(true);
    const rev = run('h1-cdn-down-rev', { ...base, cdnMode: 'REVALIDATE_ALWAYS' });
    expect(rev.r.evidence.verdict).toBe('PASS');
    expect(rev.jobs.every((j) => j.state === 'PURGE_FAILED' && !j.confirmed)).toBe(true); // still alarms: policy carried it, the purge did not
  });

  it('a purge the CDN acknowledges but loses is caught by the retrieval check and repeated, never confirmed on the ack alone', () => {
    const { jobs } = run('h1-lost-purge', { cdnMode: 'TTL_BASELINE', purger: 'ORDERED', ordered: { lostPurgeRate: 1, config: { verifyTimeoutMs: 20_000, repurgeAfterMs: 5_000 } } }, { events: 20 });
    expect(jobs.length).toBe(20);
    expect(jobs.every((j) => !j.confirmed && j.state === 'UNCONFIRMED' && j.alarm === 'UNCONFIRMED')).toBe(true);
    expect(jobs.every((j) => j.purgeCalls > 1 && j.staleAfterPurge > 0)).toBe(true);
  });

  it('transient CDN errors (30 percent of calls, 4 attempts): retried; the CDN default can still leak only where a job ends PURGE_FAILED, never silently', () => {
    const { r, jobs } = run('h1-flaky-cdn', { cdnMode: 'TTL_BASELINE', purger: 'ORDERED', purgeLatencyMs: [500, 2_000], ordered: { failPurgeRate: 0.3 } });
    expect(jobs.length).toBe(N);
    expect(jobs.filter((j) => j.confirmed).length).toBeGreaterThan(N * 0.95);
    const failed = jobs.filter((j) => !j.confirmed);
    expect(failed.every((j) => j.state === 'PURGE_FAILED' && j.alarm === 'PURGE_FAILED' && j.failClosed)).toBe(true);
    if (r.evidence.metrics.leakCount > 0) expect(failed.length).toBeGreaterThan(0); // every leak is explained by an alarmed job
    const rev = run('h1-flaky-cdn-rev', { cdnMode: 'REVALIDATE_ALWAYS', purger: 'ORDERED', purgeLatencyMs: [500, 2_000], ordered: { failPurgeRate: 0.3 } });
    expect(rev.r.evidence.verdict).toBe('PASS'); // same flaky purger, no dependence
  });
});

describe('other event kinds under ordered purge on the CDN default', () => {
  it('consent withdrawal, lapse, unpublish and edit: no leak, every job ordered (renderer caches evicted first, then gate, then CDN)', () => {
    for (const kind of ['consent', 'lapse', 'unpublish', 'edit'] as const) {
      const cls = kind === 'consent' ? 'SEC' : kind === 'lapse' ? 'ENT' : 'CONTENT';
      const { r, jobs } = run(`h1-kind-${kind}`, { cdnMode: 'TTL_BASELINE', purger: 'ORDERED', unpublishBumpsEpoch: kind === 'unpublish' }, { cls, kinds: [kind], condition: 'N' });
      expect(r.evidence.metrics.leakCount, kind).toBe(0);
      expect(jobs.length, kind).toBe(N);
      for (const j of jobs) assertOrdered(j);
    }
  });
});

describe('sanity of the probing helpers', () => {
  it('prime makes every edge hold the page before the event (non-vacuous): a fresh world serves 200 at every node', () => {
    const w = new World({ cdnMode: 'TTL_BASELINE', purger: 'ORDERED' });
    w.warmup();
    const s = w.addSite();
    w.warmup(2_000);
    let ok = 0, total = 0;
    prime(w, s, (r) => { total++; if (r.status === 200) ok++; });
    w.clock.runFor(2_000);
    expect(total).toBeGreaterThan(0);
    expect(ok).toBe(total);
  });
});
