import type { KeyObject } from 'node:crypto';
import {
  clockSlowAlarm, docHash, evaluateDoc, isAuthoritative, isAuthoritativeSkewSafe, isSiteEpochCurrent, observedAgeMs, siteDenyReason, unsyncExpired,
  UNSYNC_GRACE_MS, type Accept, type RendererView, type ShardState, type SignedRevocationDoc,
} from '../../packages/revocation/contract/revocation-doc.v1.js';
import { STALE_WINDOW_MS } from '@kiorly/provider-sites-revocation';
import type { FakeClock } from './clock.js';
import type { Origin } from './origin.js';
import type { Source } from './source.js';
import type { Req, Resp, Respond, ServingNode } from './types.js';

/**
 * Renderer checks that closed findings H2 to H5. A name listed in `RendererConfig.disable` switches that check off, ONLY to prove that a test
 * fails without it (negative controls). Production code has no such switch.
 */
export type CheckName = 'SKEW_ALARM' | 'AUTHORITY_RESERVE' | 'UNSYNC_GRACE' | 'SUSPENSION' | 'ENTITLEMENT' | 'SITE_EPOCH';

export interface RendererConfig {
  /** Negative controls: checks switched off for a test run. Empty in every real configuration. */
  disable?: readonly CheckName[];
  /** Rendered-object cache lifetime (design 2.4: a nonzero s-maxage is allowed only for CONTENT and must be <= 30 s). */
  contentTtlMs: number;
  /** Max time the renderer keeps using its previous state after a doc with a new `stateRoot` while the full fetch is outstanding. */
  unsyncGraceMs: number;
  originLatencyMs: number;
  /** Cache policy handed to the CDN: revalidate every time, or the current default of 300 s plus 60 s SWR (finding F2). */
  cdnPolicy: 'NO_CACHE' | 'TTL_BASELINE';
}
export const DEFAULT_RENDERER: RendererConfig = { contentTtlMs: 30_000, unsyncGraceMs: UNSYNC_GRACE_MS, originLatencyMs: 40, cdnPolicy: 'NO_CACHE' };

interface Obj {
  siteId: string; tenantTag: string; host: string; path: string; version: number; media: string[];
  consentVersions: Record<string, number>; siteEpoch: number; domainEpoch: number; globalEpoch: number; storedAt: number; etag: string;
}

type Gate = { ok: true; state: ShardState; authUntilMs: number } | { ok: false; resp: Resp };

/**
 * Renderer node with the revocation client of design 2.4. Checks run before any body bytes, in this order:
 * heartbeat, takedown, host binding and domain epoch, site epoch, media consent, entitlement.
 */
export class Renderer implements ServingNode {
  readonly kind = 'renderer' as const;
  /** False = partitioned from the revocation source (no push, no poll, no state fetch). */
  reachable = true;
  /** Local clock error in ms (positive = clock runs ahead). Drives the skew drill. */
  clockOffsetMs = 0;
  readonly rejects: string[] = [];
  private view: RendererView;
  private state: ShardState | null = null;
  private stateRoot: string | null = null;
  private unsyncedSince: number | null = null;
  private fetching = false;
  /** True while the newest accepted doc looked issued in the node clock's future by more than the alarm margin (slow clock, finding H3). */
  private skewAlarm = false;
  private readonly cache = new Map<string, Obj>();

  constructor(
    readonly id: string, private readonly clock: FakeClock, private readonly origin: Origin, private readonly source: Source,
    keyring: ReadonlyMap<string, KeyObject>, private readonly cfg: RendererConfig = DEFAULT_RENDERER,
  ) {
    this.view = { shard: source.cfg.shard, keyring, last: null };
    source.attach(this);
  }

  private nodeNow(): number { return this.clock.now() + this.clockOffsetMs; }
  private on(c: CheckName): boolean { return !(this.cfg.disable ?? []).includes(c); }

