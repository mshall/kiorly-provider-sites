import { assertSafeKey, assertSafePrefix, PreconditionFailedError, StoreUnavailableError, type ObjectStoreAdapter, type PutOptions, type StoredObject } from './adapter.js';
import { encodePath, signV4, type SigV4Credentials } from './sigv4.js';

/**
 * S3-compatible adapter: works with AWS S3, Huawei Cloud OBS (S3-compatible API), MinIO and any service that speaks the S3 REST subset used here
 * (GET, PUT with `If-None-Match: *` and `If-Match`, DELETE, ListObjectsV2). It has no vendor SDK and no vendor-specific API.
 * Credentials come from a provider function so a secrets adapter (any cloud's secret service, a mounted file, an env var) plugs in without a change here.
 * Conditional writes: AWS S3 and MinIO support them. For another vendor the create-if-absent behaviour must be proven with `adapter.contract.ts` before use
 * (Huawei OBS: UNVERIFIED, see docs/STORAGE.md); an endpoint that ignores `If-None-Match` fails the contract test, which is the gate.
 */
export interface S3AdapterConfig {
  /** For example `https://s3.eu-central-1.amazonaws.com` or an OBS/MinIO endpoint. Region-aware: one adapter instance per region and bucket. */
  endpoint: string;
  region: string;
  bucket: string;
  credentials: () => Promise<SigV4Credentials>;
  /** Path-style (`endpoint/bucket/key`) is the default and works everywhere; false uses `bucket.host`. */
  pathStyle?: boolean;
  /** Request timeout in ms (default 5000). A timeout is "unavailable", never "missing". */
  timeoutMs?: number;
  /** Test seam. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** Compare-and-swap via `If-Match`: set true only for a backend proven to honour it (AWS S3 and MinIO do). Default false. */
  compareAndSwap?: boolean;
}

const decodeXml = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export class S3Adapter implements ObjectStoreAdapter {
  readonly capabilities: ObjectStoreAdapter['capabilities'];
  private readonly f: typeof fetch;
  constructor(private readonly c: S3AdapterConfig) {
    if (!/^https?:\/\/[^/]+$/.test(c.endpoint)) throw new Error('S3 endpoint must be scheme://host[:port] without a path');
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(c.bucket)) throw new Error('S3 bucket name is not valid');
    this.f = c.fetch ?? fetch;
    this.capabilities = { compareAndSwap: c.compareAndSwap === true, kind: 's3' };
  }

  private async call(method: string, key: string | null, init: { query?: Record<string, string>; body?: Uint8Array; headers?: Record<string, string> } = {}): Promise<Response> {
    const u = new URL(this.c.endpoint);
    const pathStyle = this.c.pathStyle !== false;
    const host = pathStyle ? u.host : `${this.c.bucket}.${u.host}`;
    const path = key === null ? (pathStyle ? `/${this.c.bucket}` : '/') : `${pathStyle ? `/${this.c.bucket}` : ''}/${encodePath(key)}`;
    const body = init.body ?? new Uint8Array();
    const cred = await this.c.credentials();
    const headers = signV4({ method, host, path, ...(init.query ? { query: init.query } : {}), ...(init.headers ? { headers: init.headers } : {}), payload: body, region: this.c.region }, cred, (this.c.now ?? (() => new Date()))());
    delete headers['host'];
    const qs = init.query ? `?${new URLSearchParams(init.query).toString().replace(/\+/g, '%20')}` : '';
    try {
      return await this.f(`${u.protocol}//${host}${path}${qs}`, { method, headers, body: method === 'PUT' ? body : null, signal: AbortSignal.timeout(this.c.timeoutMs ?? 5000), redirect: 'error' });
    } catch (e) {
      throw new StoreUnavailableError('object store request failed', e);
    }
  }

  async get(key: string): Promise<StoredObject | null> {
    assertSafeKey(key);
    const r = await this.call('GET', key);
    if (r.status === 404) { await r.arrayBuffer().catch(() => undefined); return null; }
    if (!r.ok) { await r.arrayBuffer().catch(() => undefined); throw new StoreUnavailableError(`object store answered ${r.status}`); }
    try { return { bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get('etag') ?? '' }; }
    catch (e) { throw new StoreUnavailableError('object store body failed', e); }
  }

  async put(key: string, bytes: Uint8Array, opts: PutOptions = {}): Promise<{ etag: string }> {
    assertSafeKey(key);
    const headers: Record<string, string> = { 'content-type': opts.contentType ?? 'application/json' };
    if (opts.ifNoneMatch) headers['if-none-match'] = '*';
    if (opts.ifMatch !== undefined) headers['if-match'] = opts.ifMatch;
    const r = await this.call('PUT', key, { body: bytes, headers });
    await r.arrayBuffer().catch(() => undefined);
    // 412 = precondition failed; 409 = a concurrent conditional write on the same key (S3 ConditionalRequestConflict): the caller re-reads and decides.
    if (r.status === 412 || r.status === 409) throw new PreconditionFailedError(key);
    if (!r.ok) throw new StoreUnavailableError(`object store answered ${r.status}`);
    return { etag: r.headers.get('etag') ?? '' };
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    const r = await this.call('DELETE', key);
    await r.arrayBuffer().catch(() => undefined);
    if (!r.ok && r.status !== 404) throw new StoreUnavailableError(`object store answered ${r.status}`);
  }

  async list(prefix: string, opts: { limit?: number; cursor?: string } = {}): Promise<{ keys: string[]; cursor?: string }> {
    assertSafePrefix(prefix);
    const query: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': String(opts.limit ?? 1000) };
    if (opts.cursor !== undefined) query['continuation-token'] = opts.cursor;
    const r = await this.call('GET', null, { query });
    const xml = await r.text().catch(() => '');
    if (!r.ok) throw new StoreUnavailableError(`object store answered ${r.status}`);
    const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => decodeXml(m[1] as string));
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1];
    return next ? { keys, cursor: decodeXml(next) } : { keys };
  }

  /** Reachable AND authorised: a read of a key that does not exist answers 404 when the credentials work and 403 when they do not. */
  async health(): Promise<void> {
    const r = await this.call('GET', '_health/probe');
    await r.arrayBuffer().catch(() => undefined);
    if (r.status !== 200 && r.status !== 404) throw new StoreUnavailableError(`object store health answered ${r.status}`);
  }
}
