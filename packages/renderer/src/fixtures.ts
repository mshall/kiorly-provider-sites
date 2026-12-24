import type { PublishedSnapshot } from '@kiorly/provider-sites-site-model';

/** Synthetic fixtures only: invented clinic, reserved example domains, no provider or patient data. Shared by the renderer tests. */
export const BUSINESS = {
  vertical: 'CLINIC' as const,
  telephone: '+20 2 5555 0100',
  address: { street: '1 Sample Street', city: 'Cairo', region: 'Cairo Governorate', postalCode: '11511', country: 'EG' },
  openingHours: [
    { days: ['Sunday' as const, 'Monday' as const, 'Tuesday' as const], opens: '09:00', closes: '17:00' },
    { days: ['Friday' as const], opens: '10:00', closes: '14:00' },
  ],
};
export const THEME = { template: 'tpl-clinic-calm-v1', palette: 'pal-forest', fontPair: 'fp-humanist-v1', radius: 'MD' as const };

export const site = (locale = 'en', over: Partial<PublishedSnapshot> = {}): PublishedSnapshot => ({
  schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: 'pub_k3j9x2m1q8', publicationVersion: 1, locale,
  canonicalHost: 'sample-clinic.example.com', publishedAt: '2026-12-24T10:00:00Z', validUntil: '2026-12-25T10:00:00Z',
  entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] },
  title: locale === 'ar' ? 'عيادة تجريبية' : 'Sample Clinic', description: locale === 'ar' ? 'وصف تجريبي' : 'A sample description',
  pages: [
    { path: '/', title: locale === 'ar' ? 'الرئيسية' : 'Home', blocks: [{ type: 'heading', level: 1, text: locale === 'ar' ? 'مرحبا' : 'Welcome' }, { type: 'text', text: 'Sample text' }] },
    { path: '/about', title: locale === 'ar' ? 'من نحن' : 'About', description: 'About page description', blocks: [{ type: 'heading', level: 1, text: 'About' }] },
  ],
  ...over,
});