  /** Receives a doc from push or poll. Rejections keep the previous state (fail closed is decided at request time). */
  onDoc(raw: unknown): Accept {
    const acc = evaluateDoc(raw, this.view, this.nodeNow());
    if (!acc.accepted) {
      this.rejects.push(acc.reason);
      // A validly signed doc that looks issued in the future is evidence of a slow node clock (H3): deny until a sane doc arrives.
      if (acc.reason === 'ISSUED_IN_FUTURE') this.skewAlarm = true;
      return acc;
    }
    if (acc.kind === 'IDEMPOTENT') return acc;
    const env = raw as SignedRevocationDoc;
    this.view = { ...this.view, last: { seq: env.doc.seq, hash: docHash(env.doc), doc: env.doc } };
    this.skewAlarm = clockSlowAlarm(observedAgeMs(env.doc, this.nodeNow()));
    if (this.stateRoot === env.doc.stateRoot) this.unsyncedSince = null;
    else { this.unsyncedSince ??= this.nodeNow(); this.syncStateIfNeeded(); }
    return acc;
  }

  syncStateIfNeeded(): void {
    const last = this.view.last;
    if (!last || this.fetching || this.stateRoot === last.doc.stateRoot || !this.reachable) return;
    this.fetching = true;
    const root = last.doc.stateRoot;
    this.source.fetchState(this, root, (s) => {
      this.fetching = false;
      if (s && this.view.last?.doc.stateRoot === root) { this.state = s; this.stateRoot = root; this.unsyncedSince = null; }
      this.syncStateIfNeeded();
    });
  }

  evictSite(siteId: string): void { for (const [k, o] of this.cache) if (o.siteId === siteId) this.cache.delete(k); }

  private deny(status: 404 | 503, reason: string, extra: Partial<Resp['meta']> = {}): Resp {
    return { status, meta: { node: this.id, reason, ...extra }, cache: 'NO_CACHE' };
  }

  private gate(): Gate {
    const last = this.view.last;
    if (!last) return { ok: false, resp: this.deny(503, 'NO_HEARTBEAT') };
    const fresh = this.on('AUTHORITY_RESERVE') ? isAuthoritativeSkewSafe(last.doc, this.nodeNow()) : isAuthoritative(last.doc, this.nodeNow());
    if (!fresh) return { ok: false, resp: this.deny(503, 'HEARTBEAT_STALE') };
    if (this.skewAlarm && this.on('SKEW_ALARM')) return { ok: false, resp: this.deny(503, 'CLOCK_SKEW') };
    if (!this.state) return { ok: false, resp: this.deny(503, 'NO_STATE') };
    // H5: unsynced state is a grace period, then deny (fail closed). `unsyncGraceMs` is the contract value unless a test overrides it.
    const graceOver = unsyncExpired(this.unsyncedSince, this.nodeNow(), this.cfg.unsyncGraceMs);
    if (this.on('UNSYNC_GRACE') && this.stateRoot !== last.doc.stateRoot && graceOver) return { ok: false, resp: this.deny(503, 'STATE_UNSYNCED') };
    return { ok: true, state: this.state, authUntilMs: last.doc.validUntil };
  }

  /** Per-request state check (H4): takedown always; suspension and entitlement unless switched off for a negative control. */
  private denyReason(s: ShardState, siteId: string, host: string, tenantTag: string): string | null {
    const r = siteDenyReason(s, { siteId, host, tenantTag });
    if (r === 'SUSPENDED' && !this.on('SUSPENSION')) return null;
    if (r === 'ENTITLEMENT_LAPSED' && !this.on('ENTITLEMENT')) return null;
    return r;
  }

  private activeConsent(s: ShardState, ref: string): number | null {
    const c = s.consent[ref];
    return c && c.state === 'ACTIVE' ? c.version : null; // unknown consent is not consent (fail closed)
  }

  private valid(o: Obj, s: ShardState): boolean {
    if (o.globalEpoch !== s.globalEpoch) return false;
    if ((s.domainEpoch[o.host] ?? 0) !== o.domainEpoch) return false;
    if (this.on('SITE_EPOCH') && !isSiteEpochCurrent(o.siteEpoch, s.siteEpoch[o.siteId])) return false;
    for (const ref of o.media) if (this.activeConsent(s, ref) !== o.consentVersions[ref]) return false;
    return true;
  }

