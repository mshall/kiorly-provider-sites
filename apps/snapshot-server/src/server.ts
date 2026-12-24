import { createServer } from 'node:http';
import { route } from './app.js';
import { loadConfig } from './config.js';
import { buildRuntime } from './runtime.js';

/**
 * Entry of the snapshot data plane. It reads only immutable, signed, published snapshots and the signed revocation feed; it never calls the control plane, the provider API or any Marketplace
 * service, and it holds no private key. Without a store configuration nothing is served and `/readyz` says so. Modes (see `config.ts` and docs/STORAGE.md):
 *   signed  `SNAPSHOT_FS_DIR` or `SNAPSHOT_S3_*` + `SNAPSHOT_KEYRING`: verified store plus the revocation feed; `/readyz` is ready only while the store is reachable and the feed is fresh.
 *   fixture `SNAPSHOT_FIXTURE_DIR`: local and private-TEST rehearsal only (unsigned directory store); refused when `KX_ENV` is `prod` or `pilot`.
 *   none    no store: every site request fails closed.
 */
const config = loadConfig(process.env);
const rt = buildRuntime(config);

const server = createServer((req, res) => {
  route({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers }, rt)
    .then((out) => { res.writeHead(out.status, out.headers).end(out.body); })
    .catch(() => { res.writeHead(503, { 'cache-control': 'no-store' }).end(); });
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.maxHeadersCount = 64;
server.listen(config.port, () => {
  rt.start();
  console.log(JSON.stringify({ msg: 'snapshot server listening', port: config.port, configured: rt.configured, source: rt.source, ingressSecrets: config.ingressSecrets.length, shards: config.feed.shards, maxStalenessMs: config.feed.maxStalenessMs }));
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { rt.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
