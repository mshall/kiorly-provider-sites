import { describe, expect, it } from 'vitest';
import { generateSigningKey, Keyring, signEnvelope } from '@kiorly/provider-sites-signing';
import { canonicalize, docHash, signingInput, SIGNING_PREFIX, evaluateDoc, publicKeyFromRaw, GENESIS_PREV_HASH as CONTRACT_GENESIS } from '../../revocation/contract/revocation-doc.v1.js';
import { evaluateFeedDoc, docHashOf, FEED_DOC_PREFIX, GENESIS_PREV_HASH, type FeedDoc } from './index.js';

/** The feed implements the same document contract as the pinned contract tests; this keeps the two from drifting apart (bytes, hash, acceptance). */
describe('cross-check against the contract reference (packages/revocation/contract)', () => {
  const key = generateSigningKey('key_cross01', 'revocation');
  const ring = new Keyring([key.entry]);
  const T = Date.parse('2026-12-24T12:00:00Z');
  const doc = (seq: number, prevHash: string, at: number): FeedDoc => ({ v: 1, seq, prevHash, issuedAt: at, validUntil: at + 8_000, stateRoot: `sha256:${'a'.repeat(64)}`, shard: 0, keyId: 'key_cross01' });

  it('same prefix, same canonical bytes, same chain hash, same genesis', () => {
    const d = doc(1, GENESIS_PREV_HASH, T);
    expect(FEED_DOC_PREFIX).toBe(SIGNING_PREFIX);
    expect(GENESIS_PREV_HASH).toBe(CONTRACT_GENESIS);
    expect(docHashOf(d)).toBe(docHash(d));
    const env = signEnvelope(FEED_DOC_PREFIX, d, key.privateKey);
    // the contract's own verifier accepts a signature produced by the feed signer
    const raw = (key.entry.publicKey);
    expect(evaluateDoc(env, { shard: 0, keyring: new Map([['key_cross01', publicKeyFromRaw(Buffer.from(raw, 'base64url'))]]), last: null }, T + 100)).toMatchObject({ accepted: true });
    expect(Buffer.from(canonicalize(d))).toEqual(signingInput(d).subarray(SIGNING_PREFIX.length));
  });
  it('agrees with the reference on accept and reject for the same inputs', () => {
    const d1 = doc(1, GENESIS_PREV_HASH, T);
    const d2 = doc(2, docHashOf(d1), T + 2_000);
    const bad = doc(2, `sha256:${'f'.repeat(64)}`, T + 2_000);
    const pub = new Map([['key_cross01', publicKeyFromRaw(Buffer.from(key.entry.publicKey, 'base64url'))]]);
    const last = { seq: 1, hash: docHashOf(d1), doc: d1 };
    for (const [d, label] of [[d2, 'next'], [bad, 'chain break'], [d1, 'idempotent'], [doc(0 + 1, GENESIS_PREV_HASH, T + 50), 'replay']] as const) {
      const env = signEnvelope(FEED_DOC_PREFIX, d, key.privateKey);
      const now = T + 2_100;
      const ours = evaluateFeedDoc(env, { shard: 0, ring, last: { seq: last.seq, hash: last.hash } }, now);
      const ref = evaluateDoc(env, { shard: 0, keyring: pub, last }, now);
      expect(ours.accepted, label).toBe(ref.accepted);
    }
  });
});
