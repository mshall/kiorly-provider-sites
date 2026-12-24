import { describe, expect, it } from 'vitest';
import { cachePolicyFor, checkCacheControl, type Surface } from './cache-policy.js';

describe('cache policy that does not depend on purge', () => {
  it('no revocable surface needs a purge for correctness and none may be served without revalidation', () => {
    for (const s of ['SITE_HTML', 'SITE_JSON', 'SITE_MEDIA'] as Surface[]) {
      const p = cachePolicyFor(s);
      expect(p.purgeRequiredForCorrectness).toBe(false);
      expect(p.edgeMayServeWithoutRevalidation).toBe(false);
      expect(p.requires).toContain('ETag');
      expect(checkCacheControl(s, p.cacheControl)).toBeNull();
    }
    expect(cachePolicyFor('DENIED').cacheControl).toBe('no-store');
  });

  it('flags the current default (s-maxage 300 plus 60 s SWR) and the snapshot-server public max-age on revocable surfaces', () => {
    expect(checkCacheControl('SITE_HTML', 'public, s-maxage=300, stale-while-revalidate=60')?.reason).toMatch(/s-maxage/);
    expect(checkCacheControl('SITE_HTML', 'public, max-age=10')?.reason).toMatch(/max-age/);
    expect(checkCacheControl('SITE_HTML', 'no-cache, stale-if-error=600')?.reason).toMatch(/stale/);
    expect(checkCacheControl('SITE_MEDIA', undefined)?.reason).toMatch(/no-cache or no-store/);
    expect(checkCacheControl('DENIED', 'public, max-age=60')?.reason).toMatch(/no-store/);
  });

  it('only hashed static assets may be cached long', () => {
    expect(checkCacheControl('STATIC_ASSET', cachePolicyFor('STATIC_ASSET').cacheControl)).toBeNull();
    expect(cachePolicyFor('STATIC_ASSET').edgeMayServeWithoutRevalidation).toBe(true);
  });
});
