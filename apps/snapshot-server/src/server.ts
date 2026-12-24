import { createServer } from 'node:http';
import { handle, type Deps } from './handler.js';
import { createHostVerifier, INGRESS_SECRETS_ENV, parseIngressSecrets } from './ingress.js';
import { createFixtureStore, FIXTURE_DIR_ENV, fixtureModeAllowed } from './fixture-store.js';
import type { RevocationSource, SnapshotStore } from './ports.js';

/**
 * Entry of the snapshot data plane. It reads only immutable published snapshots and never calls the control plane, the provider API or any Marketplace service.
 * Health: `/healthz` and `/readyz` answer only requests WITHOUT the ingress host header (same convention as the standalone renderer), so a visitor path never reaches them.
 * Host verifier: ingress contract v1 (`ingress.ts`) with secrets from `PROVIDER_SITE_INGRESS_SECRETS`; none configured means every request is refused. Skeleton state: no real store or revocation source is wired yet, so every site request still fails closed (503 or 404). `/readyz` says so.
 * Local and private-TEST rehearsal only: `SNAPSHOT_FIXTURE_DIR` points at a read-only directory store (`fixture-store.ts`). It is off unless set and refused when `KX_ENV` is `prod` or `pilot`.
 */
const EDGE_HOST = 'x-kiorly-edge-host';
const unavailableStore: SnapshotStore = { getHostEntry: async () => 'UNAVAILABLE', getSnapshot: async () => 'UNAVAILABLE' };
const unavailableRevocations: RevocationSource = { activeFor: async () => 'UNAVAILABLE' };
const ingressSecrets = parseIngressSecrets(process.env[INGRESS_SECRETS_ENV]);

const fixtureDir = process.env[FIXTURE_DIR_ENV];
if (fixtureDir !== undefined && fixtureDir !== '' && !fixtureModeAllowed(process.env['KX_ENV'])) throw new Error(`${FIXTURE_DIR_ENV} is refused when KX_ENV is prod or pilot`);
const fixture = fixtureDir ? createFixtureStore(fixtureDir) : null;

const deps: Deps = { store: fixture ?? unavailableStore, revocations: fixture ?? unavailableRevocations, verifyHost: createHostVerifier(ingressSecrets, () => Date.now()), now: () => Date.now() };
const configured = fixture !== null;

const port = Number(process.env['PORT'] ?? 4320);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is not a valid port');

const text = (res: import('node:http').ServerResponse, status: number, body: string): void => {
  res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' }).end(body);
};

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  if (req.headers[EDGE_HOST] === undefined && (req.method === 'GET' || req.method === 'HEAD')) {
    if (path === '/healthz') return text(res, 200, 'ok');
    if (path === '/readyz') return configured ? text(res, 200, 'ready') : text(res, 503, 'not ready: no snapshot source configured');
  }
  handle({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers }, deps)
    .then((out) => { res.writeHead(out.status, out.headers).end(out.body); })
    .catch(() => { res.writeHead(503, { 'cache-control': 'no-store' }).end(); });
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.maxHeadersCount = 64;
server.listen(port, () => { console.log(JSON.stringify({ msg: 'snapshot server listening', port, configured, source: fixture ? 'fixture-dir' : 'none', ingressSecrets: ingressSecrets.length })); });
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
