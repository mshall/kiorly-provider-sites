import type { KeyObject } from 'node:crypto';
import {
  docHash, evaluateDoc, isAuthoritative, type Accept, type RendererView, type ShardState, type SignedRevocationDoc,
} from '../../packages/revocation/contract/revocation-doc.v1.js';
import { STALE_WINDOW_MS } from '@kiorly/provider-sites-revocation';
import type { FakeClock } from './clock.js';
import type { Origin } from './origin.js';
import type { Source } from './source.js';
import type { Req, Resp, Respond, ServingNode } from './types.js';

export interface RendererConfig {
  /** Rendered-object cache lifetime (design 2.4: a nonzero s-maxage is allowed only for CONTENT and must be <= 30 s). */
  contentTtlMs: number;
  /** Max time the renderer keeps using its previous state after a doc with a new `stateRoot` while the full fetch is outstanding. */
  unsyncGraceMs: number;
  originLatencyMs: number;
  /** Cache policy handed to the CDN: revalidate every time, or the current default of 300 s plus 60 s SWR (finding F2). */
  cdnPolicy: 'NO_CACHE' | 'TTL_BASELINE';
}
export const DEFAULT_RENDERER: RendererConfig = { contentTtlMs: 30_000, unsyncGraceMs: 2_000, originLatencyMs: 40, cdnPolicy: 'NO_CACHE' };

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
  private readonly cache = new Map<string, Obj>();

  constructor(
    readonly id: string, private readonly clock: FakeClock, private readonly origin: Origin, private readonly source: Source,
    keyring: ReadonlyMap<string, KeyObject>, private readonly cfg: RendererConfig = DEFAULT_RENDERER,
  ) {
    this.view = { shard: source.cfg.shard, keyring, last: null };
    source.attach(this);
  }

  private nodeNow(): number { return this.clock.now() + this.clockOffsetMs; }

  /** Receives a doc from push or poll. Rejections keep the previous state (fail closed is decided at request time). */
  onDoc(raw: unknown): Accept {
    const acc = evaluateDoc(raw, this.view, this.nodeNow());
    if (!acc.accepted) { this.rejects.push(acc.reason); return acc; }
    if (acc.kind === 'IDEMPOTENT') return acc;
    const env = raw as SignedRevocationDoc;
    this.view = { ...this.view, last: { seq: env.doc.seq, hash: docHash(env.doc), doc: env.doc } };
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
    if (!isAuthoritative(last.doc, this.nodeNow())) return { ok: false, resp: this.deny(503, 'HEARTBEAT_STALE') };
    if (!this.state) return { ok: false, resp: this.deny(503, 'NO_STATE') };
    if (this.stateRoot !== last.doc.stateRoot && this.unsyncedSince !== null && this.nodeNow() - this.unsyncedSince > this.cfg.unsyncGraceMs) {
      return { ok: false, resp: this.deny(503, 'STATE_UNSYNCED') };
    }
    return { ok: true, state: this.state, authUntilMs: last.doc.validUntil };
  }

  private takenDown(s: ShardState, siteId: string, host: string, tenantTag: string): boolean {
    return `site:${siteId}` in s.takedown || `host:${host}` in s.takedown || `tenant:${tenantTag}` in s.takedown;
  }

  private activeConsent(s: ShardState, ref: string): number | null {
    const c = s.consent[ref];
    return c && c.state === 'ACTIVE' ? c.version : null; // unknown consent is not consent (fail closed)
  }

  private valid(o: Obj, s: ShardState): boolean {
    if (o.globalEpoch !== s.globalEpoch) return false;
    if ((s.domainEpoch[o.host] ?? 0) !== o.domainEpoch) return false;
    if (o.siteEpoch < (s.siteEpoch[o.siteId] ?? 0)) return false;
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
      if (this.takenDown(g.state, o.siteId, o.host, o.tenantTag)) { this.cache.delete(key); return cb(this.deny(404, 'TAKEDOWN', { siteId: o.siteId })); }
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
      if (prev && this.nodeNow() - prev.storedAt <= STALE_WINDOW_MS && !this.takenDown(g.state, prev.siteId, prev.host, prev.tenantTag) && this.valid(prev, g.state)) {
        return cb(this.ok(prev, g, req, true));
      }
      return cb(this.deny(503, 'ORIGIN_DOWN_NO_VALID_COPY'));
    }
    if (res.kind === 'NOT_FOUND') { this.cache.delete(key); return cb(this.deny(404, 'NOT_FOUND')); }
    const rec = res.rec;
    if (this.takenDown(g.state, rec.siteId, req.host, rec.tenantTag)) { this.cache.delete(key); return cb(this.deny(404, 'TAKEDOWN', { siteId: rec.siteId })); }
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
