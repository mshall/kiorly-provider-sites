import type { KeyObject } from 'node:crypto';
import { NOOP_METRICS, signEnvelope, verifyEnvelope, type Keyring, type MetricsSink } from '@kiorly/provider-sites-signing';
import { PreconditionFailedError, type ObjectStoreAdapter } from '@kiorly/provider-sites-snapshot-store';
import { validateRevocationEvent, type RevocationEvent } from '@kiorly/provider-sites-revocation';
import {
  FEED_DOC_PREFIX, FEED_MAX_VALIDITY_MS, GENESIS_PREV_HASH, docHashOf, isFeedDoc, shardOf, stateRootOf, validateFeedState,
  type FeedDoc, type FeedState, type SignedFeedDoc,
} from './doc.js';
import { docKey, stateKey } from './source.js';

/**
 * Reference signer and publisher of one shard. It runs in the control plane (the private key never reaches a serving node: production keys live in the
 * deployment's KMS or sealed key service behind `signEnvelope`'s `KeyObject`). A state change is committed with `publish()` immediately, not at the next beat.
 * Ordering: the state object is written first (create-only, content addressed), the heartbeat last, so a heartbeat can never name a state that does not exist.
 */
export interface FeedSignerConfig {
  shard: number;
  shardCount: number;
  keyId: string;
  privateKey: KeyObject;
  now?: () => number;
  /** Heartbeat validity in ms, at most 8000 (the dead-man switch). */
  validityMs?: number;
  metrics?: MetricsSink;
}

export class FeedSigner {
  private readonly events = new Map<string, RevocationEvent>();
  private last: { seq: number; hash: string } | null = null;
  private readonly now: () => number;
  private readonly metrics: MetricsSink;
  private constructor(private readonly adapter: ObjectStoreAdapter, private readonly c: FeedSignerConfig) {
    this.now = c.now ?? (() => Date.now());
    this.metrics = c.metrics ?? NOOP_METRICS;
    if ((c.validityMs ?? FEED_MAX_VALIDITY_MS) > FEED_MAX_VALIDITY_MS) throw new Error('heartbeat validity above 8 s defeats the dead-man switch');
  }

  /**
   * Starts a signer, continuing the chain and the state of the heartbeat already stored (a restart must not restart `seq`, or every node would refuse it as a regression).
   * An existing heartbeat that cannot be read or verified throws: start-up fails rather than guessing.
   */
  static async resume(adapter: ObjectStoreAdapter, config: FeedSignerConfig, ring: Keyring): Promise<FeedSigner> {
    const s = new FeedSigner(adapter, config);
    const cur = await adapter.get(docKey(config.shard));
    if (cur) {
      const v = verifyEnvelope<FeedDoc>(FEED_DOC_PREFIX, JSON.parse(new TextDecoder().decode(cur.bytes)), ring, 'revocation', (d) => d.issuedAt);
      const doc = v.ok && isFeedDoc(v.doc) ? v.doc : null;
      if (!doc || doc.shard !== config.shard) throw new Error('stored heartbeat does not verify; refusing to start a second chain');
      s.last = { seq: doc.seq, hash: docHashOf(doc) };
      const st = await adapter.get(stateKey(config.shard, doc.stateRoot));
      if (!st) throw new Error('stored heartbeat names a state that is missing');
      const parsed = validateFeedState(JSON.parse(new TextDecoder().decode(st.bytes)), config.shard, config.shardCount);
      if (!parsed.ok) throw new Error(`stored state invalid: ${parsed.reason}`);
      for (const e of parsed.value.events) s.events.set(e.eventRef, e);
    }
    return s;
  }
  static fresh(adapter: ObjectStoreAdapter, config: FeedSignerConfig): FeedSigner { return new FeedSigner(adapter, config); }

  /** Adds an ACTIVE revocation. `entitlement.changed` to ACTIVE gives content back: it removes earlier entitlement events of that site instead of being kept. */
  add(event: unknown): void {
    const v = validateRevocationEvent(event);
    if (!v.ok) throw new Error(`invalid revocation event: ${v.errors.join('; ')}`);
    const e = v.value;
    if (shardOf(e.siteRef, this.c.shardCount) !== this.c.shard) throw new Error('event belongs to another shard');
    if (e.type === 'entitlement.changed') for (const [k, o] of this.events) if (o.type === 'entitlement.changed' && o.siteRef === e.siteRef) this.events.delete(k);
    if (!(e.type === 'entitlement.changed' && e.state === 'ACTIVE')) this.events.set(e.eventRef, e);
  }
  /** Lifting a revocation is a separate, approved operator action (design 2.10); it is never automatic. */
  remove(eventRef: string): boolean { return this.events.delete(eventRef); }
  size(): number { return this.events.size; }

  /** Issues one heartbeat (and the state it names). Call on every state change and every 2 s. */
  async publish(): Promise<{ seq: number; stateRoot: string; doc: SignedFeedDoc }> {
    const state: FeedState = { v: 1, shard: this.c.shard, shardCount: this.c.shardCount, events: [...this.events.values()].sort((a, b) => (a.eventRef < b.eventRef ? -1 : 1)) };
    const root = stateRootOf(state);
    try { await this.adapter.put(stateKey(this.c.shard, root), new TextEncoder().encode(JSON.stringify(state)), { ifNoneMatch: true }); }
    catch (e) { if (!(e instanceof PreconditionFailedError)) throw e; } // content addressed: the same root is the same bytes
    const issuedAt = this.now();
    const doc: FeedDoc = { v: 1, seq: (this.last?.seq ?? 0) + 1, prevHash: this.last?.hash ?? GENESIS_PREV_HASH, issuedAt, validUntil: issuedAt + (this.c.validityMs ?? FEED_MAX_VALIDITY_MS), stateRoot: root, shard: this.c.shard, keyId: this.c.keyId };
    if (!isFeedDoc(doc)) throw new Error('refusing to sign a heartbeat that is not valid');
    const env = signEnvelope(FEED_DOC_PREFIX, doc, this.c.privateKey);
    await this.adapter.put(docKey(this.c.shard), new TextEncoder().encode(JSON.stringify(env)));
    this.last = { seq: doc.seq, hash: docHashOf(doc) };
    this.metrics.set('revocation_signer_seq', doc.seq);
    return { seq: doc.seq, stateRoot: root, doc: env };
  }
}
