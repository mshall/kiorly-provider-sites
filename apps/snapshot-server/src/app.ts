import { CAPABILITIES_PATH, capabilitiesResponse } from './capabilities.js';
import { handle, type Req, type Res } from './handler.js';
import type { Runtime } from './runtime.js';

/**
 * Request routing around the handler: probes, metrics, and the one rule that keeps them apart from site traffic.
 * `/healthz`, `/readyz`, `/metrics` and `/__capabilities` answer ONLY a request that carries no `x-kiorly-edge-*` header at all. Everything the platform edge forwards carries signed
 * ingress headers, so a visitor path of the same name reaches the handler (and gets the uniform 404); nothing here reads `Host`, `X-Forwarded-*` or `Forwarded`.
 * Metrics hold counts and closed reason codes only: no host, site or visitor value is ever a label.
 */
const EDGE_PREFIX = 'x-kiorly-edge-';
const plain = (status: number, body: string): Res => ({ status, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' }, body });
const outcome = (status: number): string => (status === 200 || status === 304 ? 'served' : status === 404 ? 'denied' : status === 421 ? 'untrusted_ingress' : status === 503 ? 'unavailable' : 'other');

export async function route(req: Req, rt: Runtime): Promise<Res> {
  const path = req.url.split('?')[0];
  const fromEdge = Object.keys(req.headers).some((h) => h.toLowerCase().startsWith(EDGE_PREFIX));
  if (!fromEdge && (req.method === 'GET' || req.method === 'HEAD')) {
    if (path === '/healthz') return plain(200, 'ok');
    if (path === CAPABILITIES_PATH) return capabilitiesResponse(req);
    if (path === '/readyz') { const r = await rt.ready(); return r.ready ? plain(200, 'ready') : plain(503, `not ready: ${r.reason}`); }
    if (path === '/metrics') return { ...plain(200, rt.metrics.render()), headers: { ...plain(200, '').headers, 'content-type': 'text/plain; version=0.0.4; charset=utf-8' } };
  }
  const out = await handle(req, rt.deps);
  rt.metrics.inc('snapshot_server_requests_total', { outcome: outcome(out.status) });
  return out;
}
