/**
 * LOCAL COPY OF THE CONTRACT SHAPE for `RevocationDoc v1` (design `PROVIDER_SITES_REVOCATION_DESIGN_2026-12-24`, section 2.2).
 * It exists only so the contract tests (R1) can run before the contract is published by its owner repo. When the owner publishes it
 * (R3 signer / `kiorly-contracts`), these tests are pointed at the published package and this file is deleted.
 * Test-only: never imported by `src/` and never built into `dist/`.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

export const DOC_VERSION = 1;
/** Domain separation: a signature over a revocation doc can never be replayed as any other signed message. */
export const SIGNING_PREFIX = 'kiorly.revocation-doc.v1\n';
export const GENESIS_PREV_HASH = `sha256:${'0'.repeat(64)}`;
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const MAX_VALIDITY_MS = 8_000;
export const SKEW_BUDGET_MS = 2_000;

export interface RevocationDoc {
  v: 1;
  seq: number;
  prevHash: string;
  issuedAt: number;
  validUntil: number;
  stateRoot: string;
  shard: number;
  keyId: string;
}
export interface SignedRevocationDoc {
  doc: RevocationDoc;
  /** Ed25519 signature, base64url, 64 bytes. */
  sig: string;
}

/** Complete state of one shard. Entries are state, not events (design 2.2). */
export interface ShardState {
  siteEpoch: Record<string, number>;
  domainEpoch: Record<string, number>;
  consent: Record<string, { version: number; state: 'ACTIVE' | 'WITHDRAWN' }>;
  takedown: Record<string, { class: 'SITE' | 'HOST' | 'TENANT'; reason: 'POLICY' | 'ABUSE' | 'LEGAL' | 'SECURITY' | 'OTHER' }>;
  globalEpoch: number;
}

const DOC_FIELDS = ['v', 'seq', 'prevHash', 'issuedAt', 'validUntil', 'stateRoot', 'shard', 'keyId'] as const;
const HASH = /^sha256:[0-9a-f]{64}$/;
const KEY_ID = /^key_[a-z0-9]{4,32}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/; // 64 bytes in unpadded base64url
const isInt = (n: unknown, min: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min;

export function validateDocShape(input: unknown): { ok: true; value: RevocationDoc } | { ok: false; errors: string[] } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['$: object required'] };
  const o = input as Record<string, unknown>;
  const errors: string[] = [];
  for (const k of Object.keys(o)) if (!(DOC_FIELDS as readonly string[]).includes(k)) errors.push(`$.${k}: unknown field`);
  for (const k of DOC_FIELDS) if (!(k in o)) errors.push(`$.${k}: required`);
  if (o['v'] !== DOC_VERSION) errors.push('$.v: unsupported version');
  if (!isInt(o['seq'], 1)) errors.push('$.seq: integer >= 1');
  if (typeof o['prevHash'] !== 'string' || !HASH.test(o['prevHash'])) errors.push('$.prevHash: sha256 hash');
  if (!isInt(o['issuedAt'], 1)) errors.push('$.issuedAt: epoch ms integer');
  if (!isInt(o['validUntil'], 1)) errors.push('$.validUntil: epoch ms integer');
  if (isInt(o['issuedAt'], 1) && isInt(o['validUntil'], 1)) {
    if (o['validUntil'] <= o['issuedAt']) errors.push('$.validUntil: must be after issuedAt');
    else if (o['validUntil'] - o['issuedAt'] > MAX_VALIDITY_MS) errors.push('$.validUntil: validity longer than 8 s defeats the dead-man switch');
  }
  if (typeof o['stateRoot'] !== 'string' || !HASH.test(o['stateRoot'])) errors.push('$.stateRoot: sha256 hash');
  if (!isInt(o['shard'], 0) || (o['shard'] as number) > 4095) errors.push('$.shard: integer 0..4095');
  if (typeof o['keyId'] !== 'string' || !KEY_ID.test(o['keyId'])) errors.push('$.keyId: key_ handle');
  return errors.length ? { ok: false, errors } : { ok: true, value: input as RevocationDoc };
}

export function validateEnvelopeShape(input: unknown): { ok: true; value: SignedRevocationDoc } | { ok: false; errors: string[] } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['$: object required'] };
  const o = input as Record<string, unknown>;
  const errors: string[] = [];
  for (const k of Object.keys(o)) if (k !== 'doc' && k !== 'sig') errors.push(`$.${k}: unknown field`);
  if (typeof o['sig'] !== 'string' || !SIG.test(o['sig'])) errors.push('$.sig: 64-byte base64url signature');
  const d = validateDocShape(o['doc']);
  if (!d.ok) errors.push(...d.errors);
  return errors.length ? { ok: false, errors } : { ok: true, value: input as SignedRevocationDoc };
}