  private ok(o: Obj, g: Extract<Gate, { ok: true }>, req: Req, stale = false): Resp {
    const same = req.etag === o.etag;
    return {
      status: same ? 304 : 200, etag: o.etag, cache: this.cfg.cdnPolicy === 'NO_CACHE' ? 'NO_CACHE' : { sMaxageS: 300, swrS: 60 },
      ...(same ? {} : { body: { tenantTag: o.tenantTag, version: o.version, media: [...o.media] } }),
      meta: { node: this.id, reason: stale ? 'STALE_ORIGIN_DOWN' : 'OK', siteId: o.siteId, authUntilMs: g.authUntilMs, stale },
    };
  }

  handle(req: Req, cb: Respond): void {
    const g = this.gate();
    if (!g.ok) return cb(g.resp);
    const key = `${req.host}|${req.path}`;
    const o = this.cache.get(key);
    if (o) {
      const why = this.denyReason(g.state, o.siteId, o.host, o.tenantTag);
      if (why) { this.cache.delete(key); return cb(this.deny(404, why, { siteId: o.siteId })); }
      if (this.nodeNow() - o.storedAt <= this.cfg.contentTtlMs && this.valid(o, g.state)) return cb(this.ok(o, g, req));
    }
    this.clock.after(this.cfg.originLatencyMs, () => this.rerender(req, key, o, cb));
  }

  private rerender(req: Req, key: string, prev: Obj | undefined, cb: Respond): void {
    const g = this.gate(); // state may have changed while the origin read was in flight
    if (!g.ok) return cb(g.resp);
    const res = this.origin.fetch(req.host);
    if (res.kind === 'DOWN') {
      // 24 h stale window (design 2.5): only under a fresh heartbeat and only while the cached object still passes every check.
      if (prev && this.nodeNow() - prev.storedAt <= STALE_WINDOW_MS && !this.denyReason(g.state, prev.siteId, prev.host, prev.tenantTag) && this.valid(prev, g.state)) {
        return cb(this.ok(prev, g, req, true));
      }
      return cb(this.deny(503, 'ORIGIN_DOWN_NO_VALID_COPY'));
    }
    if (res.kind === 'NOT_FOUND') { this.cache.delete(key); return cb(this.deny(404, 'NOT_FOUND')); }
    const rec = res.rec;
    const why = this.denyReason(g.state, rec.siteId, req.host, rec.tenantTag);
    if (why) { this.cache.delete(key); return cb(this.deny(404, why, { siteId: rec.siteId })); }
    if (!rec.entitled) { this.cache.delete(key); return cb(this.deny(404, 'NOT_ENTITLED', { siteId: rec.siteId })); }
    const s = g.state;
    let media: string[];
    if (req.path === '/') media = rec.media.filter((m) => this.activeConsent(s, m) !== null);
    else if (req.path.startsWith('/media/')) {
      const ref = req.path.slice('/media/'.length);
      if (!rec.media.includes(ref) || this.activeConsent(s, ref) === null) { this.cache.delete(key); return cb(this.deny(404, 'CONSENT', { siteId: rec.siteId })); }
      media = [ref];
    } else return cb(this.deny(404, 'NOT_FOUND'));
    const consentVersions: Record<string, number> = {};
    for (const m of media) consentVersions[m] = this.activeConsent(s, m) as number;
    const obj: Obj = {
      siteId: rec.siteId, tenantTag: rec.tenantTag, host: req.host, path: req.path, version: rec.version, media, consentVersions,
      siteEpoch: s.siteEpoch[rec.siteId] ?? 0, domainEpoch: s.domainEpoch[req.host] ?? 0, globalEpoch: s.globalEpoch, storedAt: this.nodeNow(), etag: '',
    };
    obj.etag = `${obj.tenantTag}.${obj.version}.${obj.siteEpoch}.${obj.domainEpoch}.${media.join('+')}`;
    this.cache.set(key, obj);
    cb(this.ok(obj, g, req));
  }
}
