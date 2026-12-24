import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PURGE_ORDER, PurgeOrderError, assertOrdered, runOrderedPurge, type PurgeJobInput, type PurgeOrderConfig, type PurgeOutcome, type PurgePorts,
} from './ordered-purge.js';

/** Minimal deterministic scheduler so the unit tests need no harness. */
function sim(over: Partial<{ renderersAt: number; purgeResults: boolean[]; edgeCleanFrom: number; probed: number }> = {}) {
  let t = 1_000_000;
  const q: { at: number; seq: number; fn: () => void }[] = [];
  let seq = 0;
  const log: string[] = [];
  const o = { renderersAt: 3_000, purgeResults: [true], edgeCleanFrom: 0, probed: 2, ...over };
  const start = t;
  let calls = 0;
  const ports: PurgePorts = {
    now: () => t,
    after: (ms, fn) => { q.push({ at: t + ms, seq: seq++, fn }); },
    evictRendererCaches: () => { log.push('evict'); },
    renderersShowCommit: (_j, cb) => { const ok = t - start >= o.renderersAt; log.push(ok ? 'gate-ok' : 'gate-no'); cb({ ok }); },
    purgeCdn: (_j, cb) => { const ok = o.purgeResults[Math.min(calls++, o.purgeResults.length - 1)] ?? true; log.push(ok ? 'purge-ok' : 'purge-fail'); cb(ok ? { ok: true } : { ok: false, error: 'cdn 503' }); },
    probeEdges: (_j, cb) => { const clean = t >= o.edgeCleanFrom && o.edgeCleanFrom !== Infinity; log.push(clean ? 'probe-clean' : 'probe-stale'); cb({ probed: o.probed, stale: clean ? 0 : 1 }); },
  };
  const run = (job: PurgeJobInput, cfg: PurgeOrderConfig = DEFAULT_PURGE_ORDER): PurgeOutcome | null => {
    let out: PurgeOutcome | null = null;
    runOrderedPurge(job, ports, (r) => { out = r; }, cfg);
    for (let i = 0; i < 100_000 && !out; i++) {
      q.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const n = q.shift();
      if (!n) break;
      t = n.at;
      n.fn();
    }
    return out;
  };
  return { run, log, start };
}
const job = (start: number): PurgeJobInput => ({ jobRef: 'job_1', siteRef: 'pub_s0000001', commit: { committedAtMs: start }, targets: ['/'] });

