import { generateSigningKey, Keyring, type KeyEntry, type SigningKey } from '@kiorly/provider-sites-signing';
import { sealSnapshot, type PublishedSnapshot, type SealedSnapshot } from '@kiorly/provider-sites-site-model';

/** Synthetic fixtures for tests of this package and of the serving app (never real data). Shipped in the package build; nothing in `src/` imports it. */
export const T_NOW = Date.parse('2026-12-24T12:00:00Z');
export const T_HOST_A = 'clinic-a.example.test';
export const T_HOST_B = 'clinic-b.example.test';
export const T_REF_A = 'pub_aaaaaaaa01';
export const T_REF_B = 'pub_bbbbbbbb02';

export function testSnapshot(over: { ref?: string; host?: string; version?: number; locale?: string; title?: string; media?: string[]; validUntil?: string; publishedAt?: string; entitlement?: 'ACTIVE' | 'LAPSED' } = {}): PublishedSnapshot {
  const ref = over.ref ?? T_REF_A;
  return {
    schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: ref, publicationVersion: over.version ?? 1, locale: over.locale ?? 'en', canonicalHost: over.host ?? T_HOST_A,
    publishedAt: over.publishedAt ?? '2026-12-24T10:00:00Z', validUntil: over.validUntil ?? '2026-12-25T10:00:00Z', entitlement: { state: over.entitlement ?? 'ACTIVE', capabilities: ['site.basic'] } as PublishedSnapshot['entitlement'],
    title: over.title ?? 'Sample Clinic',
    pages: [{ path: '/', title: 'Home', blocks: [{ type: 'heading', level: 1, text: over.title ?? 'Welcome' }, ...(over.media ?? []).map((h) => ({ type: 'image' as const, mediaHandle: h, src: 'https://media.example.test/a.jpg', alt: 'Desk', consent: 'GRANTED' as const }))] }],
  };
}
export const testSeal = (over: Parameters<typeof testSnapshot>[0] = {}): SealedSnapshot => sealSnapshot(testSnapshot(over));

/** One signing key plus the keyring that trusts it (and optionally further trusted keys, for rotation tests). */
export function testKeys(extra: readonly KeyEntry[] = [], id = 'key_snap01'): { key: SigningKey; ring: Keyring } {
  const key = generateSigningKey(id, 'snapshot');
  return { key, ring: new Keyring([key.entry, ...extra]) };
}
