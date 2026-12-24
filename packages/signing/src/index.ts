import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { canonicalJson, type Json } from '@kiorly/provider-sites-site-model';

/**
 * Signing primitives shared by the snapshot store and the revocation feed: Ed25519, a keyring that is the trust anchor of a node, and a signed envelope
 * `{ doc, sig }` whose signature covers a domain-separation prefix plus the canonical bytes of `doc` (which always carries its own `keyId`).
 * Private keys never appear here except in `signEnvelope` and the test helper `generateSigningKey`; serving nodes hold public keys only.
 */
export type KeyPurpose = 'snapshot' | 'revocation';
export type KeyStatus = 'active' | 'retiring' | 'revoked';

export interface KeyEntry {
  keyId: string;
  purpose: KeyPurpose;
  /** Raw 32-byte Ed25519 public key, unpadded base64url. */
  publicKey: string;
  /** Epoch ms. A signature is accepted only when the document's signing time lies inside [notBefore, notAfter]. */
  notBefore: number;
  notAfter: number | null;
  /** `active` signs and verifies, `retiring` only verifies (rotation overlap), `revoked` is refused everywhere. */
  status: KeyStatus;
}

export type SigReject = 'MALFORMED' | 'UNKNOWN_KEY' | 'WRONG_PURPOSE' | 'KEY_REVOKED' | 'KEY_NOT_YET_VALID' | 'KEY_EXPIRED' | 'BAD_SIGNATURE';
export type Verified<T> = { ok: true; doc: T } | { ok: false; reason: SigReject };

const KEY_ID = /^key_[a-z0-9]{4,32}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;
const PUB = /^[A-Za-z0-9_-]{43}$/;
const isTime = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export class Keyring {
  private readonly keys = new Map<string, { entry: KeyEntry; key: KeyObject }>();
  constructor(entries: readonly KeyEntry[]) {
    for (const e of entries) {
      if (this.keys.has(e.keyId)) throw new Error(`keyring: duplicate keyId ${e.keyId}`);
      this.keys.set(e.keyId, { entry: e, key: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: e.publicKey }, format: 'jwk' }) });
    }
  }
  get size(): number { return this.keys.size; }
  entries(): KeyEntry[] { return [...this.keys.values()].map((k) => k.entry); }
  /** Keys that would verify a signature made at `atMs` for a purpose: more than one means a rotation overlap is in progress. */
  usable(purpose: KeyPurpose, atMs: number): KeyEntry[] {
    return this.entries().filter((e) => e.purpose === purpose && e.status !== 'revoked' && atMs >= e.notBefore && (e.notAfter === null || atMs <= e.notAfter));
  }
  /** `atMs` is the time the document says it was signed; `liveMs` (optional) is the verifier's own clock for documents that must not outlive their key. */
  lookup(keyId: string, purpose: KeyPurpose, atMs: number, liveMs?: number): { ok: true; key: KeyObject } | { ok: false; reason: SigReject } {
    const k = this.keys.get(keyId);
    if (!k) return { ok: false, reason: 'UNKNOWN_KEY' };
    if (k.entry.purpose !== purpose) return { ok: false, reason: 'WRONG_PURPOSE' };
    if (k.entry.status === 'revoked') return { ok: false, reason: 'KEY_REVOKED' };
    if (atMs < k.entry.notBefore) return { ok: false, reason: 'KEY_NOT_YET_VALID' };
    const end = k.entry.notAfter;
    if (end !== null && (atMs > end || (liveMs !== undefined && liveMs > end))) return { ok: false, reason: 'KEY_EXPIRED' };
    return { ok: true, key: k.key };
  }
}

