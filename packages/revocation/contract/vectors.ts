/**
 * Synthetic signature vectors. The key is derived from a public, fixed, obviously fake seed; it signs nothing real and is valid in no
 * environment. Ed25519 signatures are deterministic (RFC 8032), so the `sig` literals below pin the canonical encoding byte for byte.
 */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { SIGNING_PREFIX, canonicalize, docHash, signingInput, type RevocationDoc, type SignedRevocationDoc } from './revocation-doc.v1.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
export function syntheticKeyPair(label: string): { privateKey: KeyObject; publicKey: KeyObject; publicRaw: Buffer } {
  const seed = createHash('sha256').update(`kiorly-provider-sites synthetic revocation test key: ${label}`, 'utf8').digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  const publicRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, publicKey, publicRaw: Buffer.from(publicRaw) };
}

export const signDoc = (doc: RevocationDoc, privateKey: KeyObject): SignedRevocationDoc => ({
  doc,
  sig: sign(null, signingInput(doc), privateKey).toString('base64url'),
});

export const T0 = Date.parse('2026-12-24T12:00:00Z');
export const emptyRoot = `sha256:${'a'.repeat(64)}`;

export function makeDoc(over: Partial<RevocationDoc> = {}): RevocationDoc {
  return { v: 1, seq: 1, prevHash: `sha256:${'0'.repeat(64)}`, issuedAt: T0, validUntil: T0 + 8_000, stateRoot: emptyRoot, shard: 7, keyId: 'key_synth1', ...over };
}

/** A chain of n heartbeats, two seconds apart, correctly linked. */
export function makeChain(n: number, privateKey: KeyObject, over: Partial<RevocationDoc> = {}): SignedRevocationDoc[] {
  const out: SignedRevocationDoc[] = [];
  let prev = `sha256:${'0'.repeat(64)}`;
  for (let i = 1; i <= n; i++) {
    const doc = makeDoc({ seq: i, prevHash: prev, issuedAt: T0 + (i - 1) * 2_000, validUntil: T0 + (i - 1) * 2_000 + 8_000, ...over });
    out.push(signDoc(doc, privateKey));
    prev = docHash(doc);
  }
  return out;
}

export { SIGNING_PREFIX, canonicalize };
