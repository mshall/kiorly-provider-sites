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
  /**
   * v1.1 (additive, finding H4). Sites suspended by the operator, keyed by site id. Absent means none, so a v1.0 state hashes exactly as before.
   * Unlike `takedown` (emergency, scoped SITE, HOST or TENANT) this is the ordinary, reversible suspension.
   */
  suspension?: Record<string, { reason: 'POLICY' | 'ABUSE' | 'LEGAL' | 'SECURITY' | 'NON_PAYMENT' | 'OTHER' }>;
  /**
   * v1.1 (additive, finding H4). Entitlement exceptions only: a site listed here is NOT entitled. ACTIVE sites are not listed, so a restore
   * deletes the entry. A renderer must apply this on every request, before any cached object (a cached copy never proves entitlement).
   */
  entitlement?: Record<string, 'LAPSED' | 'SUSPENDED'>;
}

/** Version of the `ShardState` shape. 1.1 only adds optional fields to 1.0; readers of 1.0 states treat the new fields as empty. */
export const SHARD_STATE_VERSION = '1.1';
export const SHARD_STATE_FIELDS = ['siteEpoch', 'domainEpoch', 'consent', 'takedown', 'globalEpoch', 'suspension', 'entitlement'] as const;

/** Timing rules that close findings H3 and H5 (design 2.4, 5.2). All are inside the 10 s revocation bound. */
/** The renderer stops trusting a doc this long BEFORE `validUntil` by its own clock, so a clock that runs slow by up to the alarm margin plus delivery still ends by 10 s. */
export const AUTHORITY_RESERVE_MS = 1_000;
/** A doc that looks issued more than this in the future of the node clock means the node clock is slow (a doc cannot be issued before it is delivered). */
export const SKEW_ALARM_SLOW_MS = 500;
/** Delivery latency the design budgets for push (p99) and for the poll fallback; the bound below holds up to this value. */
export const MAX_DELIVERY_MS = 2_050;
/** After a doc announces a new `stateRoot`, the renderer may keep its previous state for this long while the full fetch is outstanding, then it denies (H5). */
export const UNSYNC_GRACE_MS = 2_000;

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
 * @deprecated UNSAFE for slow clocks (finding H3): it spends the 2 s skew budget on top of the 8 s validity, so a node whose clock runs slow by L
 * serves until 10 s + L after issue. Kept only so the old contract vectors still run; renderers MUST use `isAuthoritativeSkewSafe`.
 */
export const isAuthoritative = (doc: RevocationDoc, nowMs: number): boolean => nowMs <= doc.validUntil + SKEW_BUDGET_MS;

/** Heartbeat dead-man switch with the skew budget INSIDE the 10 s bound (H3): the node clock must be at least `AUTHORITY_RESERVE_MS` before `validUntil`. */
export const isAuthoritativeSkewSafe = (doc: RevocationDoc, nodeNowMs: number): boolean => nodeNowMs <= doc.validUntil - AUTHORITY_RESERVE_MS;

/** Age of a doc on the node clock at the moment it arrives. True delivery time is never negative, so a negative value is the node clock lagging. */
export const observedAgeMs = (doc: RevocationDoc, nodeNowMs: number): number => nodeNowMs - doc.issuedAt;
/** True when the node clock is slow enough that the skew-safe rule alone could exceed 10 s. The renderer then denies (`CLOCK_SKEW`) until a doc looks sane again. */
export const clockSlowAlarm = (ageMs: number): boolean => ageMs < -SKEW_ALARM_SLOW_MS;

/**
 * Worst serving time after issue, in true time, for a node whose clock lags by `slowByMs` and a doc that took `deliveryMs` to arrive.
 * `null` = the alarm fires and the node denies. Used to state the H3 bound as arithmetic that tests pin.
 */
export function worstServeAfterIssueMs(slowByMs: number, deliveryMs: number): number | null {
  if (clockSlowAlarm(deliveryMs - slowByMs)) return null;
  return MAX_VALIDITY_MS - AUTHORITY_RESERVE_MS + Math.max(0, slowByMs);
}

/**
 * Direction of the `siteEpoch` comparison (finding H4). A rendered object embeds the site epoch it was rendered under; it is current only while
 * `embedded >= stateEpoch`. Epochs only grow, so a bump (`stateEpoch` larger than the embedded value) invalidates every older object.
 * The design text `siteEpoch >= embedded epoch` reads the other way and would invalidate nothing after a bump; this function is the binding reading.
 */
export const isSiteEpochCurrent = (embeddedEpoch: number, stateEpoch: number | undefined): boolean => embeddedEpoch >= (stateEpoch ?? 0);

/** H5: how long a renderer may serve its previous state while the state for the newest `stateRoot` is not yet loaded. */
export const unsyncExpired = (unsyncedSinceMs: number | null, nowMs: number, graceMs: number = UNSYNC_GRACE_MS): boolean => unsyncedSinceMs !== null && nowMs - unsyncedSinceMs > graceMs;

export type SiteDenyReason = 'TAKEDOWN' | 'SUSPENDED' | 'ENTITLEMENT_LAPSED';
/**
 * Per-request state check (H4). Entitlement and suspension are state, so they apply to cached objects too. Unknown shape fails closed:
 * an entitlement value other than a known string cannot be read as ACTIVE because ACTIVE sites are simply absent from the map.
 */
export function siteDenyReason(s: ShardState, id: { siteId: string; host: string; tenantTag: string }): SiteDenyReason | null {
  if (`site:${id.siteId}` in s.takedown || `host:${id.host}` in s.takedown || `tenant:${id.tenantTag}` in s.takedown) return 'TAKEDOWN';
  if (s.suspension && id.siteId in s.suspension) return 'SUSPENDED';
  if (s.entitlement && id.siteId in s.entitlement) return 'ENTITLEMENT_LAPSED';
  return null;
}

/** Shape check for v1.0 and v1.1 states: unknown fields are refused, the v1.1 maps are optional. */
export function validateShardStateShape(input: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['$: object required'] };
  const o = input as Record<string, unknown>;
  const errors: string[] = [];
  for (const k of Object.keys(o)) if (!(SHARD_STATE_FIELDS as readonly string[]).includes(k)) errors.push(`$.${k}: unknown field`);
  for (const k of ['siteEpoch', 'domainEpoch', 'consent', 'takedown'] as const) if (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) errors.push(`$.${k}: object required`);
  if (!isInt(o['globalEpoch'], 0)) errors.push('$.globalEpoch: integer >= 0');
  for (const k of ['suspension', 'entitlement'] as const) if (k in o && (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k]))) errors.push(`$.${k}: object required`);
  const ent = o['entitlement'];
  if (ent && typeof ent === 'object') for (const [site, v] of Object.entries(ent)) if (v !== 'LAPSED' && v !== 'SUSPENDED') errors.push(`$.entitlement.${site}: LAPSED or SUSPENDED only (ACTIVE sites are absent)`);
  return errors.length ? { ok: false, errors } : { ok: true };
}
