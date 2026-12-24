import { describe, expect, it } from 'vitest';
import { createSiteClient, type FetchLike } from './client.js';
import { SiteApiError, errorKey } from './errors.js';

type Req = { url: string; method: string; headers: Record<string, string>; body?: string };
function fake(status: number, body: unknown, seen: Req[] = []): FetchLike {
  return async (url, init) => { seen.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) }); return { ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) }; };
}
const mk = (f: FetchLike, token: string | null = 'tok') => createSiteClient({ baseUrl: 'https://prov.example/api/v1/', getToken: () => token, fetch: f, newKey: () => 'key-1' });

describe('site client', () => {
  it('calls Provider Services paths with a bearer token and never sends without a session', async () => {
    const seen: Req[] = [];
    await mk(fake(200, { sites: [] }, seen)).sites('org 1');
    expect(seen[0]).toMatchObject({ url: 'https://prov.example/api/v1/provider/my-website/sites?organizationId=org%201', method: 'GET' });
    expect(seen[0]!.headers.Authorization).toBe('Bearer tok');
    const none: Req[] = [];
    await expect(mk(fake(200, {}, none), null).overview('s1')).rejects.toMatchObject({ status: 401, code: 'NO_SESSION' });
    expect(none).toEqual([]);
  });

  it('publish carries the revision and an idempotency key; a caller key wins', async () => {
    const seen: Req[] = [];
    const c = mk(fake(200, { revision: { number: 3 }, registryApplied: true }, seen));
    await c.publish('s1', 'r1');
    await c.publish('s1', 'r1', 'mine');
    expect(JSON.parse(seen[0]!.body!)).toEqual({ revisionId: 'r1', publishKey: 'key-1' });
    expect(JSON.parse(seen[1]!.body!).publishKey).toBe('mine');
    expect(seen[0]).toMatchObject({ url: 'https://prov.example/api/v1/provider/my-website/sites/s1/publish', method: 'POST' });
  });

  it('unpublish and domains use the registry paths', async () => {
    const seen: Req[] = [];
    const c = mk(fake(200, {}, seen));
    await c.unpublish('s1'); await c.domains('o1');
    expect(seen.map((r) => `${r.method} ${r.url.replace('https://prov.example/api/v1', '')}`)).toEqual(['POST /provider/my-website/sites/s1/unpublish', 'GET /provider/website/sites?organizationId=o1']);
  });

  it('turns failures into typed errors and keeps only a code-shaped value from the body', async () => {
    const e = await mk(fake(409, { code: 'PUBLISH_BLOCKED', message: '<script>alert(1)</script> secret detail' })).publish('s', 'r').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SiteApiError);
    expect(e).toMatchObject({ status: 409, code: 'PUBLISH_BLOCKED' });
    expect(JSON.stringify(e)).not.toContain('script');
    expect(String((e as Error).message)).not.toContain('secret');
    const odd = await mk(fake(400, { code: 'weird <b>code</b>' })).overview('s').catch((x: unknown) => x);
    expect((odd as SiteApiError).code).toBe('REQUEST_FAILED');
    const nested = await mk(fake(403, { error: { code: 'FORBIDDEN' } })).overview('s').catch((x: unknown) => x);
    expect(nested).toMatchObject({ status: 403, code: 'FORBIDDEN', isAuth: true });
  });

  it('network failure and 5xx are "unavailable", never a thrown raw error', async () => {
    const boom: FetchLike = async () => { throw new Error('connect ECONNREFUSED 10.0.0.1'); };
    const n = await mk(boom).overview('s').catch((x: unknown) => x) as SiteApiError;
    expect(n).toMatchObject({ status: 0, code: 'NETWORK', isUnavailable: true });
    expect(n.message).not.toContain('10.0.0.1');
    const s = await mk(fake(503, 'upstream down')).overview('s').catch((x: unknown) => x) as SiteApiError;
    expect(s).toMatchObject({ status: 503, code: 'UNAVAILABLE', isUnavailable: true });
  });

  it('a hanging service is aborted by the timeout', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_res, rej) => { init.signal?.addEventListener('abort', () => rej(new Error('aborted'))); });
    const c = createSiteClient({ baseUrl: 'https://p/api', getToken: () => 't', fetch: hang, timeoutMs: 20 });
    await expect(c.overview('s')).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('probe needs no session and reports false when the service is down', async () => {
    expect(await mk(fake(200, {}), null).probe()).toBe(true);
    expect(await mk(fake(503, {}), null).probe()).toBe(false);
    expect(await mk(async () => { throw new Error('x'); }, null).probe()).toBe(false);
  });

  it('maps error codes to stable keys', () => {
    expect(errorKey(new SiteApiError(409, 'PUBLISH_BLOCKED'))).toBe('PUBLISH_BLOCKED');
    expect(errorKey(new SiteApiError(500, 'WHATEVER'))).toBe('UNAVAILABLE');
    expect(errorKey(new SiteApiError(400, 'WHATEVER'))).toBe('default');
    expect(errorKey(new Error('x'))).toBe('default');
  });
});

