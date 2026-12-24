/** Chrome wording of the page shell (skip link, landmark labels). Content words come from the snapshot. fr and es are a follow-up and fall back to English. */
export interface ShellStrings {
  skipToContent: string;
  siteNavigation: string;
}

const TABLES: Readonly<Record<string, ShellStrings>> = {
  en: { skipToContent: 'Skip to main content', siteNavigation: 'Site pages' },
  ar: { skipToContent: 'انتقل إلى المحتوى الرئيسي', siteNavigation: 'صفحات الموقع' },
};

/** Extension point: add a table above (or pass `RenderOptions.strings`). Lookup uses the primary language subtag; unknown languages fall back to English. */
export function shellStrings(locale: string): ShellStrings {
  const lang = locale.trim().toLowerCase().split('-')[0] ?? 'en';
  return TABLES[lang] ?? TABLES.en!;
}
