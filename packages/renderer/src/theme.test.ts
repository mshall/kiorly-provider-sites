import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { FONT_PAIRS, PALETTES, RADII, TEMPLATES, contrastRatio, onColor, validateSnapshot } from '@kiorly/provider-sites-site-model';
import { renderPage, SITE_CSS, SITE_CSS_PATH, THEME_CSS, FONT_STACKS } from './index.js';
import { BUSINESS, THEME, site } from './fixtures.js';

const rootTag = (html: string) => /^<!doctype html><html [^>]*>/.exec(html)![0];
/** The declarations of the first rule whose selector is exactly `sel`, as a map. */
const rule = (sel: string): Map<string, string> => {
  const i = THEME_CSS.indexOf(`${sel}{`);
  expect(i, `no rule for ${sel}`).toBeGreaterThan(-1);
  const body = THEME_CSS.slice(i + sel.length + 1, THEME_CSS.indexOf('}', i));
  return new Map(body.split(';').map((d) => [d.slice(0, d.indexOf(':')), d.slice(d.indexOf(':') + 1)]));
};

describe('the provider theme reaches the public page', () => {
  it('a themed snapshot renders its choices as data attributes on <html>, in the approved vocabulary', () => {
    const tag = rootTag(renderPage(site('en', { theme: THEME }), '/')!);
    expect(tag).toContain(' data-kx-template="calm"');
    expect(tag).toContain(' data-kx-palette="pal-forest"');
    expect(tag).toContain(' data-kx-font="fp-humanist-v1"');
    expect(tag).toContain(' data-kx-radius="MD"');
  });
  it('a snapshot without a theme renders no theme attribute (the default look)', () => {
    expect(rootTag(renderPage(site('en'), '/')!)).not.toContain('data-kx-');
  });
  it('different choices give different pages but the SAME stylesheet URL (one immutable sheet for every site)', () => {
    const a = renderPage(site('en', { theme: { ...THEME, palette: 'pal-plum' } }), '/')!;
    const b = renderPage(site('en', { theme: { ...THEME, palette: 'pal-night' } }), '/')!;
    expect(a).not.toBe(b);
    for (const h of [a, b]) expect(h).toContain(`<link rel="stylesheet" href="${SITE_CSS_PATH}">`);
  });
  it('the stylesheet has a rule for every approved palette, font pair, radius and template layout (a catalogue entry cannot be accepted and unpainted)', () => {
    for (const p of PALETTES) expect(THEME_CSS).toContain(`html[data-kx-palette="${p.id}"]{`);
    for (const f of FONT_PAIRS) expect(THEME_CSS).toContain(`html[data-kx-font="${f.id}"]{--kx-font:${FONT_STACKS[f.id]}}`);
    for (const r of RADII) expect(THEME_CSS).toContain(`html[data-kx-radius="${r}"]{`);
    for (const l of new Set(TEMPLATES.map((t) => t.layout))) if (l !== 'classic') expect(THEME_CSS).toContain(`html[data-kx-template="${l}"]`);
  });
  it('every rendered combination is a combination the validator accepts and the stylesheet paints', () => {
    for (const t of TEMPLATES) for (const p of PALETTES) {
      const s = site('en', { theme: { template: t.id, palette: p.id, fontPair: 'fp-system-v1', radius: 'SM' } });
      expect(validateSnapshot(s).ok).toBe(true);
      const tag = rootTag(renderPage(s, '/')!);
      expect(tag).toContain(`data-kx-palette="${p.id}"`);
      expect(tag).toContain(`data-kx-template="${t.layout}"`);
    }
  });
  it('a hostile or unknown id paints nothing and cannot leave the attribute', () => {
    const h = renderPage(site('en', { theme: { template: 'x', palette: 'a" onload="x', fontPair: '<b>', radius: 'MD' } }), '/')!;
    const tag = rootTag(h);
    expect(tag).toContain('data-kx-palette="a&quot; onload=&quot;x"');
    const attrs = [...new JSDOM(h).window.document.documentElement.attributes].map((a) => a.name);
    expect(attrs.sort()).toEqual(['data-kx-font', 'data-kx-palette', 'data-kx-radius', 'dir', 'lang']);
    expect(tag).not.toContain('data-kx-template');
    expect(h).not.toContain('<b>');
    expect(THEME_CSS).not.toContain('onload');
  });
  it('the theme layer is the same bytes for every site: no snapshot text can reach the CSS', () => {
    renderPage(site('en', { title: 'Evil}body{display:none', theme: THEME }), '/');
    expect(SITE_CSS).not.toContain('Evil');
  });
});

