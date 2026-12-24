import type { BusinessVertical, PublishedSnapshot, SnapshotBusiness, Weekday } from '@kiorly/provider-sites-site-model';
import { WEEKDAYS } from '@kiorly/provider-sites-site-model';
import { escapeHtml } from './escape.js';
import type { ShellStrings } from './strings.js';

/** schema.org type per vertical (the same mapping Provider Services uses for its SEO layer). */
const SCHEMA_TYPE: Readonly<Record<BusinessVertical, string>> = { DOCTOR: 'Physician', CLINIC: 'MedicalClinic', DENTAL: 'Dentist', PHARMACY: 'Pharmacy', LAB: 'DiagnosticLab', RADIOLOGY: 'MedicalClinic', NURSING: 'MedicalBusiness' };

/** Locale that Intl accepts; anything it rejects falls back to English (names of weekdays and countries only). */
function intlLocale(locale: string): string {
  try { return Intl.DateTimeFormat.supportedLocalesOf([locale]).length ? locale : 'en'; } catch { return 'en'; }
}
export function weekdayName(day: Weekday, locale: string): string {
  const i = WEEKDAYS.indexOf(day); // 2024-01-01 is a Monday
  return new Intl.DateTimeFormat(intlLocale(locale), { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + i)));
}
export function countryName(code: string, locale: string): string {
  try { return new Intl.DisplayNames([intlLocale(locale)], { type: 'region' }).of(code) ?? code; } catch { return code; }
}
const listOf = (items: string[], locale: string): string => {
  try { return new Intl.ListFormat(intlLocale(locale), { style: 'long', type: 'conjunction' }).format(items); } catch { return items.join(', '); }
};

/** Address lines as shown. The same strings feed the page; JSON-LD takes the parts they were made from. */
export function addressLines(a: NonNullable<SnapshotBusiness['address']>, locale: string): string[] {
  const cityLine = [[a.city, a.region].filter(Boolean).join(', '), a.postalCode].filter(Boolean).join(' ');
  return [a.street, cityLine, a.country ? countryName(a.country, locale) : undefined].filter((x): x is string => !!x);
}
const telHref = (t: string): string => `tel:${t.replace(/[^\d+]/g, '')}`;

/** The contact section: heading, address, phone link, opening hours. Null when the snapshot declares no business details. */
export function renderDetails(snapshot: PublishedSnapshot, words: ShellStrings): string | null {
  const b = snapshot.business;
  if (!b) return null;
  const parts: string[] = [`<h2 id="kx-details-h">${escapeHtml(words.contactAndHours)}</h2>`];
  if (b.address) parts.push(`<address class="kx-address">${addressLines(b.address, snapshot.locale).map((l) => `<span>${escapeHtml(l)}</span>`).join('')}</address>`);
  if (b.telephone) parts.push(`<p class="kx-phone"><a href="${escapeHtml(telHref(b.telephone))}"><bdi dir="ltr">${escapeHtml(b.telephone)}</bdi></a></p>`);
  if (b.openingHours) {
    parts.push(`<h3 id="kx-hours-h">${escapeHtml(words.openingHours)}</h3><dl class="kx-hours" aria-labelledby="kx-hours-h">${b.openingHours.map((h) => `<div><dt>${escapeHtml(listOf(h.days.map((d) => weekdayName(d, snapshot.locale)), snapshot.locale))}</dt><dd><bdi dir="ltr">${escapeHtml(h.opens)}</bdi> – <bdi dir="ltr">${escapeHtml(h.closes)}</bdi></dd></div>`).join('')}</dl>`);
  }
  return `<section class="kx-details" aria-labelledby="kx-details-h">${parts.join('')}</section>`;
}

/** JSON inside a script element: nothing in it may end the element or open a comment. */
export const safeJson = (v: unknown): string => JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const drop = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0))) as T;

/**
 * schema.org entity of the page, derived ONLY from fields the page also shows: name (site header), telephone, address, opening hours (contact section).
 * `url`, `inLanguage` and the ids identify the page itself. No description, image, geo, price range or sameAs: none of them is displayed, so none is emitted.
 */
export function structuredData(snapshot: PublishedSnapshot): Record<string, unknown> {
  const b = snapshot.business;
  const origin = `https://${snapshot.canonicalHost}`;
  return drop({
    '@context': 'https://schema.org',
    '@type': b ? SCHEMA_TYPE[b.vertical] : 'Organization',
    '@id': `${origin}/#organization`,
    name: snapshot.title,
    url: `${origin}/`,
    inLanguage: snapshot.locale,
    telephone: b?.telephone,
    address: b?.address ? drop({ '@type': 'PostalAddress', streetAddress: b.address.street, addressLocality: b.address.city, addressRegion: b.address.region, postalCode: b.address.postalCode, addressCountry: b.address.country }) : undefined,
    openingHoursSpecification: b?.openingHours?.map((h) => ({ '@type': 'OpeningHoursSpecification', dayOfWeek: h.days, opens: h.opens, closes: h.closes })),
  });
}
