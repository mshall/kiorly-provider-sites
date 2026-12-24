import { describe, expect, it } from 'vitest';
import { generateSigningKey, Keyring, parseKeyring, signEnvelope, verifyEnvelope } from './index.js';

const P = 'kiorly.test.v1\n';
type D = { keyId: string; at: number; n: number };
const at = (d: D): number => d.at;

describe('signed envelope', () => {
  const k = generateSigningKey('key_aaaa1', 'snapshot', { notBefore: 1000, notAfter: 9000 });
  const ring = new Keyring([k.entry]);
  const doc: D = { keyId: 'key_aaaa1', at: 5000, n: 1 };
  const env = signEnvelope(P, doc, k.privateKey);

  it('verifies a good signature', () => expect(verifyEnvelope<D>(P, env, ring, 'snapshot', at)).toEqual({ ok: true, doc }));
  it('rejects a changed field, another prefix and another purpose', () => {
    expect(verifyEnvelope<D>(P, { ...env, doc: { ...doc, n: 2 } }, ring, 'snapshot', at)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyEnvelope<D>('other\n', env, ring, 'snapshot', at)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyEnvelope<D>(P, env, ring, 'revocation', at)).toEqual({ ok: false, reason: 'WRONG_PURPOSE' });
  });
  it('refuses malformed envelopes, extra fields and unknown keys', () => {
    for (const bad of [null, 1, [], {}, { doc, sig: 'x' }, { ...env, extra: 1 }]) expect(verifyEnvelope<D>(P, bad, ring, 'snapshot', at)).toMatchObject({ ok: false, reason: 'MALFORMED' });
    expect(verifyEnvelope<D>(P, env, new Keyring([]), 'snapshot', at)).toEqual({ ok: false, reason: 'UNKNOWN_KEY' });
  });
  it('enforces the validity window of the key and a live clock when asked', () => {
    expect(verifyEnvelope<D>(P, signEnvelope(P, { ...doc, at: 500 }, k.privateKey), ring, 'snapshot', at)).toEqual({ ok: false, reason: 'KEY_NOT_YET_VALID' });
    expect(verifyEnvelope<D>(P, signEnvelope(P, { ...doc, at: 9500 }, k.privateKey), ring, 'snapshot', at)).toEqual({ ok: false, reason: 'KEY_EXPIRED' });
    expect(verifyEnvelope<D>(P, env, ring, 'snapshot', at, 9500)).toEqual({ ok: false, reason: 'KEY_EXPIRED' });
  });
  it('a revoked key is refused whatever it signed; a retiring key still verifies (rotation overlap)', () => {
    expect(verifyEnvelope<D>(P, env, new Keyring([{ ...k.entry, status: 'revoked' }]), 'snapshot', at)).toEqual({ ok: false, reason: 'KEY_REVOKED' });
    expect(verifyEnvelope<D>(P, env, new Keyring([{ ...k.entry, status: 'retiring' }]), 'snapshot', at).ok).toBe(true);
  });
});

describe('keyring config', () => {
  const k = generateSigningKey('key_aaaa1', 'snapshot');
  it('parses a valid config and reports the overlap', () => {
    const k2 = generateSigningKey('key_bbbb2', 'snapshot');
    const ring = parseKeyring({ keys: [k.entry, k2.entry] });
    expect(ring.usable('snapshot', 10).map((e) => e.keyId)).toEqual(['key_aaaa1', 'key_bbbb2']);
    expect(ring.usable('revocation', 10)).toEqual([]);
  });
  it('refuses anything doubtful', () => {
    expect(() => parseKeyring({})).toThrow();
    expect(() => parseKeyring({ keys: [{ ...k.entry, publicKey: 'short' }] })).toThrow(/publicKey/);
    expect(() => parseKeyring({ keys: [{ ...k.entry, status: 'on' }] })).toThrow(/status/);
    expect(() => parseKeyring({ keys: [{ ...k.entry, keyId: 'KEY' }] })).toThrow(/keyId/);
    expect(() => parseKeyring({ keys: [k.entry, k.entry] })).toThrow(/duplicate/);
  });
});
