import { FONT_PAIRS, PALETTES, RADII, TEMPLATES, onColor, type Radius, type TemplateLayout } from '@kiorly/provider-sites-site-model';

/**
 * The provider's look, as CSS the renderer owns. Nothing from a snapshot is ever written into CSS: the snapshot carries catalogue ids, the page carries
 * `data-kx-*` attributes on `<html>` (escaped values from a closed set), and this sheet, identical for every site, holds one rule block per catalogue entry.
 * That keeps the single content-hashed stylesheet (immutable cache, `style-src 'self'`, no inline style) and gives every site its own look.
 * The only literal colours and font names in the whole stylesheet live here, and each colour comes from the approved catalogue (theme-css.test.ts proves it).
 */
export const FONT_STACKS: Readonly<Record<string, string>> = {
  'fp-system-v1': 'system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif',
  'fp-humanist-v1': 'Seravek,"Gill Sans Nova",Ubuntu,Calibri,"DejaVu Sans","Segoe UI",system-ui,sans-serif',
  'fp-modern-v1': 'Inter,Roboto,"Helvetica Neue",Arial,system-ui,sans-serif',
};
const RADIUS: Readonly<Record<Radius, string>> = { NONE: '0', SM: '4px', MD: '8px', LG: '16px' };

/** Structure per template layout. Logical properties only (RTL needs no second sheet). `classic` is the base structure and needs no rule. */
const LAYOUT_RULES: Readonly<Record<TemplateLayout, string>> = {
  classic: '',
  calm: 'html[data-kx-template="calm"] .kx-header,html[data-kx-template="calm"] .kx-main,html[data-kx-template="calm"] .kx-footer{max-inline-size:40rem}html[data-kx-template="calm"] .kx-main{line-height:1.8;padding-block:var(--kx-space-8)}html[data-kx-template="calm"] .kx-header{text-align:center}html[data-kx-template="calm"] .kx-nav ul{justify-content:center}',
  center: 'html[data-kx-template="center"] .kx-header,html[data-kx-template="center"] .kx-main,html[data-kx-template="center"] .kx-footer{max-inline-size:64rem}html[data-kx-template="center"] .kx-nav ul{border-block-start:1px solid var(--kx-border);padding-block-start:var(--kx-space-3)}',
};

export function buildThemeCss(): string {
  const out: string[] = [];
  for (const p of PALETTES) {
    const sel = `html[data-kx-palette="${p.id}"]`;
    out.push(`${sel}{--kx-bg:${p.surface};--kx-text:${p.text};--kx-primary:${p.primary};--kx-primary-hover:${p.primary};--kx-on-primary:${onColor(p.primary)};--kx-focus:${p.primary}}`);
    out.push(`${sel} .kx-header{border-block-end:3px solid ${p.accent}}`);
  }
  for (const f of FONT_PAIRS) out.push(`html[data-kx-font="${f.id}"]{--kx-font:${FONT_STACKS[f.id]}}`);
  for (const r of RADII) out.push(`html[data-kx-radius="${r}"]{--kx-radius-sm:${RADIUS[r]}}`);
  for (const layout of new Set(TEMPLATES.map((t) => t.layout))) if (LAYOUT_RULES[layout]) out.push(LAYOUT_RULES[layout]);
  return out.join('');
}
export const THEME_CSS = buildThemeCss();
