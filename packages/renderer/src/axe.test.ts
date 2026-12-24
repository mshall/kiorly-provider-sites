import { describe, expect, it } from 'vitest';
import axe from 'axe-core';
import { JSDOM } from 'jsdom';
import type { PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import { renderPage } from './index.js';
import { BUSINESS, THEME } from './fixtures.js';

/**
 * axe-core on the rendered pages, in jsdom (static HTML, no browser, no runtime dependency: devDependencies only).
 * Synthetic fixtures only: invented clinic, reserved example domains, no provider or patient data.
 *
 * jsdom limits found by running it (axe 4.14.1): `skip-link` is inapplicable (it needs layout to know the link is off-screen), and `landmark-one-main` and
 * `page-has-heading-one` come back `incomplete` on the html element. Those three are therefore asserted on the parsed DOM below, and the skip link
 * order is also proven by a11y.test.ts. Any OTHER incomplete result fails the test.
 *
 * Rules that CANNOT run in jsdom (no layout engine, no loaded stylesheet) and are therefore NOT claimed here:
 * `color-contrast` (and `color-contrast-enhanced`) and `target-size` need real rendering. Colour contrast is covered
 * by `contrast.test.ts` (deterministic WCAG 2.2 maths over the generated tokens); target size is set by the
 * `--kx-touch-min` token and is UNMEASURED on a rendered page. The light and dark schemes differ only in the
 * stylesheet (a `prefers-color-scheme` media query), so the HTML axe sees is identical for both; dark is covered by contrast.test.ts.
 */
const TEXT: Record<string, { title: string; home: string; about: string; welcome: string; body: string; cta: string }> = {
  en: { title: 'Sample Clinic', home: 'Home', about: 'About', welcome: 'Welcome', body: 'Sample text', cta: 'Book' },
  ar: { title: 'عيادة تجريبية', home: 'الرئيسية', about: 'من نحن', welcome: 'مرحبا', body: 'نص تجريبي', cta: 'احجز' },
  fr: { title: 'Clinique exemple', home: 'Accueil', about: 'À propos', welcome: 'Bienvenue', body: 'Texte exemple', cta: 'Réserver' },
  es: { title: 'Clínica de ejemplo', home: 'Inicio', about: 'Acerca de', welcome: 'Bienvenido', body: 'Texto de ejemplo', cta: 'Reservar' },
};
const snapshot = (locale: string, pages = 2): PublishedSnapshot => {
  const t = TEXT[locale]!;
  const all = [
    { path: '/', title: t.home, blocks: [
      { type: 'heading' as const, level: 1 as const, text: t.welcome },
      { type: 'text' as const, text: t.body },
      { type: 'heading' as const, level: 2 as const, text: t.about },
      { type: 'cta' as const, label: t.cta, href: '/book' },
      { type: 'image' as const, mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' as const },
    ] },
    { path: '/about', title: t.about, blocks: [{ type: 'heading' as const, level: 1 as const, text: t.about }, { type: 'text' as const, text: t.body }] },
  ];
  return {
    schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: 'pub_k3j9x2m1q8', publicationVersion: 1, locale,
    canonicalHost: 'sample-clinic.example.com', publishedAt: '2026-12-24T10:00:00Z', validUntil: '2026-12-25T10:00:00Z',
    entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] }, title: t.title, description: t.body, pages: all.slice(0, pages),
  };
};

const JSDOM_INCOMPLETE = ['landmark-one-main', 'page-has-heading-one'];
const NOT_RUNNABLE = ['color-contrast', 'color-contrast-enhanced', 'target-size'];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

async function runAxe(html: string) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  try {
    dom.window.eval(axe.source);
    const w = dom.window as unknown as { axe: typeof axe; document: Document };
    const rules = Object.fromEntries(NOT_RUNNABLE.map((id) => [id, { enabled: false }]));
    const result = await w.axe.run(w.document, { runOnly: { type: 'tag', values: TAGS }, rules });
    const d = w.document;
    const first = d.querySelector('a, button, input, select, textarea, [tabindex="0"]');
    return Object.assign(result, { dom: { mains: d.querySelectorAll('main').length, h1s: d.querySelectorAll('h1').length, firstFocusable: first?.getAttribute('href') ?? null, mainId: d.querySelector('main')?.id ?? null } });
  } finally { dom.window.close(); }
}

