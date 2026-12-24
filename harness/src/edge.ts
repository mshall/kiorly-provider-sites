import type { FakeClock } from './clock.js';
import type { Renderer } from './renderer.js';
import type { Req, Resp, Respond, ServingNode } from './types.js';

export type CdnMode = 'REVALIDATE_ALWAYS' | 'TTL_BASELINE';
interface Entry { resp: Resp; etag: string | undefined; storedAt: number; sMaxageMs: number; swrMs: number; siteId: string | undefined }

/**
 * One CDN edge node. REVALIDATE_ALWAYS is the design's mode (no-cache plus ETag, stale-if-error 0): the answer never depends on purge.
 * TTL_BASELINE reproduces the current default (s-maxage 300 s plus 60 s SWR) and exists as the negative control: the harness must fail it.
 */
export class Edge implements ServingNode {
  readonly kind = 'edge' as const;
  /** False = edge cannot reach its renderer. With stale-if-error 0 the edge then answers 503 in REVALIDATE_ALWAYS mode. */
  upstreamReachable = true;
  private readonly cache = new Map<string, Entry>();

  constructor(readonly id: string, private readonly clock: FakeClock, private readonly upstream: Renderer, private readonly mode: CdnMode, private readonly upstreamLatencyMs = 20) {}

  evictSite(siteId: string): void { for (const [k, e] of this.cache) if (e.siteId === siteId) this.cache.delete(k); }

  private fetchUpstream(req: Req, cb: Respond): void {
    if (!this.upstreamReachable) { cb({ status: 503, meta: { node: this.id, reason: 'UPSTREAM_UNREACHABLE' } }); return; }
    this.clock.after(this.upstreamLatencyMs, () => this.upstream.handle(req, (r) => this.clock.after(this.upstreamLatencyMs, () => cb(r))));
  }

  handle(req: Req, cb: Respond): void {
    const key = `${req.host}|${req.path}`;
    const e = this.cache.get(key);
    const now = this.clock.now();
    const out = (r: Resp, hit: boolean): void => cb({ ...r, meta: { ...r.meta, node: this.id, edgeHit: hit } });

    if (this.mode === 'TTL_BASELINE' && e) {
      const age = now - e.storedAt;
      if (age <= e.sMaxageMs) return out(e.resp, true);
      if (age <= e.sMaxageMs + e.swrMs) { // stale-while-revalidate: serve stale, refresh in the background
        this.fetchUpstream({ host: req.host, path: req.path }, (r) => this.store(key, r));
        return out(e.resp, true);
      }
    }
    const conditional = this.mode === 'REVALIDATE_ALWAYS' && e ? e.etag : undefined;
    this.fetchUpstream(conditional === undefined ? { host: req.host, path: req.path } : { host: req.host, path: req.path, etag: conditional }, (r) => {
      if (r.status === 304 && e) return out({ ...e.resp, meta: { ...r.meta, siteId: e.siteId ?? '' } }, true);
      this.store(key, r);
      out(r, false);
    });
  }

  private store(key: string, r: Resp): void {
    if (r.status !== 200 || !r.cache || r.cache === 'NO_CACHE') {
      if (r.status !== 200) this.cache.delete(key);
      if (r.status === 200) this.cache.set(key, { resp: r, etag: r.etag, storedAt: this.clock.now(), sMaxageMs: 0, swrMs: 0, siteId: r.meta.siteId });
      return;
    }
    this.cache.set(key, { resp: r, etag: r.etag, storedAt: this.clock.now(), sMaxageMs: r.cache.sMaxageS * 1000, swrMs: r.cache.swrS * 1000, siteId: r.meta.siteId });
  }
}
