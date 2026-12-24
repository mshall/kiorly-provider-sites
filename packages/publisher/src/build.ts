import { SNAPSHOT_SCHEMA_VERSION, sealSnapshot, type PublishedSnapshot, type SealedSnapshot } from '@kiorly/provider-sites-site-model';
import { permanent } from './errors.js';
import type { LocaleContent, SiteContent } from './types.js';

/** Builds and seals one snapshot per locale. Sealing validates the closed schema and the forbidden-data scan: private data cannot obtain a hash. */
export function buildSnapshots(c: { publicRef: string; entitlement: SiteContent['entitlement']; locales: readonly LocaleContent[] }, host: string, version: number, nowMs: number, validForMs: number): SealedSnapshot[] {
  const publishedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const validUntil = new Date(nowMs + validForMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return c.locales.map((l) => {
    const snap: PublishedSnapshot = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION, kind: 'kiorly.provider-site.snapshot', publicRef: c.publicRef, publicationVersion: version, locale: l.locale, canonicalHost: host,
      publishedAt, validUntil, entitlement: { state: 'ACTIVE', capabilities: [...c.entitlement.capabilities] }, title: l.title,
      ...(l.description !== undefined ? { description: l.description } : {}),
      ...(l.theme !== undefined ? { theme: l.theme } : {}),
      ...(l.business !== undefined ? { business: l.business } : {}),
      pages: l.pages,
    };
    try { return sealSnapshot(snap); } catch (e) { throw permanent('SNAPSHOT_INVALID', (e as Error).message.slice(0, 500)); }
  });
}

export const imageHandles = (locales: readonly LocaleContent[]): string[] =>
  [...new Set(locales.flatMap((l) => l.pages.flatMap((p) => p.blocks.flatMap((b) => (b.type === 'image' ? [b.mediaHandle] : [])))))].sort();
