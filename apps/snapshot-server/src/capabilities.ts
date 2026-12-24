import { etagFor, ifNoneMatchHits } from '@kiorly/provider-sites-purge-order';
import { RENDERER_CAPABILITIES } from '@kiorly/provider-sites-renderer';
import type { Req, Res } from './handler.js';

/**
 * `GET /__capabilities`: the capability document of THIS renderer build, so a publisher can probe which snapshot features the DEPLOYED renderer lists
 * (`HttpCapabilityProbe` in `@kiorly/provider-sites-publisher`). Same treatment as `/healthz`, `/readyz` and `/metrics` (see `app.ts`): answered ONLY to a request
 * that carries no `x-kiorly-edge-*` header, so a visitor can never reach it through the platform edge (an edge-signed request for this path is a visitor path: uniform 404).
 * The body is a build-time constant: no tenant, site, host, store or key value, nothing read at request time, nothing to leak.
 * Cache: storable but always revalidated (`no-cache` + strong ETag, `304` on a match), so a probe after a renderer rollout never reads a stale document.
 */
export const CAPABILITIES_PATH = '/__capabilities';
const BODY = JSON.stringify(RENDERER_CAPABILITIES);
const ETAG = etagFor(BODY);
const BASE = { 'cache-control': 'no-cache', etag: ETAG, 'x-content-type-options': 'nosniff' };

export function capabilitiesResponse(req: Pick<Req, 'method' | 'headers'>): Res {
  if (ifNoneMatchHits(req.headers['if-none-match'], ETAG)) return { status: 304, headers: { ...BASE }, body: '' };
  return { status: 200, headers: { ...BASE, 'content-type': 'application/json; charset=utf-8' }, body: req.method === 'HEAD' ? '' : BODY };
}
