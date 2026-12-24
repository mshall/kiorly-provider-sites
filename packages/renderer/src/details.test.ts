import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import type { PublishedSnapshot, Weekday } from '@kiorly/provider-sites-site-model';
import { WEEKDAYS } from '@kiorly/provider-sites-site-model';
import { countryName, renderPage, structuredData, weekdayName } from './index.js';
import { BUSINESS, THEME, site } from './fixtures.js';

const dom = (html: string) => new JSDOM(html);
const text = (html: string) => dom(html).window.document.body.textContent!.replace(/\s+/g, ' ');
type Ld = { name: string; telephone: string; url: string; inLanguage: string; address: { streetAddress: string; addressLocality: string; addressRegion: string; postalCode: string; addressCountry: string }; openingHoursSpecification: Array<{ dayOfWeek: Weekday[]; opens: string; closes: string }>; [k: string]: unknown };
const jsonLd = (html: string): Ld => {
  const blocks = dom(html).window.document.querySelectorAll('script[type="application/ld+json"]');
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]!.textContent!);
};
const full = (locale: string, over: Partial<PublishedSnapshot> = {}) => site(locale, { business: BUSINESS, theme: THEME, ...over });

describe.each(['en', 'ar', 'fr', 'es'])('structured data parity on a %s page: every JSON-LD fact is visible, every visible fact is in the JSON-LD', (locale) => {
  const s = full(locale);
  const html = renderPage(s, '/')!;
  const body = text(html);
  const ld = jsonLd(html);

  it('name, telephone, address parts and country are visible', () => {
    expect(body).toContain(ld.name);
    expect(body).toContain(ld.telephone);
    for (const part of [ld.address.streetAddress, ld.address.addressLocality, ld.address.addressRegion, ld.address.postalCode]) expect(body, part).toContain(part);
    expect(body).toContain(countryName(ld.address.addressCountry, locale));
  });
  it('every opening hours entry is visible with its localised day names and both times, in the same order', () => {
    expect(ld.openingHoursSpecification).toHaveLength(BUSINESS.openingHours.length);
    const rows = [...dom(html).window.document.querySelectorAll('.kx-hours > div')];
    expect(rows).toHaveLength(ld.openingHoursSpecification.length);
    ld.openingHoursSpecification.forEach((spec, i) => {
      const row = rows[i]!.textContent!;
      for (const d of spec.dayOfWeek) expect(row, d).toContain(weekdayName(d, locale));
      expect(row).toContain(spec.opens);
      expect(row).toContain(spec.closes);
    });
  });
  it('the JSON-LD has no leaf that the page does not show (exempt: identity keys of the page itself)', () => {
    const EXEMPT = new Set(['@context', '@type', '@id', 'url', 'inLanguage', 'dayOfWeek', 'opens', 'closes', 'addressCountry']);
    const leaves: Array<[string, string]> = [];
    const walk = (v: unknown, key: string): void => {
      if (Array.isArray(v)) v.forEach((x) => walk(x, key));
      else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => walk(x, k));
      else leaves.push([key, String(v)]);
    };
    walk(ld, '');
    const shown = leaves.filter(([k]) => !EXEMPT.has(k));
    expect(shown.map(([k]) => k).sort()).toEqual(['addressLocality', 'addressRegion', 'name', 'postalCode', 'streetAddress', 'telephone']);
    for (const [k, v] of shown) expect(body, k).toContain(v);
  });
  it('the set of emitted keys is exactly the displayed set: no description, image, geo, price range or sameAs', () => {
    expect(Object.keys(ld).sort()).toEqual(['@context', '@id', '@type', 'address', 'inLanguage', 'name', 'openingHoursSpecification', 'telephone', 'url']);
    expect(ld['@type']).toBe('MedicalClinic');
    expect(ld.inLanguage).toBe(locale);
  });
  it('the phone is a tel: link whose text is the number; hours and phone are isolated LTR inside RTL text', () => {
    const doc = dom(html).window.document;
    const a = doc.querySelector('.kx-phone a')!;
    expect(a.getAttribute('href')).toBe('tel:+2025555 0100'.replace(' ', ''));
    expect(a.textContent).toBe(BUSINESS.telephone);
    expect(doc.querySelector('.kx-phone bdi')!.getAttribute('dir')).toBe('ltr');
    expect([...doc.querySelectorAll('.kx-hours bdi')].every((b) => b.getAttribute('dir') === 'ltr')).toBe(true);
  });
});

describe('Arabic and RTL', () => {
  const h = renderPage(full('ar'), '/')!;
  it('the contact section uses Arabic wording and Arabic weekday names; the page is rtl', () => {
    expect(h).toContain('dir="rtl"');
    expect(text(h)).toContain('التواصل ومواعيد العمل');
    expect(text(h)).toContain('مواعيد العمل');
    expect(weekdayName('Monday', 'ar')).toBe('الاثنين');
    expect(text(h)).toContain('الاثنين');
    expect(countryName('EG', 'ar')).toBe('مصر');
  });
  it('weekday names are real for all seven days in every shipped locale (no English fallback by accident)', () => {
    for (const l of ['en', 'ar', 'fr', 'es']) expect(new Set(WEEKDAYS.map((d) => weekdayName(d, l))).size, l).toBe(7);
    expect(weekdayName('Friday', 'fr')).toBe('vendredi');
    expect(weekdayName('Friday', 'es')).toBe('viernes');
  });
  it('a locale Intl rejects falls back to English names instead of throwing', () => {
    expect(() => renderPage(full('en" onload="x'), '/')).not.toThrow();
    expect(weekdayName('Monday', 'zz-not-a-locale-at-all-x')).toBe('Monday');
  });
});

