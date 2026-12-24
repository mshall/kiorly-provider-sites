import { describe, expect, it } from 'vitest';
import { GENESIS_PREV_HASH, MAX_VALIDITY_MS, docHash } from '../../packages/revocation/contract/revocation-doc.v1.js';
import { signDoc, syntheticKeyPair } from '../../packages/revocation/contract/vectors.js';
import { runReassignDrill } from './drills.js';
import { runScenario } from './scenarios.js';
import type { RendererConfig } from './renderer.js';
import { World } from './world.js';

describe('D-REASSIGN: 500 alternations of one host between two tenants (A6)', () => {
  it('serves zero previous-tenant bytes after the budget, and the new tenant is served everywhere after every binding', () => {
    const r = runReassignDrill(500, { purgeLatencyMs: null }); // purge down: the domain epoch is the only control
    expect(r.alternations).toBe(500);
    expect(r.probes).toBeGreaterThan(20_000);
    expect(r.crossTenantBytes).toBe(0);
    expect(r.servedWhileUnbound).toBe(0);
    expect(r.newTenantServedEverywhere).toBe(500);
  });
  it('also holds with a working purger', () => {
    const r = runReassignDrill(60);
    expect(r.crossTenantBytes).toBe(0);
  });
});

describe('D-FORGE, D-REPLAY (T3, T4, A10)', () => {
  const setup = () => {
    const w = new World({ seed: 5 });
    w.warmup(10_000);
    const r = w.renderers[0]!;
    const docs = w.source.docs;
    return { w, r, docs };
  };

  it('a doc signed by another key is rejected and the renderer keeps serving under the real chain', () => {
    const { w, r, docs } = setup();
    const s = w.addSite();
    const evil = syntheticKeyPair('attacker');
    const last = docs[docs.length - 1]!;
    const forged = signDoc({ ...last.doc, seq: last.doc.seq + 1, prevHash: docHash(last.doc), issuedAt: w.clock.now(), validUntil: w.clock.now() + MAX_VALIDITY_MS }, evil.privateKey);
    const acc = r.onDoc(forged);
    expect(acc).toMatchObject({ accepted: false, failClosed: true, reason: 'BAD_SIGNATURE' });
    let status = 0;
    w.warmup(3_000);
    r.handle({ host: s.host, path: '/' }, (x) => { status = x.status; });
    w.warmup(500);
    expect(status).toBe(200);
  });

  it('a tampered doc (stateRoot swapped) is rejected', () => {
    const { r, docs } = setup();
    const last = docs[docs.length - 1]!;
    const tampered = { ...last, doc: { ...last.doc, stateRoot: `sha256:${'b'.repeat(64)}` } };
    expect(r.onDoc(tampered)).toMatchObject({ accepted: false, reason: 'BAD_SIGNATURE' });
  });

  it('replaying an older, valid doc cannot roll the renderer back and hide a revocation', () => {
    const { w, r, docs } = setup();
    const s = w.addSite();
    w.warmup(3_000);
    const old = structuredClone(docs[docs.length - 1]!); // signed before the takedown below
    w.takedown(s);
    w.warmup(5_000);
    expect(r.onDoc(structuredClone(old))).toMatchObject({ accepted: false, reason: expect.stringMatching(/SEQ_REGRESSION|EXPIRED_ON_ARRIVAL/) });
    let status = 0;
    r.handle({ host: s.host, path: '/' }, (x) => { status = x.status; });
    w.warmup(500);
    expect(status).toBe(404);
  });
});

describe('D-SKEW (T12, finding H3): the 2 s skew budget is counted inside the 10 s bound', () => {
  const partitionRun = (offsetMs: number, disable: RendererConfig['disable'] = []) => runScenario({
    name: `skew-${offsetMs}`, cls: 'SEC', condition: 'P', events: 200, kinds: ['suspend'],
    world: { renderer: { disable } },
    faults: (w, t) => {
      (w.renderers[0]!).clockOffsetMs = offsetMs;
      w.clock.after(t.firstEventMs - w.clock.now() + 10_000, () => { for (const x of w.renderers) x.reachable = false; });
    },
  });
  it('a correct clock and a fast clock never serve past the bound', () => {
    expect(partitionRun(0).evidence.metrics.heartbeatViolations).toBe(0);
    expect(partitionRun(1_500).evidence.metrics.heartbeatViolations).toBe(0);
  });
  it('a slow clock never serves past 10 s, inside the skew budget (-400, -1500, -2000 ms) and far beyond it (-5000 ms)', () => {
    for (const off of [-400, -1_500, -2_000, -5_000]) {
      const r = partitionRun(off);
      expect(r.evidence.metrics.heartbeatViolations, `offset ${off}`).toBe(0);
      expect(r.evidence.metrics.leakCount, `offset ${off}`).toBe(0);
    }
  });
  it('NEGATIVE (named): without the skew-safe authority rule a clock 1.5 s slow serves past the bound again (the finding as first measured)', () => {
    expect(partitionRun(-1_500, ['AUTHORITY_RESERVE', 'SKEW_ALARM']).evidence.metrics.heartbeatViolations).toBeGreaterThan(0);
  });
  it('NEGATIVE (named): without the authority reserve a clock 400 ms slow (below the alarm margin) serves to 10.4 s', () => {
    expect(partitionRun(-400, ['AUTHORITY_RESERVE']).evidence.metrics.heartbeatViolations).toBeGreaterThan(0);
    expect(partitionRun(-400).evidence.metrics.heartbeatViolations).toBe(0);
  });
  it('NEGATIVE (named): without the slow-clock alarm a clock 5 s slow serves past the bound even with the reserve rule', () => {
    expect(partitionRun(-5_000, ['SKEW_ALARM']).evidence.metrics.heartbeatViolations).toBeGreaterThan(0);
    expect(partitionRun(-5_000).evidence.metrics.heartbeatViolations).toBe(0);
  });
  it('a slow clock beyond the margin is denied as CLOCK_SKEW (fail closed), not silently served', () => {
    const w = new World({ seed: 9 });
    w.warmup(10_000);
    const s = w.addSite();
    const r = w.renderers[0]!;
    w.warmup(4_000);
    r.clockOffsetMs = -3_000;
    w.warmup(6_000);
    let reason = '';
    r.handle({ host: s.host, path: '/' }, (x) => { reason = x.meta.reason; });
    w.warmup(500);
    expect(reason).toBe('CLOCK_SKEW');
    r.clockOffsetMs = 0;
    w.warmup(6_000);
    r.handle({ host: s.host, path: '/' }, (x) => { reason = x.meta.reason; });
    w.warmup(500);
    expect(reason).toBe('OK'); // the alarm clears when docs look sane again
  });
});

describe('chain hygiene of the simulated signer', () => {
  it('issues a gap-free, correctly linked chain with a heartbeat every 2 s', () => {
    const w = new World();
    w.warmup(20_000);
    const d = w.source.docs;
    expect(d.length).toBeGreaterThanOrEqual(10);
    expect(d[0]!.doc.prevHash).toBe(GENESIS_PREV_HASH);
    for (let i = 1; i < d.length; i++) {
      expect(d[i]!.doc.seq).toBe(d[i - 1]!.doc.seq + 1);
      expect(d[i]!.doc.prevHash).toBe(docHash(d[i - 1]!.doc));
      expect(d[i]!.doc.issuedAt - d[i - 1]!.doc.issuedAt).toBeLessThanOrEqual(2_000);
    }
  });
});
