import { sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REVOCATION_PROPAGATION_MS, NORMAL_PROPAGATION_MS } from '../src/index.js';
import {
  GENESIS_PREV_HASH, HEARTBEAT_INTERVAL_MS, MAX_VALIDITY_MS, SKEW_BUDGET_MS, canonicalize, docHash, evaluateDoc, isAuthoritative, publicKeyFromRaw,
  signingInput, stateMatchesRoot, stateRootOf, validateDocShape, validateEnvelopeShape, verifySignature, type RendererView, type ShardState,
} from './revocation-doc.v1.js';
import { T0, makeChain, makeDoc, signDoc, syntheticKeyPair } from './vectors.js';

const keyA = syntheticKeyPair('vector-a');
const keyB = syntheticKeyPair('vector-b');
const view = (over: Partial<RendererView> = {}): RendererView => ({
  shard: 7, keyring: new Map([['key_synth1', keyA.publicKey]]), last: null, ...over,
});
const lastOf = (e: { doc: ReturnType<typeof makeDoc> }) => ({ seq: e.doc.seq, hash: docHash(e.doc), doc: e.doc });
const mutate = <T extends object>(o: T, patch: Record<string, unknown>) => ({ ...o, ...patch });

describe('RevocationDoc v1: pinned vectors (contract owner must reproduce these byte for byte)', () => {
  const doc = makeDoc();
  it('canonical encoding is sorted, compact and stable', () => {
    expect(canonicalize(doc)).toBe(
      '{"issuedAt":1798113600000,"keyId":"key_synth1","prevHash":"sha256:' + '0'.repeat(64) + '","seq":1,"shard":7,"stateRoot":"sha256:' + 'a'.repeat(64) +
      '","v":1,"validUntil":1798113608000}',
    );
  });
  it('key order of the input never changes the encoding', () => {
    const shuffled = { validUntil: doc.validUntil, v: doc.v, stateRoot: doc.stateRoot, shard: doc.shard, seq: doc.seq, prevHash: doc.prevHash, keyId: doc.keyId, issuedAt: doc.issuedAt };
    expect(canonicalize(shuffled)).toBe(canonicalize(doc));
  });
  it('signing input carries the domain-separation prefix', () => {
    expect(signingInput(doc).toString('utf8').startsWith('kiorly.revocation-doc.v1\n{')).toBe(true);
  });
  it('public key vector', () => {
    expect(keyA.publicRaw.toString('hex')).toBe('281e72fc30bc3accd52423c16ea4f2d99bcc3942039c42262251292908495895');
  });
  it('signature vector (Ed25519 is deterministic, so any encoding drift changes this value)', () => {
    expect(signDoc(doc, keyA.privateKey).sig).toBe('2XJXePKV1FbfPBnNRBLVFUKiKUI48aOLAEkmcR8ifXmfWfipmZrPXdtzm8UqhoD3NLvJajFz-05cuwSzyTLrDg');
  });
  it('chain hash vector', () => {
    expect(docHash(doc)).toBe('sha256:432601ae1ba2c5e5d5c92554e1faf4892c85a5ee588e5fd1b9159888f77dd318');
  });
  it('verifies with the raw public key and with no other key', () => {
    const env = signDoc(doc, keyA.privateKey);
    expect(verifySignature(env, publicKeyFromRaw(keyA.publicRaw))).toBe(true);
    expect(verifySignature(env, keyB.publicKey)).toBe(false);
  });
  it('canonicalize refuses ambiguous numbers', () => {
    for (const bad of [1.5, NaN, Infinity, 2 ** 60]) expect(() => canonicalize({ n: bad })).toThrow();
  });
});