describe('ordered purge', () => {
  it('waits for the renderers, purges once, then confirms after N clean retrieval runs', () => {
    const s = sim();
    const out = s.run(job(s.start)) as PurgeOutcome;
    expect(out.state).toBe('CONFIRMED');
    expect(out.confirmed).toBe(true);
    expect(out.failClosed).toBe(false);
    expect(out.purgeCalls).toBe(1);
    expect(s.log.indexOf('purge-ok')).toBeGreaterThan(s.log.lastIndexOf('gate-no'));
    expect(s.log.indexOf('purge-ok')).toBeGreaterThan(s.log.indexOf('gate-ok'));
    expect(out.timeline.firstPurgeAtMs).toBeGreaterThanOrEqual(out.timeline.gatePassedAtMs as number);
    expect((out.timeline.firstPurgeAtMs as number) - s.start).toBeGreaterThanOrEqual(3_000);
    expect(() => assertOrdered(out)).not.toThrow();
  });

  it('refuses a job without a commit that already happened (revocation first)', () => {
    const s = sim();
    expect(() => runOrderedPurge({ ...job(s.start), commit: { committedAtMs: s.start + 1 } }, { now: () => s.start } as PurgePorts, () => undefined)).toThrow(PurgeOrderError);
    expect(() => runOrderedPurge({ ...job(s.start), commit: {} as never }, { now: () => s.start } as PurgePorts, () => undefined)).toThrow(/revocation first/);
  });

  it('renderers never show the commit: GATE_TIMEOUT, NO purge call, fail closed with an alarm', () => {
    const s = sim({ renderersAt: Infinity });
    const out = s.run(job(s.start)) as PurgeOutcome;
    expect(out.state).toBe('GATE_TIMEOUT');
    expect(out.alarm).toBe('GATE_TIMEOUT');
    expect(out.purgeCalls).toBe(0);
    expect(out.confirmed).toBe(false);
    expect(out.failClosed).toBe(true);
    expect(s.log).not.toContain('purge-ok');
  });

  it('CDN failure: bounded retries with backoff, then PURGE_FAILED, never confirmed', () => {
    const s = sim({ purgeResults: [false] });
    const out = s.run(job(s.start)) as PurgeOutcome;
    expect(out.state).toBe('PURGE_FAILED');
    expect(out.alarm).toBe('PURGE_FAILED');
    expect(out.confirmed).toBe(false);
    expect(out.failClosed).toBe(true);
    expect(out.purgeCalls).toBe(DEFAULT_PURGE_ORDER.purgeAttempts);
    expect(out.reason).toMatch(/failed 4 times/);
  });

  it('a transient CDN failure is retried and then confirmed', () => {
    const s = sim({ purgeResults: [false, false, true] });
    const out = s.run(job(s.start)) as PurgeOutcome;
    expect(out.confirmed).toBe(true);
    expect(out.purgeCalls).toBe(3);
    expect(() => assertOrdered(out)).not.toThrow();
  });

  it('a purge the CDN acknowledged but that never took effect is not confirmed (retrieval check decides): UNCONFIRMED, re-purged', () => {
    const s = sim({ edgeCleanFrom: Infinity });
    const out = s.run(job(s.start), { ...DEFAULT_PURGE_ORDER, verifyTimeoutMs: 60_000 }) as PurgeOutcome;
    expect(out.state).toBe('UNCONFIRMED');
    expect(out.alarm).toBe('UNCONFIRMED');
    expect(out.confirmed).toBe(false);
    expect(out.purgeCalls).toBe(1 + DEFAULT_PURGE_ORDER.maxRepurge);
    expect(out.staleAfterPurge).toBeGreaterThan(0);
  });

  it('a probe that reached no edge is no evidence: never confirmed on probed = 0', () => {
    const s = sim({ probed: 0 });
    const out = s.run(job(s.start), { ...DEFAULT_PURGE_ORDER, verifyTimeoutMs: 10_000 }) as PurgeOutcome;
    expect(out.confirmed).toBe(false);
    expect(out.state).toBe('UNCONFIRMED');
  });

  it('a late clean edge (propagation inside the vendor) is confirmed only after N consecutive clean runs', () => {
    const s = sim({ edgeCleanFrom: 1_000_000 + 9_000 });
    const out = s.run(job(s.start)) as PurgeOutcome;
    expect(out.confirmed).toBe(true);
    expect((out.timeline.confirmedAtMs as number)).toBeGreaterThanOrEqual(1_000_000 + 9_000 + (DEFAULT_PURGE_ORDER.verifyCleanRuns - 1) * DEFAULT_PURGE_ORDER.verifyPollMs);
  });

  it('config that would allow confirming without a retrieval check is rejected', () => {
    const s = sim();
    expect(() => runOrderedPurge(job(s.start), { now: () => s.start } as PurgePorts, () => undefined, { ...DEFAULT_PURGE_ORDER, verifyCleanRuns: 0 })).toThrow(/verifyCleanRuns/);
  });

  it('assertOrdered rejects timelines that break the rule or confirm without evidence', () => {
    const base: PurgeOutcome = { jobRef: 'j', state: 'CONFIRMED', confirmed: true, failClosed: false, reason: '', purgeCalls: 1, staleAfterPurge: 0,
      timeline: { committedAtMs: 10, gatePassedAtMs: 20, firstPurgeAtMs: 25, purgeAckedAtMs: 30, confirmedAtMs: 40 } };
    expect(() => assertOrdered(base)).not.toThrow();
    expect(() => assertOrdered({ ...base, timeline: { ...base.timeline, firstPurgeAtMs: 15 } })).toThrow(/before renderers/);
    expect(() => assertOrdered({ ...base, timeline: { committedAtMs: 10, firstPurgeAtMs: 25 } })).toThrow(/before renderers/);
    expect(() => assertOrdered({ ...base, timeline: { committedAtMs: 30, gatePassedAtMs: 20, firstPurgeAtMs: 25, purgeAckedAtMs: 30, confirmedAtMs: 40 } })).toThrow(/before the commit/);
    expect(() => assertOrdered({ ...base, timeline: { committedAtMs: 10, gatePassedAtMs: 20, firstPurgeAtMs: 25 } })).toThrow(/without an acknowledged/);
  });
});
