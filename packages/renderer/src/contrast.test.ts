import { describe, expect, it } from 'vitest';
import { SITE_CSS, SITE_STRUCTURE_CSS } from './site-css.js';
import { SITE_TOKENS_CSS } from './site-tokens.generated.js';

/**
 * Deterministic WCAG 2.2 contrast check over the generated tokens. jsdom cannot run axe `color-contrast` (no layout, no stylesheet),
 * so every text/background and focus-indicator pair the stylesheet uses is computed here, for the light and the dark scheme.
 * Thresholds: 4.5 normal text (SC 1.4.3 AA), 3 non-text and focus indicators (SC 1.4.11 AA, SC 2.4.13 is AAA and not claimed).
 * The text size is the 1rem body size or larger, so the 3:1 large-text relief is deliberately NOT used.
 * `css` is a fragment that must appear in the sheet: it ties each pair to the declaration that creates it, so changing the CSS without updating this table fails.
 */
type Scheme = 'light' | 'dark';
interface Pair { use: string; fg: string; bg: string; min: number; css: string; schemes?: Scheme[] }

const PAIRS: Pair[] = [
  { use: 'body text and footer text', fg: '--kx-text', bg: '--kx-bg', min: 4.5, css: 'body{margin:0;background:var(--kx-bg);color:var(--kx-text)' },
  { use: 'link, light', fg: '--kx-primary', bg: '--kx-bg', min: 4.5, css: 'a{color:var(--kx-primary)}', schemes: ['light'] },
  { use: 'link hover, light', fg: '--kx-primary-hover', bg: '--kx-bg', min: 4.5, css: 'a:hover{color:var(--kx-primary-hover)}', schemes: ['light'] },
  { use: 'link and link hover, dark', fg: '--kx-focus', bg: '--kx-bg', min: 4.5, css: '@media (prefers-color-scheme: dark){a,a:hover{color:var(--kx-focus)}}', schemes: ['dark'] },
  { use: 'skip link text on its button', fg: '--kx-on-primary', bg: '--kx-primary', min: 4.5, css: 'background:var(--kx-primary);color:var(--kx-on-primary)' },
  { use: 'focus indicator on the page', fg: '--kx-focus', bg: '--kx-bg', min: 3, css: 'outline:var(--kx-focus-width) solid var(--kx-focus)' },
];
/** Tokens that appear as colours in the sheet but carry no text and are not a required boundary: decorative 1px rules (`--kx-border`) and the unused card surface. */
const DECORATIVE = ['--kx-border', '--kx-surface'];

const hexes = (css: string) => Object.fromEntries([...css.matchAll(/(--kx-[a-z0-9-]+):\s*(#[0-9A-Fa-f]{6});/g)].map((m) => [m[1]!, m[2]!]));
const [lightBlock, darkBlock] = (() => {
  const i = SITE_TOKENS_CSS.indexOf('@media (prefers-color-scheme: dark)');
  return [SITE_TOKENS_CSS.slice(0, i), SITE_TOKENS_CSS.slice(i)];
})();
const TOKENS: Record<Scheme, Record<string, string>> = { light: hexes(lightBlock!), dark: { ...hexes(lightBlock!), ...hexes(darkBlock!) } };

const channel = (h: string, i: number) => { const v = parseInt(h.slice(i, i + 2), 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = (h: string) => 0.2126 * channel(h, 1) + 0.7152 * channel(h, 3) + 0.0722 * channel(h, 5);
export const ratio = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

describe('WCAG 2.2 AA contrast of the site stylesheet tokens', () => {
  it('reference values of the formula (black on white is 21:1)', () => {
    expect(ratio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(ratio('#777777', '#FFFFFF')).toBeCloseTo(4.48, 2);
  });
  it('the dark block overrides tokens that exist in the light block', () => {
    for (const k of Object.keys(hexes(darkBlock!))) expect(TOKENS.light, k).toHaveProperty(k);
  });
  for (const scheme of ['light', 'dark'] as const) {
    describe(scheme, () => {
      for (const p of PAIRS.filter((x) => (x.schemes ?? ['light', 'dark']).includes(scheme))) {
        it(`${p.use}: ${p.fg} on ${p.bg} >= ${p.min}`, () => {
          expect(SITE_CSS, `the sheet no longer contains: ${p.css}`).toContain(p.css);
          const [fg, bg] = [TOKENS[scheme][p.fg], TOKENS[scheme][p.bg]];
          expect(fg, p.fg).toBeDefined();
          expect(bg, p.bg).toBeDefined();
          const r = ratio(fg!, bg!);
          expect(r, `${scheme} ${p.use}: ${fg} on ${bg} = ${r.toFixed(2)}`).toBeGreaterThanOrEqual(p.min);
        });
      }
    });
  }
  it('every colour token the sheet uses for text or background is covered by a pair (or is declared decorative)', () => {
    const used = new Set([...SITE_CSS.matchAll(/(?:^|[;{}])\s*(?:color|background|background-color)\s*:\s*var\((--kx-[a-z-]+)\)/g)].map((m) => m[1]!));
    const covered = new Set([...PAIRS.flatMap((p) => [p.fg, p.bg]), ...DECORATIVE]);
    expect([...used].filter((t) => !covered.has(t))).toEqual([]);
    // Also outlines and borders must name a colour token that is covered or decorative.
    const lines = [...SITE_CSS.matchAll(/(?:outline|border(?!-radius)[a-z-]*)\s*:[^;}]*var\((--kx-[a-z-]+)\)/g)].map((m) => m[1]!);
    expect(lines.filter((t) => !covered.has(t))).toEqual([]);
  });
  it('the sheet declares no literal colour outside the tokens', () => {
    const structure = SITE_STRUCTURE_CSS;
    expect(structure).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
  });
});
