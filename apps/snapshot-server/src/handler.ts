import { cachePolicyFor, etagFor, ifNoneMatchHits } from '@kiorly/provider-sites-purge-order';
import { renderPage, SITE_CSS, SITE_CSS_PATH } from '@kiorly/provider-sites-renderer';
import { decideServe, type ServeInput } from '@kiorly/provider-sites-revocation';
import { validateSnapshot, verifySealed, type PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import type { HostVerifier, RevocationSource, SnapshotStore } from './ports.js';

export interface Deps {
  store: SnapshotStore;
  revocations: RevocationSource;
  verifyHost: HostVerifier;
  now: () => number;
}
export interface Req { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>> }
export interface Res { status: number; headers: Record<string, string>; body: string }

const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'content-security-policy': "default-src 'none'; img-src https:; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
/** No body, no detail: a denial never says why (no tenant or state leaks). Never cached. */
const deny = (status: 404 | 421 | 503 = 404): Res => ({ status, headers: { 'cache-control': 'no-store', ...SEC }, body: '' });
/**
 * Every page this server answers is a revocable surface (`SITE_HTML`): the edge may store it but must revalidate before every use, so a revoked page is
 * never served from a cache whatever the CDN purge does (purge is defence in depth, AH-PS-REV H1). The value comes from `cachePolicyFor`, never a local copy.
 * The one exception is the renderer's content-hashed stylesheet (`SITE_CSS_PATH`): identical for every site, no tenant data, never revocable, so it takes the
 * `STATIC_ASSET` policy. No media bytes are served here (media are URLs on the media host).
 */
const REVOCABLE_CACHE_CONTROL = cachePolicyFor('SITE_HTML').cacheControl;
const CSS_ETAG = etagFor(SITE_CSS);

function normalizePath(url: string): string | null {
  const raw = url.split('?')[0]?.split('#')[0] ?? '/';
  if (!raw.startsWith('/') || raw.includes('..') || raw.includes('//') || raw.includes('\\') || raw.includes('%')) return null;
  return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

/**
 * One request. Order matters and every unknown fails closed:
 * verified host -> host entry (tombstone) -> snapshot (validated, hash-checked) -> revocations -> decideServe -> render.
 * Infrastructure that cannot be read answers 503 (never cached). A request that is not from a trusted edge (missing, duplicated, stale or badly signed
 * ingress headers) answers an empty 421 (registry contract section 4: `NOT_SERVED / UNTRUSTED_INGRESS`); everything else that is not allowed answers an empty 404.
 */
export async function handle(req: Req, d: Deps): Promise<Res> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store', ...SEC }, body: '' };
  const host = d.verifyHost(req.headers);
  if (!host) return deny(421);
  const path = normalizePath(req.url);
  if (path === null) return deny();

  // The shared stylesheet needs no snapshot, host entry or revocation: it holds no tenant data. It is still only answered to a trusted edge (verifyHost above).
  if (path === SITE_CSS_PATH) {
    const css = { 'cache-control': cachePolicyFor('STATIC_ASSET').cacheControl, etag: CSS_ETAG, ...SEC };
    if (ifNoneMatchHits(req.headers['if-none-match'], CSS_ETAG)) return { status: 304, headers: css, body: '' };
    return { status: 200, headers: { 'content-type': 'text/css; charset=utf-8', ...css }, body: req.method === 'HEAD' ? '' : SITE_CSS };
  }

  const entry = await d.store.getHostEntry(host).catch(() => 'UNAVAILABLE' as const);
  if (entry === 'UNAVAILABLE') return deny(503);
  if (entry === null || entry.host !== host || entry.state !== 'ACTIVE') return deny();

  const rec = await d.store.getSnapshot(entry.siteRef, entry.publicationVersion, entry.locale).catch(() => 'UNAVAILABLE' as const);
  if (rec === 'UNAVAILABLE') return deny(503);
  if (rec === null) return deny();
  const parsed = validateSnapshot(rec.object);
  if (!parsed.ok || !verifySealed(entry.snapshotHash, rec.object)) return deny();
  const snap: PublishedSnapshot = parsed.value;
  if (snap.canonicalHost !== host || snap.publicationVersion !== entry.publicationVersion) return deny();

  // Policy pinned by tests: a revocation source that cannot be read means consent and authorization cannot be established, so fail closed (503).
  // Whether a node-local copy of received revocations should keep serving instead is the P4 decision (design R1).
  const revs = await d.revocations.activeFor(entry.siteRef).catch(() => 'UNAVAILABLE' as const);
  if (revs === 'UNAVAILABLE') return deny(503);

  const input: ServeInput = {
    nowMs: d.now(),
    requestHost: host,
    snapshot: {
      siteRef: snap.publicRef,
      host: snap.canonicalHost,
      publicationVersion: snap.publicationVersion,
      publishedAtMs: Date.parse(snap.publishedAt),
      validUntilMs: Date.parse(snap.validUntil),
      entitlementState: snap.entitlement.state,
      media: snap.pages.flatMap((p) => p.blocks.flatMap((b) => (b.type === 'image' ? [{ handle: b.mediaHandle, consent: b.consent as string | undefined }] : []))),
    },
    binding: { host: entry.host, siteRef: entry.siteRef, bindingEpoch: entry.bindingEpoch },
    snapshotBindingEpoch: rec.bindingEpoch,
    revocations: revs,
  };
  const decision = decideServe(input);
  if (decision.action === 'DENY') return deny();

  const html = renderPage(snap, path, { deniedMedia: decision.deniedMedia });
  if (html === null) return deny();
  const etag = etagFor(html);
  const headers = { 'cache-control': REVOCABLE_CACHE_CONTROL, etag, ...(decision.stale ? { 'x-kiorly-stale': '1' } : {}), ...SEC };
  // The 304 is decided only here, after host, snapshot, revocation and serve checks: a held validator never beats a revocation.
  if (ifNoneMatchHits(req.headers['if-none-match'], etag)) return { status: 304, headers: { ...headers }, body: '' };
  return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body: req.method === 'HEAD' ? '' : html };
}