describe('basic SEO in the head', () => {
  const h = renderPage(full('en'), '/about')!;
  const doc = dom(h).window.document;
  const meta = (sel: string) => doc.querySelector(sel)?.getAttribute('content');
  it('title, description, canonical and Open Graph agree with the page', () => {
    expect(doc.title).toBe('About | Sample Clinic');
    expect(meta('meta[name=description]')).toBe('About page description');
    expect(doc.querySelector('link[rel=canonical]')!.getAttribute('href')).toBe('https://sample-clinic.example.com/about');
    expect(meta('meta[property="og:url"]')).toBe('https://sample-clinic.example.com/about');
    expect(meta('meta[property="og:title"]')).toBe('About | Sample Clinic');
    expect(meta('meta[property="og:description"]')).toBe('About page description');
    expect(meta('meta[property="og:site_name"]')).toBe('Sample Clinic');
    expect(meta('meta[property="og:type"]')).toBe('website');
  });
  it('the home canonical is the host root; a page without its own description uses the site description', () => {
    const home = dom(renderPage(full('en'), '/')!).window.document;
    expect(home.querySelector('link[rel=canonical]')!.getAttribute('href')).toBe('https://sample-clinic.example.com/');
    expect(home.querySelector('meta[name=description]')!.getAttribute('content')).toBe('A sample description');
  });
  it('without a description there is no description or og:description tag (nothing invented)', () => {
    const noDesc: Partial<PublishedSnapshot> = full('en');
    delete noDesc.description;
    const d = dom(renderPage(noDesc as PublishedSnapshot, '/')!).window.document;
    expect(d.querySelector('meta[name=description]')).toBeNull();
    expect(d.querySelector('meta[property="og:description"]')).toBeNull();
  });
  it('there is exactly one JSON-LD block, it is the only script, and it carries the canonical host', () => {
    expect(h.match(/<script/g)).toHaveLength(1);
    expect(jsonLd(h).url).toBe('https://sample-clinic.example.com/');
    expect(jsonLd(h)['@id']).toBe('https://sample-clinic.example.com/#organization');
  });
  it('a site without business details still gets a minimal, truthful entity and no contact section', () => {
    const plain = renderPage(site('en'), '/')!;
    expect(jsonLd(plain)).toEqual({ '@context': 'https://schema.org', '@type': 'Organization', '@id': 'https://sample-clinic.example.com/#organization', name: 'Sample Clinic', url: 'https://sample-clinic.example.com/', inLanguage: 'en' });
    expect(plain).not.toContain('kx-details');
  });
  it('JSON-LD cannot be broken out of, whatever the owner typed', () => {
    const evil = '</script><script>alert(1)</script><!--';
    const out = renderPage(full('en', { title: evil, business: { ...BUSINESS, address: { street: evil } } }), '/')!;
    expect(out.match(/<script/g)).toHaveLength(1);
    expect(out).not.toContain('</script><script>');
    expect(jsonLd(out).name).toBe(evil);
    expect(structuredData(full('en', { title: evil })).name).toBe(evil);
  });
});

describe('contact section markup', () => {
  it('sits in the footer (contentinfo), after main, with a labelled section and a heading outline that follows h1', () => {
    const doc = dom(renderPage(full('en'), '/')!).window.document;
    const section = doc.querySelector('footer section.kx-details')!;
    expect(section.getAttribute('aria-labelledby')).toBe('kx-details-h');
    expect(doc.getElementById('kx-details-h')!.tagName).toBe('H2');
    expect(doc.getElementById('kx-hours-h')!.tagName).toBe('H3');
    expect(doc.querySelector('main section')).toBeNull();
    expect(doc.querySelector('address')!.querySelectorAll('span')).toHaveLength(3);
  });
  it('an address-only site shows no phone and no hours', () => {
    const d = dom(renderPage(full('en', { business: { vertical: 'LAB', address: { city: 'Giza' } } }), '/')!).window.document;
    expect(d.querySelector('.kx-phone')).toBeNull();
    expect(d.querySelector('.kx-hours')).toBeNull();
    expect(d.querySelector('address')!.textContent).toBe('Giza');
    expect(jsonLd(renderPage(full('en', { business: { vertical: 'LAB', address: { city: 'Giza' } } }), '/')!)['@type']).toBe('DiagnosticLab');
  });
  it('escapes every business field', () => {
    const h = renderPage(full('en', { business: { vertical: 'CLINIC', address: { street: '<img src=x onerror=alert(1)>' }, telephone: '+20 2 5555 0100' } }), '/')!;
    expect(h).not.toContain('<img src=x');
    expect(h).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});
