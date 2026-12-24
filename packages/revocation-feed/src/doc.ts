import { createHash } from 'node:crypto';
import { verifyEnvelope, type Keyring, type SigReject } from '@kiorly/provider-sites-signing';
import { canonicalJson, type Json } from '@kiorly/provider-sites-site-model';
import { validateRevocationEvent, type RevocationEvent } from '@kiorly/provider-sites-revocation';

/**
 * Signed revocation feed, version 1. Same document shape, signing prefix and canonical bytes as `RevocationDoc v1` in the design
 * (`packages/revocation/contract`, pinned by a cross-check test), so the contract vectors apply to it unchanged.
 *
 * The signed document is a HEARTBEAT: `{ v, seq, prevHash, issuedAt, validUntil, stateRoot, shard, keyId }` plus an Ed25519 signature. It carries no events itself.
 * `stateRoot` is the hash of the complete current state of the shard (the set of ACTIVE revocations), so a node that missed anything detects it and refetches.
 * A node believes "nothing else is revoked" only while the newest verified heartbeat is fresh (`validUntil` minus a reserve, and a configurable maximum staleness);
 * after that it fails closed. That dead-man switch is what bounds exposure when the feed or its transport is down or blocked.
 */
export const FEED_DOC_PREFIX = 'kiorly.revocation-doc.v1\n';
export const FEED_HEARTBEAT_MS = 2_000;
export const FEED_MAX_VALIDITY_MS = 8_000;
/** The node stops trusting a heartbeat this long before its `validUntil` (own clock), keeping the clock-skew budget inside the 10 s bound. */
export const FEED_AUTHORITY_RESERVE_MS = 1_000;
/** A valid heartbeat that looks issued more than this in the node clock's future means the node clock is slow: deny until a sane heartbeat arrives. */
export const FEED_SLOW_CLOCK_ALARM_MS = 500;
/** After a heartbeat announces a state root the node has not loaded yet, the previous state may be used this long, then it denies. */
export const FEED_UNSYNC_GRACE_MS = 2_000;
export const GENESIS_PREV_HASH = `sha256:${'0'.repeat(64)}`;

export interface FeedDoc { v: 1; seq: number; prevHash: string; issuedAt: number; validUntil: number; stateRoot: string; shard: number; keyId: string }
export interface FeedState { v: 1; shard: number; shardCount: number; events: RevocationEvent[] }
export type SignedFeedDoc = { doc: FeedDoc; sig: string };

const HASH = /^sha256:[0-9a-f]{64}$/;
const int = (min: number, max = Number.MAX_SAFE_INTEGER) => (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const FIELD_RULES: Record<keyof FeedDoc, (v: unknown) => boolean> = {
  v: (v) => v === 1,
  seq: int(1),
  prevHash: (v) => typeof v === 'string' && HASH.test(v),
  issuedAt: int(1),
  validUntil: int(1),
  stateRoot: (v) => typeof v === 'string' && HASH.test(v),
  shard: int(0, 4095),
  keyId: (v) => typeof v === 'string' && /^key_[a-z0-9]{4,32}$/.test(v),
};

export function isFeedDoc(d: unknown): d is FeedDoc {
  if (d === null || typeof d !== 'object' || Array.isArray(d)) return false;
  const o = d as Record<string, unknown>;
  const names = Object.keys(FIELD_RULES) as (keyof FeedDoc)[];
  if (Object.keys(o).length !== names.length || !names.every((n) => n in o && FIELD_RULES[n](o[n]))) return false;
  const span = (o['validUntil'] as number) - (o['issuedAt'] as number);
  return span > 0 && span <= FEED_MAX_VALIDITY_MS;
}

export const sha256Of = (value: unknown): string => `sha256:${createHash('sha256').update(canonicalJson(value as Json), 'utf8').digest('hex')}`;
/** Chain link: the next heartbeat's `prevHash`. Signature excluded, as in the contract. */
export const docHashOf = (doc: FeedDoc): string => sha256Of(doc);
export const stateRootOf = (state: FeedState): string => sha256Of(state);
/** Which shard a site belongs to. Stable for a given shard count; the count is part of the signed state, so a mismatch is detected, not silently mis-routed. */
export const shardOf = (siteRef: string, shardCount: number): number => Number.parseInt(createHash('sha256').update(siteRef, 'utf8').digest('hex').slice(0, 8), 16) % shardCount;

/** Shape and content check of a state object: every event valid, every event in this shard, no duplicates, sorted (so equal sets hash equally). */
export function validateFeedState(input: unknown, shard: number, shardCount: number): { ok: true; value: FeedState } | { ok: false; reason: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'STATE_MALFORMED' };
  const o = input as Record<string, unknown>;
  if (Object.keys(o).length !== 4 || o['v'] !== 1 || o['shard'] !== shard || o['shardCount'] !== shardCount || !Array.isArray(o['events'])) return { ok: false, reason: 'STATE_MALFORMED' };
  if (shardCount < 1 || shardCount > 4096 || !Number.isInteger(shardCount)) return { ok: false, reason: 'STATE_SHARD_COUNT' };
  const refs = new Set<string>();
  let prev = '';
  for (const e of o['events']) {
    const v = validateRevocationEvent(e);
    if (!v.ok) return { ok: false, reason: 'STATE_EVENT_INVALID' };
    if (shardOf(v.value.siteRef, shardCount) !== shard) return { ok: false, reason: 'STATE_EVENT_WRONG_SHARD' };
    if (refs.has(v.value.eventRef) || v.value.eventRef < prev) return { ok: false, reason: 'STATE_NOT_CANONICAL' };
    refs.add(v.value.eventRef); prev = v.value.eventRef;
  }
  return { ok: true, value: input as FeedState };
}

