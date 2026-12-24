import { describe, expect, it } from 'vitest';
import { GENESIS_PREV_HASH, MAX_VALIDITY_MS, SKEW_BUDGET_MS, docHash } from '../../packages/revocation/contract/revocation-doc.v1.js';
import { signDoc, syntheticKeyPair } from '../../packages/revocation/contract/vectors.js';
import { runReassignDrill } from './drills.js';
import { runScenario } from './scenarios.js';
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

describe('D-SKEW (T12): the 2 s skew budget is already spent inside the 10 s bound', () => {
  const partitionRun = (offsetMs: number) => runScenario({
    name: `skew-${offsetMs}`, cls: 'SEC', condition: 'P', events: 200, kinds: ['suspend'],
    faults: (w, t) => {
      (w.renderers[0]!).clockOffsetMs = offsetMs;
      w.clock.after(t.firstEventMs - w.clock.now() + 10_000, () => { for (const x of w.renderers) x.reachable = false; });
    },
  });
  it('a correct clock and a fast clock never serve past the bound', () => {
    expect(partitionRun(0).evidence.metrics.heartbeatViolations).toBe(0);
    expect(partitionRun(1_500).evidence.metrics.heartbeatViolations).toBe(0);
  });
  it('a slow clock serves past the bound by about its lag (finding): this is why an NTP alarm must fire well inside the skew budget', () => {
    const r = partitionRun(-1_500);
    expect(r.evidence.metrics.heartbeatViolations).toBeGreaterThan(0);
    expect(SKEW_BUDGET_MS).toBe(2_000);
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
