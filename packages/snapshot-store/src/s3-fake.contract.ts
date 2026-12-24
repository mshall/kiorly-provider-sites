import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { signV4 } from './sigv4.js';

/** In-process fake of the S3 REST subset the adapter uses. It VERIFIES the SigV4 signature of every request with its own copy of the secret, so a signing bug fails the test. */
export interface FakeS3 { url: string; objects: Map<string, Buffer>; failNext: { status: number; times: number } | null; hang: boolean; close(): Promise<void>; requests: { method: string; path: string }[] }
const etag = (b: Buffer): string => `"${createHash('md5').update(b).digest('hex')}"`;
export const FAKE_CRED = { accessKeyId: 'AKFAKEEXAMPLE000000', secretAccessKey: 'fake-secret-for-tests-only' };

async function body(req: IncomingMessage): Promise<Buffer> { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c); }

export async function startFakeS3(bucket: string, region: string): Promise<FakeS3> {
  const state: FakeS3 = { url: '', objects: new Map(), failNext: null, hang: false, requests: [], close: async () => undefined };
  const server: Server = createServer(async (req, res) => {
    const b = await body(req);
    const u = new URL(req.url ?? '/', 'http://x');
    state.requests.push({ method: req.method ?? '', path: u.pathname });
    if (state.hang) return; // never answers: exercises the adapter timeout
    const auth = req.headers['authorization'] ?? '';
    const date = String(req.headers['x-amz-date'] ?? '');
    const extra: Record<string, string> = {};
    for (const h of ['if-none-match', 'if-match', 'content-type']) if (typeof req.headers[h] === 'string') extra[h] = req.headers[h] as string;
    const query = Object.fromEntries(u.searchParams.entries());
    const want = signV4({ method: req.method ?? '', host: String(req.headers['host']), path: u.pathname, query, headers: extra, payload: b, region }, FAKE_CRED, new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), +date.slice(9, 11), +date.slice(11, 13), +date.slice(13, 15))))['authorization'];
    if (auth !== want) { res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); return; }
    if (state.failNext && state.failNext.times > 0) { state.failNext.times--; res.writeHead(state.failNext.status).end(); return; }
    const prefix = `/${bucket}/`;
    if (u.pathname === `/${bucket}` && req.method === 'GET') {
      const p = u.searchParams.get('prefix') ?? ''; const max = Number(u.searchParams.get('max-keys') ?? 1000); const tok = u.searchParams.get('continuation-token');
      const all = [...state.objects.keys()].filter((k) => k.startsWith(p)).sort().filter((k) => tok === null || k > tok);
      const keys = all.slice(0, max);
      res.writeHead(200, { 'content-type': 'application/xml' }).end(`<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}${all.length > max ? `<NextContinuationToken>${keys[keys.length - 1]}</NextContinuationToken>` : ''}</ListBucketResult>`);
      return;
    }
    if (!u.pathname.startsWith(prefix)) { res.writeHead(404).end(); return; }
    const key = decodeURIComponent(u.pathname.slice(prefix.length));
    const cur = state.objects.get(key);
    if (req.method === 'GET') { if (cur) res.writeHead(200, { etag: etag(cur) }).end(cur); else res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>'); return; }
    if (req.method === 'DELETE') { state.objects.delete(key); res.writeHead(204).end(); return; }
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && cur) { res.writeHead(412).end(); return; }
      const im = req.headers['if-match'];
      if (typeof im === 'string' && (!cur || etag(cur) !== im)) { res.writeHead(412).end(); return; }
      state.objects.set(key, b); res.writeHead(200, { etag: etag(b) }).end(); return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return state;
}