describe('the emitted theme CSS is accessible (WCAG 2.2 AA), measured on the CSS itself, not on the catalogue', () => {
  for (const p of PALETTES) {
    it(`${p.id}: the declared colours pass`, () => {
      const d = rule(`html[data-kx-palette="${p.id}"]`);
      const [bg, text, primary, hover, on, focus] = ['--kx-bg', '--kx-text', '--kx-primary', '--kx-primary-hover', '--kx-on-primary', '--kx-focus'].map((k) => d.get(k)!);
      expect([bg, text, primary, hover, on, focus].every((v) => /^#[0-9A-F]{6}$/.test(v!))).toBe(true);
      expect(contrastRatio(text!, bg!), 'body text').toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(primary!, bg!), 'link').toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hover!, bg!), 'link hover').toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(focus!, bg!), 'focus indicator (needs 3)').toBeGreaterThanOrEqual(3);
      expect(contrastRatio(on!, primary!), 'skip link text').toBeGreaterThanOrEqual(4.5);
      expect(on).toBe(onColor(p.primary));
      // A palette sets the pair that the dark-scheme media rules would otherwise change, so the OS scheme cannot break the provider's pair.
      expect([...d.keys()].sort()).toEqual(['--kx-bg', '--kx-focus', '--kx-on-primary', '--kx-primary', '--kx-primary-hover', '--kx-text']);
    });
    it(`${p.id}: the accent rule on the header border passes 3:1 against the page`, () => {
      const m = new RegExp(`html\\[data-kx-palette="${p.id}"\\] \\.kx-header\\{border-block-end:3px solid (#[0-9A-F]{6})\\}`).exec(THEME_CSS);
      expect(m, 'accent rule').not.toBeNull();
      expect(contrastRatio(m![1]!, p.surface)).toBeGreaterThanOrEqual(3);
    });
  }
  it('the only colours in the theme layer are the approved catalogue colours plus black and white', () => {
    const allowed = new Set([...PALETTES.flatMap((p) => [p.primary, p.accent, p.surface, p.text]), '#000000', '#FFFFFF']);
    const found = [...THEME_CSS.matchAll(/#[0-9A-Fa-f]{3,8}\b/g)].map((m) => m[0]);
    expect(found.length).toBeGreaterThan(30);
    expect(found.filter((c) => !allowed.has(c))).toEqual([]);
    expect(THEME_CSS).not.toMatch(/rgb\(|hsl\(|@import|url\(|expression\(|javascript:/i);
  });
  it('is RTL-safe: logical properties only', () => {
    expect(THEME_CSS).not.toMatch(/(margin|padding|border)-(left|right)|\b(left|right):|text-align:\s*(left|right)/);
  });
  it('font stacks name no web font file and Arabic text keeps the Arabic face', () => {
    for (const s of Object.values(FONT_STACKS)) expect(s).not.toMatch(/url\(|@font-face/);
    expect(SITE_CSS).toContain(':lang(ar){font-family:var(--kx-font-ar)}');
    expect(THEME_CSS).not.toContain('--kx-font-ar');
  });
  it('an Arabic themed page keeps lang, dir and the theme', () => {
    const h = renderPage(site('ar', { theme: { ...THEME, fontPair: 'fp-system-v1' }, business: BUSINESS }), '/')!;
    expect(rootTag(h)).toContain('lang="ar" dir="rtl" data-kx-template="calm"');
  });
});