describe('history, rollback and access', () => {
  const rev = (n: number, state: string, extra: Record<string, unknown> = {}) => ({ revisionId: `r${n}`, number: n, state, kind: 'EDIT', rollbackOfNumber: null, publishedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z', authorSub: 'secret-author', publisherSub: 'secret-publisher', note: 'private note', model: { x: 1 }, ...extra });
  it('history reads the release list and keeps only the fields the console shows', async () => {
    const seen: Req[] = [];
    const h = await mk(fake(200, { live: { revisionId: 'r3', revisionNumber: 3, publishedAt: 'p', appliedPublicationVersion: 2 }, revisions: [rev(3, 'PUBLISHED'), rev(2, 'SUPERSEDED'), { nope: true }], events: [{ event: 'PUBLISHED', actor: 'sub-x', createdAt: 't1' }, { actor: 'no-event' }] }, seen)).history('s 1');
    expect(seen[0]).toMatchObject({ url: 'https://prov.example/api/v1/provider/my-website/sites/s%201/history', method: 'GET' });
    expect(h.revisions.map((r) => r.number)).toEqual([3, 2]);
    expect(h.live).toEqual({ revisionId: 'r3', revisionNumber: 3, publishedAt: 'p' });
    expect(h.events).toEqual([{ event: 'PUBLISHED', createdAt: 't1' }]);
    const text = JSON.stringify(h);
    for (const leak of ['secret-author', 'secret-publisher', 'private note', 'sub-x', 'model']) expect(text).not.toContain(leak);
  });
  it('history of a site with nothing live and an odd body does not throw', async () => {
    expect(await mk(fake(200, null)).history('s1')).toEqual({ live: null, revisions: [], events: [] });
  });
  it('rollback sends the target number and an idempotency key; a caller key wins', async () => {
    const seen: Req[] = [];
    const c = mk(fake(200, {}, seen));
    await c.rollback('s1', 2); await c.rollback('s1', 2, 'again');
    expect(JSON.parse(seen[0]!.body!)).toEqual({ toNumber: 2, publishKey: 'key-1' });
    expect(JSON.parse(seen[1]!.body!).publishKey).toBe('again');
    expect(seen[0]).toMatchObject({ url: 'https://prov.example/api/v1/provider/my-website/sites/s1/rollback', method: 'POST' });
  });
  it('rollback failures keep their code (open draft, not restorable)', async () => {
    await expect(mk(fake(409, { code: 'OPEN_DRAFT_EXISTS' })).rollback('s1', 2)).rejects.toMatchObject({ status: 409, code: 'OPEN_DRAFT_EXISTS' });
    expect(errorKey(new SiteApiError(409, 'NOT_ROLLBACKABLE'))).toBe('NOT_ROLLBACKABLE');
  });
  it('access is reduced to roles and policy; a non-owner gets no grants', async () => {
    const seen: Req[] = [];
    const a = await mk(fake(200, { grants: [{ siteId: 's1', sub: 'u1', roles: ['AUTHOR', 7], branchIds: ['b1'], grantedBy: 'owner-sub', updatedAt: 'x' }, { roles: [] }], policy: { separationOfDuties: true }, presets: { A: [] }, note: 'n' }, seen)).access('s1');
    expect(a).toEqual({ grants: [{ sub: 'u1', roles: ['AUTHOR'], branchIds: ['b1'] }], policy: { separationOfDuties: true } });
    expect(seen[0]!.url).toBe('https://prov.example/api/v1/provider/my-website/sites/s1/access');
    expect(await mk(fake(200, { grants: [], policy: {} })).access('s1')).toEqual({ grants: [], policy: { separationOfDuties: false } });
  });
});