/**
 * Canonical encoding: UTF-8 JSON, object keys sorted by code unit, no whitespace, integers only (the schema has no floats, so there is
 * no number-format ambiguity), strings only from restricted alphabets (no escapes needed). Anything else throws.
 */
export function canonicalize(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('canonicalize: only safe integers');
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`).join(',')}}`;
  }
  throw new Error('canonicalize: unsupported value');
}

export const sha256Hex = (s: string): string => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;
export const signingInput = (doc: RevocationDoc): Buffer => Buffer.from(SIGNING_PREFIX + canonicalize(doc), 'utf8');
/** Chain link: the next doc's `prevHash` is the hash of the canonical previous doc (signature excluded). */
export const docHash = (doc: RevocationDoc): string => sha256Hex(canonicalize(doc));
export const stateRootOf = (state: ShardState): string => sha256Hex(canonicalize(state));

const b64urlToBuf = (s: string): Buffer => Buffer.from(s, 'base64url');

export function verifySignature(env: SignedRevocationDoc, publicKey: KeyObject): boolean {
  try {
    const raw = b64urlToBuf(env.sig);
    if (raw.length !== 64) return false;
    return verify(null, signingInput(env.doc), publicKey, raw);
  } catch {
    return false;
  }
}

/** Raw 32-byte Ed25519 public key to KeyObject (SPKI prefix for Ed25519). */
export function publicKeyFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
}

export type RejectReason =
  | 'MALFORMED' | 'UNKNOWN_KEY' | 'BAD_SIGNATURE' | 'WRONG_SHARD' | 'SEQ_REGRESSION' | 'SEQ_REPLAY_MISMATCH' | 'CHAIN_BREAK'
  | 'ISSUED_IN_FUTURE' | 'EXPIRED_ON_ARRIVAL' | 'STATE_ROOT_MISMATCH';

export type Accept =
  | { accepted: true; kind: 'NEXT' | 'IDEMPOTENT' | 'GAP_FULL_FETCH_REQUIRED' }
  | { accepted: false; failClosed: true; reason: RejectReason };

export interface RendererView {
  shard: number;
  /** keyId to public key; two keys are valid during rotation. */
  keyring: ReadonlyMap<string, KeyObject>;
  last: { seq: number; hash: string; doc: RevocationDoc } | null;
}

/** Reference acceptance rules every renderer must follow (A9, A10). The caller keeps the previous state when `accepted` is false. */
export function evaluateDoc(raw: unknown, view: RendererView, nowMs: number): Accept {
  const reject = (reason: RejectReason): Accept => ({ accepted: false, failClosed: true, reason });
  const shape = validateEnvelopeShape(raw);
  if (!shape.ok) return reject('MALFORMED');
  const { doc } = shape.value;
  const key = view.keyring.get(doc.keyId);
  if (!key) return reject('UNKNOWN_KEY');
  if (!verifySignature(shape.value, key)) return reject('BAD_SIGNATURE');
  if (doc.shard !== view.shard) return reject('WRONG_SHARD');
  if (doc.issuedAt > nowMs + SKEW_BUDGET_MS) return reject('ISSUED_IN_FUTURE');
  if (nowMs > doc.validUntil + SKEW_BUDGET_MS) return reject('EXPIRED_ON_ARRIVAL');
  const last = view.last;
  if (!last) return { accepted: true, kind: doc.seq === 1 ? 'NEXT' : 'GAP_FULL_FETCH_REQUIRED' };
  if (doc.seq < last.seq) return reject('SEQ_REGRESSION');
  if (doc.seq === last.seq) return docHash(doc) === last.hash ? { accepted: true, kind: 'IDEMPOTENT' } : reject('SEQ_REPLAY_MISMATCH');
  if (doc.seq === last.seq + 1) return doc.prevHash === last.hash ? { accepted: true, kind: 'NEXT' } : reject('CHAIN_BREAK');
  return { accepted: true, kind: 'GAP_FULL_FETCH_REQUIRED' };
}

/** After applying a doc, the renderer's own state must hash to `stateRoot`; a mismatch means a missed event and triggers a full fetch. */
export const stateMatchesRoot = (doc: RevocationDoc, localState: ShardState): boolean => stateRootOf(localState) === doc.stateRoot;

/**
 * Heartbeat dead-man switch: state is authoritative only while the newest accepted doc is fresh. The bound is `validUntil + skew`,
 * at most 8 s + 2 s = 10 s after issue, even if the revocation source is unreachable (A3, T5).
 */
export const isAuthoritative = (doc: RevocationDoc, nowMs: number): boolean => nowMs <= doc.validUntil + SKEW_BUDGET_MS;