export type FeedReject =
  | SigReject | 'WRONG_SHARD' | 'SEQ_REGRESSION' | 'SEQ_REPLAY_MISMATCH' | 'CHAIN_BREAK' | 'ISSUED_IN_FUTURE' | 'EXPIRED_ON_ARRIVAL';
export type FeedAccept = { accepted: true; doc: FeedDoc; kind: 'FIRST' | 'NEXT' | 'IDEMPOTENT' | 'GAP' } | { accepted: false; reason: FeedReject; slowClock?: true };
export interface FeedView { shard: number; ring: Keyring; last: { seq: number; hash: string } | null }

/**
 * Acceptance rules for one heartbeat (every rejection is fail-closed: the caller keeps its previous state and never extends its authority).
 * Replay protection: a lower `seq` is refused, an equal `seq` must be byte-identical, the next `seq` must chain by `prevHash`, a jump forward is accepted
 * only as a GAP (the caller must then load and verify the state); an old heartbeat is also refused simply by being expired.
 */
export function evaluateFeedDoc(raw: unknown, view: FeedView, nowMs: number): FeedAccept {
  const v = verifyEnvelope<FeedDoc>(FEED_DOC_PREFIX, raw, view.ring, 'revocation', (d) => d.issuedAt, nowMs);
  if (!v.ok) return { accepted: false, reason: v.reason };
  const doc = v.doc;
  if (!isFeedDoc(doc)) return { accepted: false, reason: 'MALFORMED' };
  if (doc.shard !== view.shard) return { accepted: false, reason: 'WRONG_SHARD' };
  if (doc.issuedAt > nowMs + FEED_SLOW_CLOCK_ALARM_MS) return { accepted: false, reason: 'ISSUED_IN_FUTURE', slowClock: true };
  if (nowMs > doc.validUntil - FEED_AUTHORITY_RESERVE_MS) return { accepted: false, reason: 'EXPIRED_ON_ARRIVAL' };
  const last = view.last;
  if (!last) return { accepted: true, doc, kind: doc.seq === 1 ? 'FIRST' : 'GAP' };
  if (doc.seq < last.seq) return { accepted: false, reason: 'SEQ_REGRESSION' };
  if (doc.seq === last.seq) return docHashOf(doc) === last.hash ? { accepted: true, doc, kind: 'IDEMPOTENT' } : { accepted: false, reason: 'SEQ_REPLAY_MISMATCH' };
  if (doc.seq === last.seq + 1) return doc.prevHash === last.hash ? { accepted: true, doc, kind: 'NEXT' } : { accepted: false, reason: 'CHAIN_BREAK' };
  return { accepted: true, doc, kind: 'GAP' };
}