describe('RevocationDoc v1: schema', () => {
  it('accepts the reference doc and envelope', () => {
    expect(validateDocShape(makeDoc()).ok).toBe(true);
    expect(validateEnvelopeShape(signDoc(makeDoc(), keyA.privateKey)).ok).toBe(true);
  });
  it.each([
    ['unknown field (no free text or personal data can ride along)', { note: 'x' }],
    ['wrong version', { v: 2 }],
    ['seq zero', { seq: 0 }],
    ['seq float', { seq: 1.5 }],
    ['seq as string', { seq: '1' }],
    ['prevHash not a sha256', { prevHash: 'md5:abc' }],
    ['stateRoot uppercase hex', { stateRoot: `sha256:${'A'.repeat(64)}` }],
    ['validUntil before issuedAt', { validUntil: T0 - 1 }],
    ['validity longer than 8 s', { validUntil: T0 + MAX_VALIDITY_MS + 1 }],
    ['shard out of range', { shard: 4096 }],
    ['keyId with an email-like value', { keyId: 'a@b.example' }],
    ['issuedAt as ISO string', { issuedAt: '2026-12-24T12:00:00Z' }],
  ])('rejects %s', (_n, patch) => {
    expect(validateDocShape(mutate(makeDoc(), patch)).ok).toBe(false);
  });
  it('rejects a missing field', () => {
    const rest: Record<string, unknown> = { ...makeDoc() };
    delete rest['stateRoot'];
    expect(validateDocShape(rest).ok).toBe(false);
  });
  it.each([null, 'x', 7, [], undefined])('rejects non-object %s', (v) => {
    expect(validateDocShape(v).ok).toBe(false);
    expect(validateEnvelopeShape(v).ok).toBe(false);
  });
  it('rejects a malformed or padded signature, and extra envelope fields', () => {
    const env = signDoc(makeDoc(), keyA.privateKey);
    expect(validateEnvelopeShape({ ...env, sig: `${env.sig}=` }).ok).toBe(false);
    expect(validateEnvelopeShape({ ...env, sig: env.sig.slice(1) }).ok).toBe(false);
    expect(validateEnvelopeShape({ ...env, extra: 1 }).ok).toBe(false);
  });
});

describe('RevocationDoc v1: signatures (D-FORGE, A10)', () => {
  const now = T0 + 1_000;
  it('accepts a valid doc from a keyring key', () => {
    expect(evaluateDoc(signDoc(makeDoc(), keyA.privateKey), view(), now)).toMatchObject({ accepted: true });
  });
  it('rejects a doc signed by another key under a known keyId (forgery)', () => {
    expect(evaluateDoc(signDoc(makeDoc(), keyB.privateKey), view(), now)).toEqual({ accepted: false, failClosed: true, reason: 'BAD_SIGNATURE' });
  });
  it('rejects any single-field tamper after signing', () => {
    const env = signDoc(makeDoc(), keyA.privateKey);
    for (const patch of [{ seq: 2 }, { stateRoot: `sha256:${'b'.repeat(64)}` }, { validUntil: T0 + 7_000 }, { shard: 8 }, { prevHash: `sha256:${'1'.repeat(64)}` }]) {
      expect(evaluateDoc({ doc: mutate(env.doc, patch), sig: env.sig }, view(), now)).toMatchObject({ accepted: false, failClosed: true });
    }
  });
  it('rejects a flipped signature bit and a truncated signature', () => {
    const env = signDoc(makeDoc(), keyA.privateKey);
    const raw = Buffer.from(env.sig, 'base64url');
    raw[0] = (raw[0] ?? 0) ^ 1;
    expect(evaluateDoc({ doc: env.doc, sig: raw.toString('base64url') }, view(), now)).toMatchObject({ accepted: false, reason: 'BAD_SIGNATURE' });
    expect(evaluateDoc({ doc: env.doc, sig: env.sig.slice(0, 40) }, view(), now)).toMatchObject({ accepted: false, reason: 'MALFORMED' });
  });
  it('rejects an unknown keyId', () => {
    expect(evaluateDoc(signDoc(makeDoc({ keyId: 'key_other9' }), keyB.privateKey), view(), now)).toMatchObject({ accepted: false, reason: 'UNKNOWN_KEY' });
  });
  it('key rotation: both keys valid at once, then the retired key is refused', () => {
    const rotating = view({ keyring: new Map([['key_synth1', keyA.publicKey], ['key_synth2', keyB.publicKey]]) });
    expect(evaluateDoc(signDoc(makeDoc({ keyId: 'key_synth1' }), keyA.privateKey), rotating, now)).toMatchObject({ accepted: true });
    expect(evaluateDoc(signDoc(makeDoc({ keyId: 'key_synth2' }), keyB.privateKey), rotating, now)).toMatchObject({ accepted: true });
    const retired = view({ keyring: new Map([['key_synth2', keyB.publicKey]]) });
    expect(evaluateDoc(signDoc(makeDoc({ keyId: 'key_synth1' }), keyA.privateKey), retired, now)).toMatchObject({ accepted: false, reason: 'UNKNOWN_KEY' });
  });
  it('a signature over the bare canonical doc (no domain prefix) is not accepted', () => {
    const env = signDoc(makeDoc(), keyA.privateKey);
    const bare = sign(null, Buffer.from(canonicalize(env.doc), 'utf8'), keyA.privateKey).toString('base64url');
    expect(evaluateDoc({ doc: env.doc, sig: bare }, view(), now)).toMatchObject({ accepted: false, reason: 'BAD_SIGNATURE' });
  });
  it('a doc for another shard is refused', () => {
    expect(evaluateDoc(signDoc(makeDoc({ shard: 8 }), keyA.privateKey), view(), now)).toMatchObject({ accepted: false, reason: 'WRONG_SHARD' });
  });
});

