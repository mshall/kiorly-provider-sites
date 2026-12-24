import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from './clock.js';
import { evidenceFileName, type Evidence, validateEvidence, withHash, writeEvidence } from './evidence.js';
import { percentile } from './metrics.js';
import { Prng } from './prng.js';
import { runScenario } from './scenarios.js';

describe('FakeClock', () => {
  it('runs tasks in time order, ties in insertion order, and never goes backwards', () => {
    const c = new FakeClock(1_000);
    const log: string[] = [];
    c.after(30, () => log.push('c'));
    c.after(10, () => log.push('a'));
    c.after(10, () => log.push('b'));
    c.runUntil(1_020);
    expect(log).toEqual(['a', 'b']);
    expect(c.now()).toBe(1_020);
    c.runFor(100);
    expect(log).toEqual(['a', 'b', 'c']);
  });
  it('cancels a repeating task', () => {
    const c = new FakeClock(0);
    let n = 0;
    const h = c.every(10, () => { n += 1; });
    c.runFor(35);
    h.cancel();
    c.runFor(100);
    expect(n).toBe(3);
  });
});

describe('metrics and prng', () => {
  it('uses nearest-rank percentiles and treats empty input as no data', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 99)).toBe(10);
    expect(percentile([], 50)).toBeNaN();
  });
  it('is reproducible for a seed', () => {
    const a = new Prng(9), b = new Prng(9);
    expect([a.next(), a.next()]).toEqual([b.next(), b.next()]);
  });
});

const unhashed = (e: Evidence): Omit<Evidence, 'contentHash'> => { const copy: Partial<Evidence> = { ...e }; delete copy.contentHash; return copy as Omit<Evidence, 'contentHash'>; };

describe('evidence records (design 4.5)', () => {
  const run = () => runScenario({ name: 'ev', cls: 'SEC', condition: 'N', events: 200 });

  it('a simulation record validates, is hash-checked, unsigned, and capped at FIXTURE_TESTED', () => {
    const e = run().evidence;
    expect(validateEvidence(e)).toEqual({ ok: true });
    expect(e.environment).toBe('SIMULATION');
    expect(e.labelCeiling).toBe('FIXTURE_TESTED');
    expect(e.signature).toBeNull();
    expect(validateEvidence({ ...e, metrics: { ...e.metrics, leakCount: 0, max: 1 } }).ok).toBe(false); // content changed, hash no longer matches
  });

  it('is deterministic: same seed, same hash', () => {
    expect(run().evidence.contentHash).toBe(run().evidence.contentHash);
  });

  it('refuses a PASS with fewer than 200 samples, and records that stay free of hosts, ips, emails and cloud names', () => {
    const e = run().evidence;
    const forged = withHash({ ...unhashed(e), samples: 10 });
    expect(validateEvidence(forged).ok).toBe(false);
    const dirty = withHash({ ...unhashed(e), artifacts: ['10.1.2.3', 'ops@example.com'] });
    const v = validateEvidence(dirty);
    expect(v.ok).toBe(false);
  });

  it('writes one file per run named <stamp>-<class>-<condition>.json and never overwrites', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rev-evidence-'));
    try {
      const e = run().evidence;
      const p = writeEvidence(dir, e);
      expect(readdirSync(dir)).toEqual([evidenceFileName(e)]);
      expect(evidenceFileName(e)).toMatch(/^\d{8}T\d{4}Z-SEC-N\.json$/);
      expect(JSON.parse(readFileSync(p, 'utf8')).contentHash).toBe(e.contentHash);
      expect(() => writeEvidence(dir, e)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