/** Parses the node's keyring config (`{ "keys": [...] }`). Anything unexpected throws: a node with a doubtful trust anchor must not start. */
export function parseKeyring(raw: unknown): Keyring {
  const keys = (raw as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new Error('keyring: { keys: [...] } required');
  return new Keyring(keys.map((k: unknown, i): KeyEntry => {
    const o = (k ?? {}) as Record<string, unknown>;
    const bad = (m: string): never => { throw new Error(`keyring.keys[${i}]: ${m}`); };
    if (typeof o['keyId'] !== 'string' || !KEY_ID.test(o['keyId'])) bad('keyId must look like key_<a-z0-9>');
    if (o['purpose'] !== 'snapshot' && o['purpose'] !== 'revocation') bad('purpose must be snapshot or revocation');
    if (typeof o['publicKey'] !== 'string' || !PUB.test(o['publicKey'])) bad('publicKey must be a raw 32-byte key in base64url');
    if (!isTime(o['notBefore'])) bad('notBefore must be epoch ms');
    if (o['notAfter'] !== null && !isTime(o['notAfter'])) bad('notAfter must be epoch ms or null');
    if (o['status'] !== 'active' && o['status'] !== 'retiring' && o['status'] !== 'revoked') bad('status must be active, retiring or revoked');
    return o as unknown as KeyEntry;
  }));
}

export interface SignedEnvelope<T> { doc: T; sig: string }
const bytes = (prefix: string, doc: unknown): Buffer => Buffer.from(prefix + canonicalJson(doc as Json), 'utf8');

export function signEnvelope<T extends { keyId: string }>(prefix: string, doc: T, privateKey: KeyObject): SignedEnvelope<T> {
  return { doc, sig: sign(null, bytes(prefix, doc), privateKey).toString('base64url') };
}

/**
 * Verifies shape, key (purpose, status, validity window) and signature, in that order. `signedAtMs` comes from inside the document, so it is covered by the signature.
 * Failure never throws and never says more than a closed reason code.
 */
export function verifyEnvelope<T extends { keyId: string }>(prefix: string, env: unknown, ring: Keyring, purpose: KeyPurpose, signedAtMs: (doc: T) => number, liveMs?: number): Verified<T> {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return { ok: false, reason: 'MALFORMED' };
  const e = env as { doc?: unknown; sig?: unknown };
  const keys = Object.keys(e);
  if (keys.length !== 2 || typeof e.sig !== 'string' || !SIG.test(e.sig) || e.doc === null || typeof e.doc !== 'object') return { ok: false, reason: 'MALFORMED' };
  const doc = e.doc as T;
  if (typeof doc.keyId !== 'string') return { ok: false, reason: 'MALFORMED' };
  const at = signedAtMs(doc);
  if (!isTime(at)) return { ok: false, reason: 'MALFORMED' };
  const k = ring.lookup(doc.keyId, purpose, at, liveMs);
  if (!k.ok) return k;
  try {
    return verify(null, bytes(prefix, doc), k.key, Buffer.from(e.sig, 'base64url')) ? { ok: true, doc } : { ok: false, reason: 'BAD_SIGNATURE' };
  } catch {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
}

export interface SigningKey { keyId: string; privateKey: KeyObject; entry: KeyEntry }
/** Fresh key pair plus its keyring entry (tests, local rehearsal and the key ceremony tool). Production private keys live in the deployment's KMS or sealed key service, not here. */
export function generateSigningKey(keyId: string, purpose: KeyPurpose, over: Partial<Pick<KeyEntry, 'notBefore' | 'notAfter' | 'status'>> = {}): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  return { keyId, privateKey, entry: { keyId, purpose, publicKey: jwk.x, notBefore: 0, notAfter: null, status: 'active', ...over } };
}
/** Deterministic key from a label, for vectors that must be byte-stable. Synthetic only: the seed is public. */
export function syntheticSigningKey(keyId: string, purpose: KeyPurpose, label: string, over: Partial<Pick<KeyEntry, 'notBefore' | 'notAfter' | 'status'>> = {}): SigningKey {
  const seed = Buffer.alloc(32); seed.write(`kiorly-provider-sites synthetic ${label}`.slice(0, 32));
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { x: string };
  return { keyId, privateKey, entry: { keyId, purpose, publicKey: jwk.x, notBefore: 0, notAfter: null, status: 'active', ...over } };
}
export { MetricsRegistry, NOOP_METRICS } from './metrics.js';
export type { MetricsSink } from './metrics.js';
