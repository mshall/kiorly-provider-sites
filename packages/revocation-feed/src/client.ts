import { NOOP_METRICS, type Keyring, type MetricsSink } from '@kiorly/provider-sites-signing';
import { isRevocation, propagationCompliant, type RevocationEvent } from '@kiorly/provider-sites-revocation';
import {
  FEED_AUTHORITY_RESERVE_MS, FEED_UNSYNC_GRACE_MS, docHashOf, evaluateFeedDoc, shardOf, stateRootOf, validateFeedState,
  type FeedDoc,
} from './doc.js';
import type { FeedSource } from './source.js';

/**
 * The serving node's side of the feed. It verifies every heartbeat and state, keeps only verified state, and answers `activeFor` with
 * UNAVAILABLE (the handler's fail-closed 503) whenever the state cannot be proven fresh. Nothing here ever extends its own authority: a rejected or missing heartbeat
 * leaves the previous one aging toward its deadline.
 *
 * Authoritative for a shard ONLY while all hold: a verified heartbeat exists; the node clock is before `validUntil` minus the reserve; the heartbeat arrived within
 * `maxStalenessMs` on the node clock (configurable, can only tighten the 8 s validity); the node clock is not detected as slow; and the state matches the heartbeat's
 * `stateRoot` (or the state is mid-sync for at most the 2 s grace).
 */
export interface FeedClientConfig {
  source: FeedSource;
  ring: Keyring;
  shardCount?: number;
  /** Poll period (default 2000 ms, never above the heartbeat validity). */
  pollMs?: number;
  /** Maximum age of the newest accepted heartbeat, measured at arrival on the node clock (default 10000, allowed 1000 to 60000). The heartbeat's own validity still applies. */
  maxStalenessMs?: number;
  now?: () => number;
  metrics?: MetricsSink;
  /** Called once per newly applied event, AFTER it is in force (so a purge never races ahead of the state: revocation first). Errors are counted, never thrown. */
  onRevocation?: (event: RevocationEvent, info: { elapsedMs: number; initial: boolean }) => void;
}

interface Shard {
  last: { doc: FeedDoc; hash: string; arrivedAt: number } | null;
  appliedRoot: string | null;
  events: Map<string, RevocationEvent>;
  bySite: Map<string, RevocationEvent[]>;
  unsyncedSince: number | null;
  slowClock: boolean;
  initialised: boolean;
}

export interface ShardHealth { shard: number; authoritative: boolean; reason: string; ageMs: number | null; seq: number | null; events: number }

export class RevocationFeedClient {
  readonly shardCount: number;
  readonly maxStalenessMs: number;
  readonly pollMs: number;
  private readonly shards: Shard[];
  private readonly now: () => number;
  private readonly metrics: MetricsSink;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(private readonly c: FeedClientConfig) {
    this.shardCount = c.shardCount ?? 1;
    if (!Number.isInteger(this.shardCount) || this.shardCount < 1 || this.shardCount > 4096) throw new Error('shardCount must be 1..4096');
    this.maxStalenessMs = c.maxStalenessMs ?? 10_000;
    if (!Number.isInteger(this.maxStalenessMs) || this.maxStalenessMs < 1_000 || this.maxStalenessMs > 60_000) throw new Error('maxStalenessMs must be 1000..60000');
    this.pollMs = c.pollMs ?? 2_000;
    if (!Number.isInteger(this.pollMs) || this.pollMs < 100 || this.pollMs > 4_000) throw new Error('pollMs must be 100..4000');
    this.now = c.now ?? (() => Date.now());
    this.metrics = c.metrics ?? NOOP_METRICS;
    this.shards = Array.from({ length: this.shardCount }, () => ({ last: null, appliedRoot: null, events: new Map(), bySite: new Map(), unsyncedSince: null, slowClock: false, initialised: false }));
  }

  /** Start periodic polling (idempotent). The timer is unref'd so it never keeps a process alive. */
  start(): void {
    if (this.timer) return;
    void this.pollOnce();
    this.timer = setInterval(() => { void this.pollOnce(); }, this.pollMs);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try { await Promise.all(this.shards.map((_, i) => this.pollShard(i))); } finally { this.polling = false; }
    this.publishGauges();
  }

  private async pollShard(i: number): Promise<void> {
    const s = this.shards[i] as Shard;
    let raw: unknown;
    try { raw = await this.c.source.fetchDoc(i); } catch { this.metrics.inc('revocation_feed_fetch_errors_total', { what: 'doc' }); return; }
    const t = this.now();
    if (raw === null) { this.metrics.inc('revocation_feed_rejected_total', { reason: 'MISSING' }); return; }
    const r = evaluateFeedDoc(raw, { shard: i, ring: this.c.ring, last: s.last ? { seq: s.last.doc.seq, hash: s.last.hash } : null }, t);
    s.slowClock = r.accepted ? false : (r.slowClock === true ? true : s.slowClock);
    if (!r.accepted) { this.metrics.inc('revocation_feed_rejected_total', { reason: r.reason }); return; }
    const doc = r.doc;
    // Freshness is measured from the first arrival of a heartbeat: re-reading the same one (idempotent) must not make a stalled feed look alive.
    if (r.kind !== 'IDEMPOTENT') s.last = { doc, hash: docHashOf(doc), arrivedAt: t };
    if (s.appliedRoot === doc.stateRoot) { s.unsyncedSince = null; return; }
    s.unsyncedSince ??= t;
    await this.loadState(i, s, doc);
  }

