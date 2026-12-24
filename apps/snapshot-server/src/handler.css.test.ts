import { describe, expect, it } from 'vitest';
import { cachePolicyFor, checkCacheControl, etagFor } from '@kiorly/provider-sites-purge-order';
import { SITE_CSS, SITE_CSS_PATH } from '@kiorly/provider-sites-renderer';
import { handle, type Deps } from './handler.js';

/** The stylesheet answers need no snapshot, host entry or revocation source: a store that throws proves they are never consulted. */
const boom = async () => { throw new Error('must not be read'); };
const deps = (host: string | null): Deps => ({ store: { getHostEntry: boom, getSnapshot: boom }, revocations: { activeFor: boom }, verifyHost: () => host, now: () => 0 });
const get = (url: string, headers: Record<string, string> = {}, method = 'GET') => ({ method, url, headers });

describe('shared site stylesheet', () => {
  it('serves the hashed stylesheet with the immutable static policy, an ETag and a CSP that allows only same-origin style', async () => {
    const r = await handle(get(SITE_CSS_PATH), deps('sample-clinic.example.com'));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(r.body).toBe(SITE_CSS);
    expect(r.headers['cache-control']).toBe(cachePolicyFor('STATIC_ASSET').cacheControl);
    expect(checkCacheControl('STATIC_ASSET', r.headers['cache-control'])).toBeNull();
    expect(r.headers['etag']).toBe(etagFor(SITE_CSS));
    expect(r.headers['content-security-policy']).toContain("style-src 'self'");
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['content-security-policy']).not.toMatch(/unsafe-inline|script-src/);
  });
  it('answers 304 to a matching validator and no body to HEAD', async () => {
    const d = deps('sample-clinic.example.com');
    expect((await handle(get(SITE_CSS_PATH, { 'if-none-match': etagFor(SITE_CSS) }), d)).status).toBe(304);
    const h = await handle(get(SITE_CSS_PATH, {}, 'HEAD'), d);
    expect(h.status).toBe(200); expect(h.body).toBe('');
  });
  it('is only answered to a trusted edge (untrusted ingress is an empty 421)', async () => {
    const r = await handle(get(SITE_CSS_PATH), deps(null));
    expect(r.status).toBe(421); expect(r.body).toBe('');
  });
  it('a stale or guessed stylesheet name is not served (falls into the normal, fail-closed path)', async () => {
    await expect(handle(get('/_kx/site.000000000000.css'), deps('sample-clinic.example.com'))).resolves.toMatchObject({ status: 503, body: '' });
  });
});
