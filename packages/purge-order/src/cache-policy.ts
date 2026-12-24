/**
 * Cache-control policy proposal that does not depend on purge (AH-PS-REV R5, harness finding H1).
 *
 * Revocable surfaces (anything whose visibility can be revoked: public site HTML, JSON, media of a site with publication consent)
 * must be revalidated by the CDN on every request: `no-cache` with a strong ETag, so the edge asks the renderer, the renderer checks
 * the revocation state, and a revoked page is never served from the edge whatever the purger does. Denied answers are `no-store`.
 * Only hashed, non-revocable build assets may be cached long. A purge then becomes an optimisation and an audit signal, not the control.
 */

export type Surface = 'SITE_HTML' | 'SITE_JSON' | 'SITE_MEDIA' | 'DENIED' | 'STATIC_ASSET';

export interface CachePolicy {
  /** Exact `Cache-Control` header value. */
  cacheControl: string;
  /** Whether the CDN may answer without asking the renderer. */
  edgeMayServeWithoutRevalidation: boolean;
  /** Whether a purge is needed for correctness (never true for revocable surfaces). */
  purgeRequiredForCorrectness: boolean;
  /** `Vary` and validators the renderer must send with it. */
  requires: readonly string[];
}

const REVALIDATE: CachePolicy = {
  cacheControl: 'public, no-cache, max-age=0, must-revalidate',
  edgeMayServeWithoutRevalidation: false, purgeRequiredForCorrectness: false, requires: ['ETag'],
};

/** `public, no-cache`: a shared cache may store the object but must revalidate (conditional request with the ETag) before every use. */
export function cachePolicyFor(surface: Surface): CachePolicy {
  switch (surface) {
    case 'SITE_HTML':
    case 'SITE_JSON':
    case 'SITE_MEDIA':
      return REVALIDATE;
    case 'DENIED':
      return { cacheControl: 'no-store', edgeMayServeWithoutRevalidation: false, purgeRequiredForCorrectness: false, requires: [] };
    case 'STATIC_ASSET':
      return { cacheControl: 'public, max-age=31536000, immutable', edgeMayServeWithoutRevalidation: true, purgeRequiredForCorrectness: false, requires: ['content-hashed URL'] };
  }
}

export interface PolicyViolation { surface: Surface; reason: string }

/** Lint for a response header set: a revocable surface must not be cacheable without revalidation. */
export function checkCacheControl(surface: Surface, cacheControl: string | undefined): PolicyViolation | null {
  const v = (cacheControl ?? '').toLowerCase();
  if (surface === 'STATIC_ASSET') return /\b(no-store|no-cache)\b/.test(v) ? null : /immutable/.test(v) ? null : { surface, reason: 'static asset should be immutable' };
  if (surface === 'DENIED') return /\bno-store\b/.test(v) ? null : { surface, reason: 'denied answers must be no-store' };
  if (/\bs-maxage\s*=\s*[1-9]/.test(v)) return { surface, reason: 'revocable surface with a nonzero s-maxage depends on purge' };
  if (/\bstale-while-revalidate\s*=\s*[1-9]/.test(v) || /\bstale-if-error\s*=\s*[1-9]/.test(v)) return { surface, reason: 'revocable surface may be served stale' };
  if (/\bpublic\b/.test(v) && /\bmax-age\s*=\s*[1-9]/.test(v)) return { surface, reason: 'revocable surface cached publicly with a nonzero max-age' };
  if (!/\b(no-cache|no-store)\b/.test(v)) return { surface, reason: 'revocable surface must be no-cache or no-store' };
  return null;
}
