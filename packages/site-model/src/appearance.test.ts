import { describe, expect, it } from 'vitest';
import {
  FONT_PAIRS, PALETTES, PRODUCT_KEYS, RADII, TEMPLATES, contrastRatio, onColor, validateSnapshot, validateTheme,
} from './index.js';
import { validSnapshot } from './__fixtures__/snapshots.js';

const theme = (over: Record<string, unknown> = {}) => ({ template: 'tpl-clinic-calm-v1', palette: 'pal-forest', fontPair: 'fp-humanist-v1', radius: 'MD', ...over });
const withTheme = (t: unknown, locale = 'en') => ({ ...validSnapshot(), locale, theme: t });

describe('appearance catalogue v1 (pinned: a change here is a contract change)', () => {
  it('lists exactly the approved ids', () => {
    expect(PALETTES.map((p) => p.id)).toEqual(['pal-ocean', 'pal-forest', 'pal-plum', 'pal-slate', 'pal-sand', 'pal-night']);
    expect(FONT_PAIRS.map((f) => `${f.id}:${f.arabic}`)).toEqual(['fp-system-v1:true', 'fp-humanist-v1:true', 'fp-modern-v1:false']);
    expect([...RADII]).toEqual(['NONE', 'SM', 'MD', 'LG']);
    expect(TEMPLATES.map((t) => t.id)).toEqual([...PRODUCT_KEYS.flatMap((p) => [`tpl-${p.toLowerCase()}-v1`, `tpl-${p.toLowerCase()}-calm-v1`]), 'tpl-center-v1']);
    expect(TEMPLATES.map((t) => t.layout)).toEqual([...PRODUCT_KEYS.flatMap(() => ['classic', 'calm']), 'center']);
  });
  it('every palette is accessible: text 4.5:1 and links/primary 4.5:1 on the surface, accent 3:1, button text 4.5:1 on primary', () => {
    for (const p of PALETTES) {
      expect(contrastRatio(p.text, p.surface), `${p.id} text`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p.primary, p.surface), `${p.id} primary (link text)`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p.accent, p.surface), `${p.id} accent`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(onColor(p.primary), p.primary), `${p.id} on-primary`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('contrast reference values (black on white is 21:1)', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(onColor('#93C5FD')).toBe('#000000');
    expect(onColor('#1D4ED8')).toBe('#FFFFFF');
  });
});

describe('snapshot theme validation', () => {
  it('accepts every approved combination on a Latin site', () => {
    for (const t of TEMPLATES) for (const p of PALETTES) {
      const r = validateSnapshot(withTheme(theme({ template: t.id, palette: p.id, fontPair: 'fp-modern-v1', radius: 'LG' })));
      expect(r.ok, `${t.id} ${p.id}`).toBe(true);
    }
  });
  it('a snapshot without a theme is still valid (additive field)', () => {
    expect(validateSnapshot(validSnapshot()).ok).toBe(true);
  });
  it.each([
    ['unknown template', theme({ template: 'tpl-from-the-internet' }), 'template'],
    ['free-form colour instead of a palette id', theme({ palette: '#FF0000' }), 'palette'],
    ['css as a palette', theme({ palette: 'red;}body{display:none' }), 'palette'],
    ['unknown font pair', theme({ fontPair: 'fp-unlicensed' }), 'fontPair'],
    ['unknown radius', theme({ radius: 'XL' }), 'radius'],
    ['extra field (closed schema)', { ...theme(), logoUrl: 'https://x.example.com/a.png' }, 'logoUrl'],
    ['not an object', 'pal-ocean', 'object required'],
  ])('rejects %s', (_n, t, expectText) => {
    const r = validateSnapshot(withTheme(t));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain(expectText);
  });
  it('a font pair without Arabic is refused on an Arabic site and allowed elsewhere', () => {
    expect(validateTheme(theme({ fontPair: 'fp-modern-v1' }), 'ar')).toEqual(['$.theme.fontPair: lacks Arabic, not allowed on an Arabic site']);
    expect(validateTheme(theme({ fontPair: 'fp-modern-v1' }), 'ar-EG')).toHaveLength(1);
    expect(validateTheme(theme({ fontPair: 'fp-modern-v1' }), 'en')).toEqual([]);
    expect(validateTheme(theme({ fontPair: 'fp-humanist-v1' }), 'ar')).toEqual([]);
  });
  it('the theme is sealed content; a snapshot without one keeps its hash', async () => {
    const { sealSnapshot } = await import('./index.js');
    const a = sealSnapshot(validSnapshot());
    const b = sealSnapshot({ ...validSnapshot(), theme: theme() });
    expect(a.hash).not.toBe(b.hash);
    expect(sealSnapshot(validSnapshot()).hash).toBe(a.hash);
  });
});
