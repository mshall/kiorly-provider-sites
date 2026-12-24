/**
 * Business details of a published site (name and address, phone, opening hours): the ONLY source of what the renderer shows in the contact section AND of what it
 * writes into the page's schema.org JSON-LD, so the two can never disagree. A field that is not here is neither shown nor emitted.
 * Public contact data by design: the owner declared it for publication (the hygiene linter takes it as `declaredContact`).
 */
export const BUSINESS_VERTICALS = ['DOCTOR', 'CLINIC', 'DENTAL', 'PHARMACY', 'LAB', 'RADIOLOGY', 'NURSING'] as const;
export type BusinessVertical = (typeof BUSINESS_VERTICALS)[number];
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface SnapshotAddress { street?: string; city?: string; region?: string; postalCode?: string; /** ISO 3166-1 alpha-2, upper case. */ country?: string }
/** `opens` and `closes` are 24 h `HH:MM` on the same day; `closes` is after `opens` (an overnight span is two entries). */
export interface SnapshotOpeningHours { days: Weekday[]; opens: string; closes: string }
export interface SnapshotBusiness {
  vertical: BusinessVertical;
  telephone?: string;
  address?: SnapshotAddress;
  openingHours?: SnapshotOpeningHours[];
}

export const BUSINESS_KEYS = ['vertical', 'telephone', 'address', 'openingHours'] as const;
export const ADDRESS_KEYS = ['street', 'city', 'region', 'postalCode', 'country'] as const;
export const HOURS_KEYS = ['days', 'opens', 'closes'] as const;
const PHONE = /^\+?[0-9 ()-]{6,20}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const short = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

export function validateBusiness(b: unknown, path = '$.business'): string[] {
  if (!isObj(b)) return [`${path}: object required`];
  const errors: string[] = [];
  for (const k of Object.keys(b)) if (!(BUSINESS_KEYS as readonly string[]).includes(k)) errors.push(`${path}.${k}: unknown field (closed schema)`);
  if (typeof b['vertical'] !== 'string' || !(BUSINESS_VERTICALS as readonly string[]).includes(b['vertical'])) errors.push(`${path}.vertical: one of ${BUSINESS_VERTICALS.join(', ')}`);
  if (b['telephone'] !== undefined && (typeof b['telephone'] !== 'string' || !PHONE.test(b['telephone']))) errors.push(`${path}.telephone: 6 to 20 digits, spaces, brackets, hyphens, optional leading +`);
  const a = b['address'];
  if (a !== undefined) {
    if (!isObj(a)) errors.push(`${path}.address: object required`);
    else {
      for (const k of Object.keys(a)) if (!(ADDRESS_KEYS as readonly string[]).includes(k)) errors.push(`${path}.address.${k}: unknown field (closed schema)`);
      for (const k of ['street', 'city', 'region'] as const) if (a[k] !== undefined && !short(a[k], 200)) errors.push(`${path}.address.${k}: non-empty string up to 200`);
      if (a['postalCode'] !== undefined && !short(a['postalCode'], 20)) errors.push(`${path}.address.postalCode: non-empty string up to 20`);
      if (a['country'] !== undefined && (typeof a['country'] !== 'string' || !/^[A-Z]{2}$/.test(a['country']))) errors.push(`${path}.address.country: ISO 3166-1 alpha-2, upper case`);
      if (!ADDRESS_KEYS.some((k) => a[k] !== undefined)) errors.push(`${path}.address: at least one field`);
    }
  }
  const h = b['openingHours'];
  if (h !== undefined) {
    if (!Array.isArray(h) || h.length === 0 || h.length > 14) errors.push(`${path}.openingHours: 1 to 14 entries`);
    else h.forEach((e, i) => {
      const p = `${path}.openingHours[${i}]`;
      if (!isObj(e)) { errors.push(`${p}: object required`); return; }
      for (const k of Object.keys(e)) if (!(HOURS_KEYS as readonly string[]).includes(k)) errors.push(`${p}.${k}: unknown field (closed schema)`);
      const d = e['days'];
      if (!Array.isArray(d) || d.length === 0 || d.length > 7 || !d.every((x) => (WEEKDAYS as readonly unknown[]).includes(x)) || new Set(d).size !== d.length) errors.push(`${p}.days: 1 to 7 distinct weekday names (Monday..Sunday)`);
      const [o, c] = [e['opens'], e['closes']];
      if (typeof o !== 'string' || !TIME.test(o)) errors.push(`${p}.opens: HH:MM`);
      if (typeof c !== 'string' || !TIME.test(c)) errors.push(`${p}.closes: HH:MM`);
      if (typeof o === 'string' && typeof c === 'string' && TIME.test(o) && TIME.test(c) && c <= o) errors.push(`${p}.closes: must be after opens (an overnight span is two entries)`);
    });
  }
  if (b['telephone'] === undefined && a === undefined && h === undefined) errors.push(`${path}: at least one of telephone, address, openingHours`);
  return errors;
}
