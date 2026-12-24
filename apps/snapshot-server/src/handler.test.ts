import { describe, expect, it } from 'vitest';
import { cachePolicyFor, checkCacheControl } from '@kiorly/provider-sites-purge-order';
import { sealSnapshot, type PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import type { RevocationEvent } from '@kiorly/provider-sites-revocation';
import { handle, type Deps } from './handler.js';
import type { HostEntry, RevocationSource, SnapshotRecord, SnapshotStore, Unavailable } from './ports.js';

const HOST = 'sample-clinic.example.com';
const REF = 'pub_k3j9x2m1q8';
const NOW = Date.parse('2026-12-24T12:00:00Z');
const DAY = 24 * 3_600_000;

const snapshot = (): PublishedSnapshot => ({
  schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: REF, publicationVersion: 3, locale: 'en', canonicalHost: HOST,
  publishedAt: '2026-12-24T10:00:00Z', validUntil: '2026-12-24T20:00:00Z', entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] },
  title: 'Sample Clinic',
  pages: [
    { path: '/', title: 'Home', blocks: [{ type: 'heading', level: 1, text: 'Welcome' }, { type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' }] },
    { path: '/about', title: 'About', blocks: [{ type: 'text', text: 'About us' }] },
  ],
});

interface World { entry: HostEntry | null | Unavailable; record: SnapshotRecord | null | Unavailable; revs: readonly RevocationEvent[] | Unavailable; now: number; host: string | null }
function setup(over: Partial<World> = {}) {
  const sealed = sealSnapshot(snapshot());
  const w: World = {
    entry: { host: HOST, siteRef: REF, publicationVersion: 3, locale: 'en', bindingEpoch: 1, state: 'ACTIVE', snapshotHash: sealed.hash },
    record: { object: snapshot(), bindingEpoch: 1 }, revs: [], now: NOW, host: HOST, ...over,
  };
  const calls = { store: 0, revs: 0 };
  const store: SnapshotStore = { getHostEntry: async () => { calls.store++; return w.entry; }, getSnapshot: async () => w.record };
  const revocations: RevocationSource = { activeFor: async () => { calls.revs++; return w.revs; } };
  const deps: Deps = { store, revocations, verifyHost: () => w.host, now: () => w.now };
  return { deps, w, calls, sealed };
}
const get = (url = '/') => ({ method: 'GET', url, headers: {} });
const ev = (e: object): RevocationEvent => ({ schemaVersion: 1, eventRef: 'evt_a1b2c3d4e5', siteRef: REF, occurredAt: '2026-12-24T11:59:59Z', ...e }) as RevocationEvent;

describe('serves from the snapshot', () => {
  it('renders a page with short cache and security headers', async () => {
    const { deps } = setup();
    const r = await handle(get('/'), deps);
    expect(r.status).toBe(200);
    expect(r.body).toContain('<h1>Welcome</h1>');
    expect(r.body).toContain('<img');
    expect(r.headers['cache-control']).toBe(cachePolicyFor('SITE_HTML').cacheControl);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
  });
  it('normalizes a trailing slash, ignores the query, answers HEAD without a body', async () => {
    const { deps } = setup();
    expect((await handle(get('/about/?x=1'), deps)).status).toBe(200);
    const h = await handle({ method: 'HEAD', url: '/', headers: {} }, deps);
    expect(h.status).toBe(200); expect(h.body).toBe('');
  });
  it('unknown page, bad path and wrong method', async () => {
    const { deps } = setup();
    expect((await handle(get('/nope'), deps)).status).toBe(404);
    expect((await handle(get('/../etc'), deps)).status).toBe(404);
    expect((await handle(get('/%2e%2e/x'), deps)).status).toBe(404);
    expect((await handle({ method: 'POST', url: '/', headers: {} }, deps)).status).toBe(405);
  });
});

describe('host-header tenant resolution', () => {
  it('no verified host (untrusted ingress): empty 421, never cached, no store access', async () => {
    const { deps, calls } = setup({ host: null });
    const r = await handle(get(), deps);
    expect(r.status).toBe(421);
    expect(r.body).toBe('');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(calls.store).toBe(0);
  });
  it('unknown host and mismatching entry are 404', async () => {
    expect((await handle(get(), setup({ entry: null }).deps)).status).toBe(404);
    const s = setup(); (s.w.entry as HostEntry).host = 'other.example.com';
    expect((await handle(get(), s.deps)).status).toBe(404);
  });
  it('a snapshot of another host is never served for this host', async () => {
    const other = { ...snapshot(), canonicalHost: 'other.example.com' };
    const s = setup({ record: { object: other, bindingEpoch: 1 } });
    s.w.entry = { ...(s.w.entry as HostEntry), snapshotHash: sealSnapshot(other).hash };
    expect((await handle(get(), s.deps)).status).toBe(404);
  });
});

describe('fail closed', () => {
  it('store unavailable: 503, never cached', async () => {
    const r = await handle(get(), setup({ entry: 'UNAVAILABLE' }).deps);
    expect(r.status).toBe(503); expect(r.headers['cache-control']).toBe('no-store'); expect(r.body).toBe('');
    expect((await handle(get(), setup({ record: 'UNAVAILABLE' }).deps)).status).toBe(503);
  });
  it('a throwing store is 503, not a crash', async () => {
    const { deps } = setup();
    deps.store = { getHostEntry: async () => { throw new Error('boom'); }, getSnapshot: async () => null };
    expect((await handle(get(), deps)).status).toBe(503);
  });
  it('revocation source unavailable or throwing: 503 (policy pinned, P4 may refine)', async () => {
    expect((await handle(get(), setup({ revs: 'UNAVAILABLE' }).deps)).status).toBe(503);
    const { deps } = setup(); deps.revocations = { activeFor: async () => { throw new Error('x'); } };
    expect((await handle(get(), deps)).status).toBe(503);
  });
  it('snapshot missing, invalid, private or tampered: 404', async () => {
    expect((await handle(get(), setup({ record: null }).deps)).status).toBe(404);
    expect((await handle(get(), setup({ record: { object: { ...snapshot(), patientId: 'x' }, bindingEpoch: 1 } }).deps)).status).toBe(404);
    expect((await handle(get(), setup({ record: { object: { ...snapshot(), title: 'Tampered' }, bindingEpoch: 1 } }).deps)).status).toBe(404);
  });
  it.each(['SUSPENDED', 'UNPUBLISHED', 'LAPSED'] as const)('tombstone %s is never served', async (state) => {
    const s = setup(); (s.w.entry as HostEntry).state = state;
    expect((await handle(get(), s.deps)).status).toBe(404);
  });
  it('the unconfigured server (reject-all verifier) serves nothing', async () => {
    const { deps } = setup(); deps.verifyHost = () => null;
    expect((await handle(get(), deps)).status).toBe(421);
  });
});

describe('revocation wiring (decideServe) with a fake source', () => {
  const revoking = [
    ev({ type: 'site.suspended', reason: 'ABUSE' }), ev({ type: 'site.unpublished' }), ev({ type: 'site.deleted' }),
    ev({ type: 'site.emergency_takedown', reason: 'LEGAL' }), ev({ type: 'entitlement.changed', state: 'LAPSED' }),
    ev({ type: 'domain.reassigned', host: HOST, bindingEpoch: 2 }),
  ];
  it.each(revoking)('$type denies, fresh or inside the 24 h stale window', async (e) => {
    expect((await handle(get(), setup({ revs: [e] }).deps)).status).toBe(404);
    expect((await handle(get(), setup({ revs: [e], now: Date.parse('2026-12-24T20:00:00Z') + DAY }).deps)).status).toBe(404);
  });
  it('stale content is served inside the window, marked, and denied after it', async () => {
    const edge = Date.parse('2026-12-24T20:00:00Z');
    const r = await handle(get(), setup({ now: edge + DAY }).deps);
    expect(r.status).toBe(200); expect(r.headers['x-kiorly-stale']).toBe('1');
    expect((await handle(get(), setup({ now: edge + DAY + 1 }).deps)).status).toBe(404);
  });
  it('media consent withdrawn: page served without the image', async () => {
    const r = await handle(get(), setup({ revs: [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' })] }).deps);
    expect(r.status).toBe(200); expect(r.body).not.toContain('<img'); expect(r.body).toContain('Welcome');
  });
  it('domain reassigned to another site: no previous tenant content', async () => {
    const s = setup(); s.w.entry = { ...(s.w.entry as HostEntry), siteRef: 'pub_other00001' };
    expect((await handle(get(), s.deps)).status).toBe(404);
  });
  it('host re-bound later (epoch moved) denies the old snapshot', async () => {
    const s = setup(); (s.w.entry as HostEntry).bindingEpoch = 2;
    expect((await handle(get(), s.deps)).status).toBe(404);
  });
  it('revocations of other sites do not affect this site', async () => {
    expect((await handle(get(), setup({ revs: [ev({ type: 'site.deleted', siteRef: 'pub_other00001' })] }).deps)).status).toBe(200);
  });
});

/** W179 (AH-PS-REV, finding H1 follow-up): every revocable surface is revalidated on every request; purge is defence in depth, not the control. */
describe('cache policy of revocable surfaces (single source: purge-order)', () => {
  const POLICY = 'public, no-cache, max-age=0, must-revalidate';
  const edge = Date.parse('2026-12-24T20:00:00Z');
  const served = [
    ['home page', () => handle(get('/'), setup().deps)],
    ['second page', () => handle(get('/about'), setup().deps)],
    ['HEAD', () => handle({ method: 'HEAD', url: '/', headers: {} }, setup().deps)],
    ['stale-window copy', () => handle(get('/'), setup({ now: edge + DAY }).deps)],
    ['page with consent-withdrawn media removed', () => handle(get('/'), setup({ revs: [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' })] }).deps)],
  ] as const;
  it.each(served)('%s: exact revalidate-always policy, no shared or browser freshness window', async (_n, run) => {
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe(POLICY);
    expect(r.headers['cache-control']).toBe(cachePolicyFor('SITE_HTML').cacheControl);
    expect(checkCacheControl('SITE_HTML', r.headers['cache-control'])).toBeNull();
    expect(r.headers['cache-control']).not.toMatch(/max-age=[1-9]|s-maxage|stale-while-revalidate|stale-if-error|immutable/);
    expect(r.headers['etag']).toMatch(/^"[0-9a-f]{64}"$/);
  });
  it('the ETag follows the body: consent withdrawal changes the validator, an identical page keeps it', async () => {
    const a = await handle(get('/'), setup().deps);
    const b = await handle(get('/'), setup().deps);
    const c = await handle(get('/'), setup({ revs: [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' })] }).deps);
    expect(b.headers['etag']).toBe(a.headers['etag']);
    expect(c.headers['etag']).not.toBe(a.headers['etag']);
  });
  it('a matching If-None-Match answers 304 with the same policy and no body, after the full serve decision', async () => {
    const { deps } = setup();
    const first = await handle(get('/'), deps);
    const r = await handle({ method: 'GET', url: '/', headers: { 'if-none-match': first.headers['etag'] } }, deps);
    expect(r.status).toBe(304); expect(r.body).toBe('');
    expect(r.headers['cache-control']).toBe(POLICY); expect(r.headers['etag']).toBe(first.headers['etag']);
    const other = await handle({ method: 'GET', url: '/', headers: { 'if-none-match': '"nope"' } }, deps);
    expect(other.status).toBe(200);
  });
  it('a revoked site never answers 304 to a held validator (revocation beats the cache)', async () => {
    const etag = (await handle(get('/'), setup().deps)).headers['etag'];
    for (const e of [ev({ type: 'site.suspended', reason: 'ABUSE' }), ev({ type: 'site.unpublished' }), ev({ type: 'entitlement.changed', state: 'LAPSED' })]) {
      const r = await handle({ method: 'GET', url: '/', headers: { 'if-none-match': etag } }, setup({ revs: [e] }).deps);
      expect(r.status).toBe(404); expect(r.headers['cache-control']).toBe('no-store'); expect(r.headers['etag']).toBeUndefined();
    }
  });
  it('a media-consent change is not hidden behind a 304 for the old validator', async () => {
    const etag = (await handle(get('/'), setup().deps)).headers['etag'];
    const r = await handle({ method: 'GET', url: '/', headers: { 'if-none-match': etag } }, setup({ revs: [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' })] }).deps);
    expect(r.status).toBe(200); expect(r.body).not.toContain('<img');
  });
  it('the snapshot server serves no hashed static asset, so no response of it may carry a long or immutable lifetime', async () => {
    const all = [...(await Promise.all(served.map(([, run]) => run()))), await handle(get('/nope'), setup().deps), await handle(get(), setup({ host: null }).deps)];
    for (const r of all) expect(r.headers['cache-control'] ?? '').not.toMatch(/max-age=[1-9]|immutable/);
  });
});