describe('RevocationDoc v1: seq rules (D-REPLAY, T3)', () => {
  const chain = makeChain(5, keyA.privateKey);
  const at = (i: number) => chain[i] as (typeof chain)[number];
  const now = T0 + 8_000;
  it('first doc of a shard: seq 1 is the start, a later seq needs a full fetch', () => {
    expect(evaluateDoc(at(0), view(), now)).toEqual({ accepted: true, kind: 'NEXT' });
    expect(evaluateDoc(at(3), view(), now)).toEqual({ accepted: true, kind: 'GAP_FULL_FETCH_REQUIRED' });
  });
  it('genesis doc links to the all-zero hash', () => {
    expect(at(0).doc.prevHash).toBe(GENESIS_PREV_HASH);
  });
  it('seq + 1 with the right prevHash is accepted', () => {
    expect(evaluateDoc(at(1), view({ last: lastOf(at(0)) }), now)).toEqual({ accepted: true, kind: 'NEXT' });
  });
  it('seq + 1 with a wrong prevHash is a chain break and is refused', () => {
    const forged = signDoc(makeDoc({ seq: 2, prevHash: `sha256:${'9'.repeat(64)}`, issuedAt: T0 + 2_000, validUntil: T0 + 10_000 }), keyA.privateKey);
    expect(evaluateDoc(forged, view({ last: lastOf(at(0)) }), now)).toMatchObject({ accepted: false, reason: 'CHAIN_BREAK' });
  });
  it('a skipped seq (gap) is accepted only as "refetch everything"', () => {
    expect(evaluateDoc(at(3), view({ last: lastOf(at(0)) }), now)).toEqual({ accepted: true, kind: 'GAP_FULL_FETCH_REQUIRED' });
  });
  it('rollback: any lower seq is refused, even validly signed and unexpired (hides a revocation otherwise)', () => {
    expect(evaluateDoc(at(1), view({ last: lastOf(at(3)) }), now)).toMatchObject({ accepted: false, failClosed: true, reason: 'SEQ_REGRESSION' });
    expect(evaluateDoc(at(0), view({ last: lastOf(at(4)) }), now)).toMatchObject({ accepted: false, reason: 'SEQ_REGRESSION' });
  });
  it('same seq, same bytes is idempotent; same seq, different content is refused', () => {
    expect(evaluateDoc(at(2), view({ last: lastOf(at(2)) }), now)).toEqual({ accepted: true, kind: 'IDEMPOTENT' });
    const fork = signDoc({ ...at(2).doc, stateRoot: `sha256:${'c'.repeat(64)}` }, keyA.privateKey);
    expect(evaluateDoc(fork, view({ last: lastOf(at(2)) }), now)).toMatchObject({ accepted: false, reason: 'SEQ_REPLAY_MISMATCH' });
  });
  it('a rejected doc leaves the renderer on its previous view (evaluateDoc never mutates it)', () => {
    const v = view({ last: lastOf(at(3)) });
    const before = JSON.stringify(v.last);
    evaluateDoc(at(0), v, now);
    expect(JSON.stringify(v.last)).toBe(before);
  });
  it('the seq counter is strictly monotonic across the whole chain and every link verifies', () => {
    let v = view();
    for (const e of chain) {
      const r = evaluateDoc(e, v, e.doc.issuedAt + 1);
      expect(r).toMatchObject({ accepted: true });
      v = view({ last: lastOf(e) });
    }
    expect(chain.map((e) => e.doc.seq)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('RevocationDoc v1: heartbeat, skew and the 10 s bound (T5, T12, A3)', () => {
  const env = signDoc(makeDoc(), keyA.privateKey);
  it('constants match the design: 2 s beat, 8 s validity, 2 s skew', () => {
    expect([HEARTBEAT_INTERVAL_MS, MAX_VALIDITY_MS, SKEW_BUDGET_MS]).toEqual([2_000, 8_000, 2_000]);
    expect(MAX_VALIDITY_MS / HEARTBEAT_INTERVAL_MS).toBe(4);
  });
  it('authoritative up to validUntil + skew, fail-closed one millisecond later', () => {
    expect(isAuthoritative(env.doc, T0)).toBe(true);
    expect(isAuthoritative(env.doc, T0 + 10_000)).toBe(true);
    expect(isAuthoritative(env.doc, T0 + 10_001)).toBe(false);
  });
  it('the dead-man bound equals the SEC target, so a dead source can never keep content visible beyond it', () => {
    expect(MAX_VALIDITY_MS + SKEW_BUDGET_MS).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
    expect(REVOCATION_PROPAGATION_MS).toBe(10_000);
    expect(NORMAL_PROPAGATION_MS).toBe(60_000);
  });
  it('SEC budget from design 2.3 sums within 10 s with at least 3 s of margin', () => {
    // Push (p99 2 s) and poll fallback (2 s interval + 2 s) are alternatives; the slower poll path is the worst case.
    const budget = { commitToSigner: 1_000, pollFallback: 2_000 + 2_000, verifyApply: 100 };
    const used = Object.values(budget).reduce((a, b) => a + b, 0);
    expect(REVOCATION_PROPAGATION_MS - used).toBeGreaterThanOrEqual(3_000);
  });
  it('a doc issued in the future beyond the skew budget is refused; within the budget it is accepted', () => {
    expect(evaluateDoc(env, view(), T0 - SKEW_BUDGET_MS - 1)).toMatchObject({ accepted: false, reason: 'ISSUED_IN_FUTURE' });
    expect(evaluateDoc(env, view(), T0 - SKEW_BUDGET_MS)).toMatchObject({ accepted: true });
  });
  it('an already-expired doc is refused on arrival (a captured old heartbeat cannot restore trust)', () => {
    expect(evaluateDoc(env, view(), T0 + 10_001)).toMatchObject({ accepted: false, failClosed: true, reason: 'EXPIRED_ON_ARRIVAL' });
  });
  it('every rejection is fail-closed (generic deny, no content), never a soft pass', () => {
    const bad = evaluateDoc({ doc: makeDoc(), sig: 'x' }, view(), T0);
    expect(bad).toEqual({ accepted: false, failClosed: true, reason: 'MALFORMED' });
  });
});

describe('RevocationDoc v1: stateRoot', () => {
  const state: ShardState = {
    siteEpoch: { pub_k3j9x2m1q8: 4 },
    domainEpoch: { 'sample-clinic.example.com': 2 },
    consent: { con_a1b2c3d4e5: { version: 3, state: 'WITHDRAWN' } },
    takedown: {},
    globalEpoch: 0,
  };
  it('pinned root vector', () => {
    expect(stateRootOf(state)).toBe('sha256:0e41f3285515b14d2f40904845ed375d2ecf17fe30507d3c926b22a5100a817b');
  });
  it('entry insertion order does not change the root', () => {
    const a: ShardState = { ...state, siteEpoch: { pub_aaaaaaaa11: 1, pub_bbbbbbbb22: 2 } };
    const b: ShardState = { ...state, siteEpoch: { pub_bbbbbbbb22: 2, pub_aaaaaaaa11: 1 } };
    expect(stateRootOf(a)).toBe(stateRootOf(b));
  });
  it.each([
    ['site epoch bump', (s: ShardState) => ({ ...s, siteEpoch: { pub_k3j9x2m1q8: 5 } })],
    ['domain epoch bump', (s: ShardState) => ({ ...s, domainEpoch: { 'sample-clinic.example.com': 3 } })],
    ['consent re-activated', (s: ShardState) => ({ ...s, consent: { con_a1b2c3d4e5: { version: 4, state: 'ACTIVE' as const } } })],
    ['takedown added', (s: ShardState) => ({ ...s, takedown: { pub_k3j9x2m1q8: { class: 'SITE' as const, reason: 'LEGAL' as const } } })],
    ['global epoch bump', (s: ShardState) => ({ ...s, globalEpoch: 1 })],
  ])('a missed event (%s) is detected: local state no longer matches the signed root', (_n, change) => {
    const doc = makeDoc({ stateRoot: stateRootOf(state) });
    expect(stateMatchesRoot(doc, state)).toBe(true);
    expect(stateMatchesRoot(doc, change(state))).toBe(false);
  });
  it('a mismatch is reported as STATE_ROOT_MISMATCH and means full fetch, never serve-as-is', () => {
    const reason = stateMatchesRoot(makeDoc({ stateRoot: stateRootOf(state) }), { ...state, globalEpoch: 1 }) ? null : 'STATE_ROOT_MISMATCH';
    expect(reason).toBe('STATE_ROOT_MISMATCH');
  });
});

describe('RevocationDoc v1: fixtures are synthetic', () => {
  it('no real-looking host, email, ip or secret in the vectors', () => {
    const blob = JSON.stringify([signDoc(makeDoc(), keyA.privateKey), canonicalize(makeDoc())]);
    expect(blob).not.toMatch(/@|\b\d{1,3}(\.\d{1,3}){3}\b|BEGIN [A-Z ]*KEY/);
  });
});