const rulesRun = new Set<string>();

describe.each([['en', 'ltr'], ['ar', 'rtl'], ['fr', 'ltr'], ['es', 'ltr']] as const)('axe on a rendered %s page (%s)', (locale, dir) => {
  const cases: Array<[string, string]> = [
    ['two-page home', renderPage(snapshot(locale), '/')!],
    ['two-page about (aria-current)', renderPage(snapshot(locale), '/about')!],
    ['single-page (no nav landmark)', renderPage(snapshot(locale, 1), '/')!],
  ];
  it.each(cases)('%s: zero violations, only the known jsdom-limited rules incomplete', async (_name, html) => {
    expect(html).toContain(`<html lang="${locale}" dir="${dir}">`);
    const r = await runAxe(html);
    for (const x of [...r.passes, ...r.violations, ...r.incomplete]) rulesRun.add(x.id);
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
    expect(r.incomplete.map((v) => v.id).filter((id) => !JSDOM_INCOMPLETE.includes(id))).toEqual([]);
    expect(r.dom).toEqual({ mains: 1, h1s: 1, firstFocusable: '#main', mainId: 'main' });
    expect(r.passes.length).toBeGreaterThan(15);
  });
});

describe('axe coverage is honest', () => {
  it('runs the landmark, skip link, language, name and image rules, and none of the layout-bound rules', async () => {
    const r = await runAxe(renderPage(snapshot('en'), '/')!);
    const ran = new Set([...r.passes, ...r.violations, ...r.incomplete].map((x) => x.id));
    for (const id of ['html-has-lang', 'html-lang-valid', 'document-title', 'landmark-one-main', 'landmark-unique', 'region', 'bypass', 'image-alt', 'link-name', 'heading-order', 'empty-heading', 'meta-viewport', 'aria-valid-attr', 'landmark-no-duplicate-main', 'landmark-banner-is-top-level', 'nested-interactive']) expect(ran, id).toContain(id);
    for (const id of NOT_RUNNABLE) expect(ran, id).not.toContain(id);
  });
  it('detects a missing lang, a missing image alt and a duplicate main (the check can fail)', async () => {
    const good = renderPage(snapshot('en'), '/')!;
    const bad = good.replace('</main>', '</main><main>x</main>').replace(/ lang="en"/, '').replace(/ alt="Desk"/, '');
    const r = await runAxe(bad);
    const ids = r.violations.map((v) => v.id);
    expect(ids).toContain('html-has-lang');
    expect(ids).toContain('image-alt');
    expect(ids).toContain('landmark-no-duplicate-main');
  });
});

describe.each([['en', 'ltr'], ['ar', 'rtl'], ['fr', 'ltr'], ['es', 'ltr']] as const)('axe on a themed page with contact details and JSON-LD, %s (%s)', (locale, dir) => {
  for (const [name, extra] of [['theme + business', { theme: { ...THEME, fontPair: 'fp-system-v1' }, business: BUSINESS }], ['business only', { business: BUSINESS }], ['theme only', { theme: THEME }]] as const) {
    it(`${name}: zero violations`, async () => {
      const html = renderPage({ ...snapshot(locale), ...extra }, '/')!;
      expect(html).toMatch(new RegExp(`<html lang="${locale}" dir="${dir}"`));
      const r = await runAxe(html);
      expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
      expect(r.incomplete.map((v) => v.id).filter((id) => !JSDOM_INCOMPLETE.includes(id))).toEqual([]);
      expect(r.dom).toEqual({ mains: 1, h1s: 1, firstFocusable: '#main', mainId: 'main' });
    });
  }
});
