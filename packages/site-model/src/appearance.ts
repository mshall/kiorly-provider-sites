/**
 * Appearance catalogue v1: the ONLY templates, palettes, font pairs and corner radii a published site may use.
 * It is the contract between the editor/publisher (which writes the ids into a snapshot) and the public renderer (which paints them), so a choice the provider
 * made can never reach the page as free text: `theme` in a snapshot holds catalogue ids and nothing else, and the renderer maps each id to CSS it owns.
 *
 * Ids and values mirror the Provider Services catalogue (`appearance-catalog.ts`, V6-C) at the time of writing. Provider Services adopts this module by pinned
 * version in a follow-up (REQUEST in the mailbox) and then deletes its copy; until then `appearance.test.ts` pins every id, colour and the contrast rules here.
 * Custom (free-form) palettes are NOT in v1: they need a per-site stylesheet and are an open decision (docs/RENDERER.md).
 */
export const APPEARANCE_CATALOG_VERSION = 1;

export const PRODUCT_KEYS = ['CLINIC', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING'] as const;
export type ProductKey = (typeof PRODUCT_KEYS)[number];
export type TemplateLayout = 'classic' | 'calm' | 'center';

export interface TemplateDef { id: string; label: string; layout: TemplateLayout; products: readonly ProductKey[] | 'ALL' }
const perProduct = (p: ProductKey): TemplateDef[] => {
  const k = p.toLowerCase();
  const name = `${p.charAt(0)}${p.slice(1).toLowerCase()}`;
  return [
    { id: `tpl-${k}-v1`, label: `${name} classic`, layout: 'classic', products: [p] },
    { id: `tpl-${k}-calm-v1`, label: `${name} calm`, layout: 'calm', products: [p] },
  ];
};
export const TEMPLATES: readonly TemplateDef[] = [
  ...PRODUCT_KEYS.flatMap(perProduct),
  { id: 'tpl-center-v1', label: 'Multi-service center', layout: 'center', products: 'ALL' },
];

export interface PaletteDef { id: string; label: string; primary: string; accent: string; surface: string; text: string }
export const PALETTES: readonly PaletteDef[] = [
  { id: 'pal-ocean', label: 'Ocean', primary: '#1D4ED8', accent: '#0F766E', surface: '#FFFFFF', text: '#0F172A' },
  { id: 'pal-forest', label: 'Forest', primary: '#166534', accent: '#B45309', surface: '#FFFFFF', text: '#14201A' },
  { id: 'pal-plum', label: 'Plum', primary: '#6B21A8', accent: '#BE123C', surface: '#FFFFFF', text: '#1E1B2E' },
  { id: 'pal-slate', label: 'Slate', primary: '#334155', accent: '#0369A1', surface: '#F8FAFC', text: '#0F172A' },
  { id: 'pal-sand', label: 'Sand', primary: '#9A3412', accent: '#1D4ED8', surface: '#FFFBEB', text: '#292524' },
  { id: 'pal-night', label: 'Night', primary: '#93C5FD', accent: '#5EEAD4', surface: '#0F172A', text: '#F1F5F9' },
];

/** `arabic`: the pair has an Arabic-capable face, so it may be used on an Arabic site. The renderer paints local font stacks only (no font file is loaded). */
export interface FontPairDef { id: string; label: string; arabic: boolean }
export const FONT_PAIRS: readonly FontPairDef[] = [
  { id: 'fp-system-v1', label: 'System', arabic: true },
  { id: 'fp-humanist-v1', label: 'Humanist', arabic: true },
  { id: 'fp-modern-v1', label: 'Modern', arabic: false },
];
export const RADII = ['NONE', 'SM', 'MD', 'LG'] as const;
export type Radius = (typeof RADII)[number];

/** The theme of a published snapshot: catalogue ids only. (Key names avoid the `...Id` suffix on purpose: the snapshot forbids internal-id field names.) */
export interface SnapshotTheme { template: string; palette: string; fontPair: string; radius: Radius }
export const THEME_KEYS = ['template', 'palette', 'fontPair', 'radius'] as const;

export const templateById = (id: string): TemplateDef | undefined => TEMPLATES.find((t) => t.id === id);
export const paletteById = (id: string): PaletteDef | undefined => PALETTES.find((p) => p.id === id);
export const fontPairById = (id: string): FontPairDef | undefined => FONT_PAIRS.find((f) => f.id === id);

const channel = (h: string, i: number): number => { const v = parseInt(h.slice(i, i + 2), 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = (h: string): number => 0.2126 * channel(h, 1) + 0.7152 * channel(h, 3) + 0.0722 * channel(h, 5);
/** WCAG 2.x contrast ratio of two `#RRGGBB` colours. */
export function contrastRatio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** Text colour for a button on `bg`: black or white, whichever is stronger. */
export const onColor = (bg: string): '#000000' | '#FFFFFF' => (contrastRatio(bg, '#000000') >= contrastRatio(bg, '#FFFFFF') ? '#000000' : '#FFFFFF');

/** Errors (path: message) for a `theme` value; `locale` is the snapshot locale, used for the Arabic rule. Empty when the theme is acceptable. */
export function validateTheme(theme: unknown, locale: unknown, path = '$.theme'): string[] {
  const errors: string[] = [];
  if (theme === null || typeof theme !== 'object' || Array.isArray(theme)) return [`${path}: object required`];
  const t = theme as Record<string, unknown>;
  for (const k of Object.keys(t)) if (!(THEME_KEYS as readonly string[]).includes(k)) errors.push(`${path}.${k}: unknown field (closed schema)`);
  const tpl = typeof t['template'] === 'string' ? templateById(t['template']) : undefined;
  if (!tpl) errors.push(`${path}.template: not an approved template`);
  if (typeof t['palette'] !== 'string' || !paletteById(t['palette'])) errors.push(`${path}.palette: not an approved palette`);
  const fp = typeof t['fontPair'] === 'string' ? fontPairById(t['fontPair']) : undefined;
  if (!fp) errors.push(`${path}.fontPair: not an approved font pair`);
  else if (typeof locale === 'string' && /^ar(-|$)/i.test(locale) && !fp.arabic) errors.push(`${path}.fontPair: lacks Arabic, not allowed on an Arabic site`);
  if (!(RADII as readonly unknown[]).includes(t['radius'])) errors.push(`${path}.radius: one of ${RADII.join(', ')}`);
  return errors;
}
