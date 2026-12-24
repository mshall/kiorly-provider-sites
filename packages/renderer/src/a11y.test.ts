import { describe, expect, it } from 'vitest';
import type { PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import { renderPage, SITE_CSS_PATH } from './index.js';

/** Synthetic fixtures only: invented clinic, reserved example domains, no provider or patient data. */
const base = (locale: string, over: Partial<PublishedSnapshot> = {}): PublishedSnapshot => ({
  schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: 'pub_k3j9x2m1q8', publicationVersion: 1, locale,
  canonicalHost: 'sample-clinic.example.com', publishedAt: '2026-12-24T10:00:00Z', validUntil: '2026-12-25T10:00:00Z',
  entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] }, title: locale === 'ar' ? 'عيادة تجريبية' : 'Sample Clinic',
  description: locale === 'ar' ? 'وصف تجريبي' : 'A sample description',
  pages: [
    { path: '/', title: locale === 'ar' ? 'الرئيسية' : 'Home', blocks: [
      { type: 'heading', level: 1, text: locale === 'ar' ? 'مرحبا' : 'Welcome' },
      { type: 'text', text: locale === 'ar' ? 'نص تجريبي' : 'Sample text' },
      { type: 'cta', label: locale === 'ar' ? 'احجز' : 'Book', href: '/book' },
      { type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' },
    ] },
    { path: '/about', title: locale === 'ar' ? 'من نحن' : 'About', blocks: [{ type: 'text', text: 'x' }] },
  ],
  ...over,
});
const html = (locale: string, path = '/') => renderPage(base(locale), path)!;

describe('document language and direction', () => {
  it('an Arabic site renders dir=rtl and lang=ar', () => {
    const h = html('ar');
    expect(h).toContain('<html lang="ar" dir="rtl">');
  });
  it('an English site renders dir=ltr and lang=en', () => {
    expect(html('en')).toContain('<html lang="en" dir="ltr">');
  });
  it('French and Spanish are ltr; a regional Arabic tag stays rtl', () => {
    expect(html('fr')).toContain('lang="fr" dir="ltr"');
    expect(html('es')).toContain('lang="es" dir="ltr"');
    expect(html('ar-EG')).toContain('lang="ar-EG" dir="rtl"');
  });
  it('direction comes from the snapshot locale and honours the documented override', () => {
    expect(renderPage(base('xx'), '/', { direction: { rtl: ['xx'] } })).toContain('lang="xx" dir="rtl"');
  });
  it('a hostile locale string cannot break out of the attribute', () => {
    const h = renderPage(base('en" onload="x'), '/')!;
    expect(h).toMatch(/^<!doctype html><html lang="[^"]*" dir="ltr"><head>/);
    expect(h).toContain('lang="en&quot; onload=&quot;x"');
  });
});

/** Structural accessibility rules (the subset of axe that a string-level check can prove). axe itself runs in axe.test.ts and the contrast maths in contrast.test.ts. */
describe.each(['en', 'ar'])('structure of a rendered %s page', (locale) => {
  const h = html(locale);
  const body = h.slice(h.indexOf('<body>'));

  it('has one banner, one main, one contentinfo, in that order, none nested in main', () => {
    expect(h.match(/<header[ >]/g)).toHaveLength(1);
    expect(h.match(/<main[ >]/g)).toHaveLength(1);
    expect(h.match(/<footer[ >]/g)).toHaveLength(1);
    const [hd, mn, ft] = [body.indexOf('<header'), body.indexOf('<main'), body.indexOf('<footer')];
    expect(hd).toBeGreaterThan(-1);
    expect(hd).toBeLessThan(mn);
    expect(mn).toBeLessThan(ft);
    expect(body.slice(mn, body.indexOf('</main>'))).not.toMatch(/<(header|footer|nav)[ >]/);
  });
  it('the skip link is the first focusable element and targets main', () => {
    const firstFocusable = /<(a|button|input|select|textarea)[ >]|tabindex="0"/.exec(body)!;
    expect(body.slice(firstFocusable.index)).toMatch(/^<a class="kx-skip" href="#main">/);
    expect(body).toMatch(/<main [^>]*id="main"/);
    expect(body).toMatch(/<main [^>]*tabindex="-1"/);
    const skipText = /<a class="kx-skip"[^>]*>([^<]+)<\/a>/.exec(body)![1]!;
    expect(skipText.length).toBeGreaterThan(3);
    expect(skipText).toBe(locale === 'ar' ? 'انتقل إلى المحتوى الرئيسي' : 'Skip to main content');
  });
  it('the page navigation is a labelled nav with aria-current on the current page', () => {
    expect(body).toMatch(/<nav class="kx-nav" aria-label="[^"]+">/);
    expect(body.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html(locale, '/about')).toMatch(/<a href="\/about" aria-current="page">/);
  });
  it('a single-page site has no navigation landmark', () => {
    const one = base(locale, { pages: [base(locale).pages[0]!] });
    expect(renderPage(one, '/')).not.toContain('<nav');
  });
  it('title, meta viewport, charset, and unique ids; every image has alt; every link has a name', () => {
    expect(h).toMatch(/<title>[^<]+<\/title>/);
    expect(h).toContain('<meta name="viewport"');
    expect(h).toContain('<meta charset="utf-8">');
    const ids = [...h.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const img of h.match(/<img[^>]*>/g) ?? []) expect(img).toMatch(/ alt="[^"]*"/);
    for (const a of h.match(/<a [^>]*>[^<]*<\/a>/g) ?? []) { expect(a).toMatch(/ href="/); expect(a.replace(/<[^>]*>/g, '').trim().length).toBeGreaterThan(0); }
  });
  it('is CSP-safe: no executable script, no inline style, no event handler, one external stylesheet', () => {
    // The one allowed script element is the non-executable JSON-LD data block (type application/ld+json): it needs no script-src.
    const noData = h.replace(/<script type="application\/ld\+json">[^<]*<\/script>/g, '');
    expect(noData).not.toMatch(/<script|<style| style=| on[a-z]+=|javascript:/i);
    expect(h.match(/<link rel="stylesheet" href="([^"]+)">/g)).toHaveLength(1);
    expect(h).toContain(`<link rel="stylesheet" href="${SITE_CSS_PATH}">`);
    expect(SITE_CSS_PATH).toMatch(/^\/_kx\/site\.[0-9a-f]{12}\.css$/);
  });
});
