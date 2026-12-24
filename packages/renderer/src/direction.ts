export type TextDirection = 'ltr' | 'rtl';

/** Extension point: per-call overrides, no global state. Primary language subtags (`ar`, `he`) or full tags (`ar-Latn`); matched case-insensitively. */
export interface DirectionOverrides {
  rtl?: readonly string[];
  ltr?: readonly string[];
}

/** Scripts written right to left (ISO 15924). Used only when the runtime cannot tell. */
const RTL_SCRIPTS = new Set(['arab', 'hebr', 'thaa', 'syrc', 'nkoo', 'adlm', 'rohg', 'mand', 'samr']);
/** Fallback for runtimes without `Intl.Locale#getTextInfo`; the runtime answer wins when present, so a new language needs no code change. */
const RTL_LANGUAGES_FALLBACK = new Set(['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'ku-arab']);

interface LocaleWithTextInfo extends Intl.Locale {
  getTextInfo?: () => { direction?: string };
  textInfo?: { direction?: string };
}

/**
 * Text direction for a BCP 47 locale, taken from the site snapshot (`snapshot.locale`), never from the request.
 * Order: explicit override (ltr first, then rtl), then the runtime's own locale data, then the script subtag, then the fallback language set.
 * Anything unknown or malformed is `ltr`. Adding a language: nothing to do when the runtime knows it; otherwise pass `overrides.rtl`.
 */
export function directionOf(locale: string, overrides: DirectionOverrides = {}): TextDirection {
  const tag = locale.trim().toLowerCase();
  const matches = (list: readonly string[] | undefined): boolean =>
    (list ?? []).some((e) => { const x = e.trim().toLowerCase(); return tag === x || tag.startsWith(`${x}-`); });
  if (matches(overrides.ltr)) return 'ltr';
  if (matches(overrides.rtl)) return 'rtl';
  let loc: LocaleWithTextInfo;
  try { loc = new Intl.Locale(locale) as LocaleWithTextInfo; } catch { return 'ltr'; }
  const info = typeof loc.getTextInfo === 'function' ? loc.getTextInfo() : loc.textInfo;
  if (info?.direction === 'rtl' || info?.direction === 'ltr') return info.direction;
  if (loc.script) return RTL_SCRIPTS.has(loc.script.toLowerCase()) ? 'rtl' : 'ltr';
  return RTL_LANGUAGES_FALLBACK.has(loc.language.toLowerCase()) ? 'rtl' : 'ltr';
}
