import { describe, expect, it } from 'vitest';
import { renderPage } from './index.js';
import type { PublishedSnapshot } from '@kiorly/provider-sites-site-model';

const snap = (over: Partial<PublishedSnapshot> = {}): PublishedSnapshot => ({
  schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: 'pub_k3j9x2m1q8', publicationVersion: 1, locale: 'en',
  canonicalHost: 'sample-clinic.example.com', publishedAt: '2026-12-24T10:00:00Z', validUntil: '2026-12-25T10:00:00Z',
  entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] }, title: 'Sample <Clinic>',
  pages: [{ path: '/', title: 'Home', blocks: [
    { type: 'heading', level: 1, text: '<script>x</script>' },
    { type: 'cta', label: 'Book', href: '/book' },
    { type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' },
  ] }],
  ...over,
});

describe('renderPage', () => {
  it('escapes all snapshot text', () => {
    const html = renderPage(snap(), '/')!;
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('Sample &lt;Clinic&gt;');
  });
  it('drops denied media but keeps the page', () => {
    const html = renderPage(snap(), '/', { deniedMedia: ['med_a1b2c3d4e5'] })!;
    expect(html).not.toContain('<img');
    expect(html).toContain('<h1>');
  });
  it('renders the image when allowed', () => {
    expect(renderPage(snap(), '/')).toContain('<img src="https://media.example.com/a.jpg"');
  });
  it('returns null for an unknown page and drops unsafe links', () => {
    expect(renderPage(snap(), '/nope')).toBeNull();
    const s = snap({ pages: [{ path: '/', title: 'H', blocks: [{ type: 'cta', label: 'x', href: 'javascript:alert(1)' }] }] });
    expect(renderPage(s, '/')).not.toContain('javascript:');
  });
});