  private async loadState(i: number, s: Shard, doc: FeedDoc): Promise<void> {
    let raw: unknown;
    try { raw = await this.c.source.fetchState(i, doc.stateRoot); } catch { this.metrics.inc('revocation_feed_fetch_errors_total', { what: 'state' }); return; }
    const v = validateFeedState(raw, i, this.shardCount);
    if (!v.ok || stateRootOf(v.value) !== doc.stateRoot) { this.metrics.inc('revocation_feed_rejected_total', { reason: v.ok ? 'STATE_ROOT_MISMATCH' : v.reason }); return; }
    const t = this.now();
    const fresh: RevocationEvent[] = [];
    const next = new Map<string, RevocationEvent>();
    for (const e of v.value.events) { next.set(e.eventRef, e); if (!s.events.has(e.eventRef)) fresh.push(e); }
    const bySite = new Map<string, RevocationEvent[]>();
    for (const e of next.values()) bySite.set(e.siteRef, [...(bySite.get(e.siteRef) ?? []), e]);
    // Swap first (the new state is in force), then report: a listener (cache eviction, CDN purge) can never observe the event before it is enforced.
    const initial = !s.initialised;
    s.events = next; s.bySite = bySite; s.appliedRoot = doc.stateRoot; s.unsyncedSince = null; s.initialised = true;
    for (const e of fresh) this.report(e, t, initial);
  }

  private report(e: RevocationEvent, appliedAt: number, initial: boolean): void {
    const occurred = Date.parse(e.occurredAt);
    const elapsed = appliedAt - occurred;
    const cls = isRevocation(e) ? 'security' : 'normal';
    if (!initial) {
      if (!Number.isFinite(elapsed) || elapsed < 0) this.metrics.inc('revocation_clock_anomaly_total');
      else this.metrics.observe(`revocation_propagation_${cls}_ms`, elapsed);
      if (!propagationCompliant(e, appliedAt)) this.metrics.inc('revocation_sla_violations_total', { class: cls });
      this.metrics.inc('revocation_events_applied_total', { class: cls });
    }
    try { this.c.onRevocation?.(e, { elapsedMs: elapsed, initial }); } catch { this.metrics.inc('revocation_listener_errors_total'); }
  }

  /** Why a shard can or cannot be trusted right now. `reason` is a closed vocabulary. */
  shardHealth(i: number): ShardHealth {
    const s = this.shards[i] as Shard;
    const t = this.now();
    const base = { shard: i, ageMs: s.last ? t - s.last.arrivedAt : null, seq: s.last?.doc.seq ?? null, events: s.events.size };
    const no = (reason: string): ShardHealth => ({ ...base, authoritative: false, reason });
    if (!s.last) return no('NO_HEARTBEAT');
    if (s.slowClock) return no('CLOCK_SKEW');
    if (t > s.last.doc.validUntil - FEED_AUTHORITY_RESERVE_MS) return no('HEARTBEAT_EXPIRED');
    if (t - s.last.arrivedAt > this.maxStalenessMs) return no('TOO_STALE');
    if (s.appliedRoot !== s.last.doc.stateRoot && (s.unsyncedSince === null || t - s.unsyncedSince > FEED_UNSYNC_GRACE_MS)) return no('STATE_NOT_SYNCED');
    if (!s.initialised) return no('STATE_NOT_SYNCED');
    return { ...base, authoritative: true, reason: 'FRESH' };
  }
  health(): { ready: boolean; shards: ShardHealth[] } {
    const shards = this.shards.map((_, i) => this.shardHealth(i));
    return { ready: shards.every((h) => h.authoritative), shards };
  }
  /** True when every shard is authoritative. The serving path uses the per-site answer of {@link activeFor}; this feeds readiness and the last-known-good gate. */
  isAuthoritative(): boolean { return this.shards.every((_, i) => this.shardHealth(i).authoritative); }

  /** The `RevocationSource` port: events for a site, or UNAVAILABLE when that site's shard cannot be proven fresh (fail closed). */
  async activeFor(siteRef: string): Promise<readonly RevocationEvent[] | 'UNAVAILABLE'> {
    const i = shardOf(siteRef, this.shardCount);
    if (!this.shardHealth(i).authoritative) { this.metrics.inc('revocation_fail_closed_total'); return 'UNAVAILABLE'; }
    return (this.shards[i] as Shard).bySite.get(siteRef) ?? [];
  }

  private publishGauges(): void {
    let worstAge = 0, auth = 1;
    for (let i = 0; i < this.shardCount; i++) {
      const h = this.shardHealth(i);
      worstAge = Math.max(worstAge, h.ageMs ?? this.maxStalenessMs * 10);
      if (!h.authoritative) auth = 0;
    }
    this.metrics.set('revocation_feed_authoritative', auth);
    this.metrics.set('revocation_feed_age_ms', worstAge);
    this.metrics.set('revocation_feed_max_staleness_ms', this.maxStalenessMs);
  }
}
