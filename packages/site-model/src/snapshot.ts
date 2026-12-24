import { contentHash, type Json } from './canonical.js';
import { scanForbidden } from './forbidden.js';
import { validateTheme, type SnapshotTheme } from './appearance.js';
import { validateBusiness, type SnapshotBusiness } from './business.js';

/** Published-snapshot contract, version 1. A snapshot is the public projection of a site: immutable, versioned, content-addressed. */
export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SNAPSHOT_KIND = 'kiorly.provider-site.snapshot';

export type SnapshotBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'text'; text: string }
  | { type: 'hours'; lines: string[] }
  | { type: 'cta'; label: string; href: string }
  /** `mediaHandle` is an opaque public handle; `consent` is the consent state when the snapshot was sealed. Only GRANTED media may be sealed. */
  | { type: 'image'; mediaHandle: string; src: string; alt: string; consent: 'GRANTED' };

export interface SnapshotPage {
  path: string;
  title: string;
  description?: string;
  blocks: SnapshotBlock[];
}

export interface PublishedSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  kind: typeof SNAPSHOT_KIND;
  /** Opaque public handle of the site, minted for publication. It is never an organization, branch, user or database id. */
  publicRef: string;
  /** Monotonic publication number; a snapshot of a given (publicRef, publicationVersion, locale) is never rewritten. */
  publicationVersion: number;
  locale: string;
  canonicalHost: string;
  publishedAt: string;
  /** Upper bound of serving without a fresh snapshot. Ordinary content only; a revocation always wins. */
  validUntil: string;
  entitlement: { state: 'ACTIVE'; capabilities: string[] };
  title: string;
  description?: string;
  /** Catalogue ids of the provider's template, palette, font pair and radius (appearance catalogue v1). Absent: the renderer's default look. */
  theme?: SnapshotTheme;
  /** Phone, address and opening hours. The renderer shows exactly these and derives the page's JSON-LD from exactly these. */
  business?: SnapshotBusiness;
  pages: SnapshotPage[];
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const REF = /^pub_[a-z0-9]{8,32}$/;
const MEDIA = /^med_[a-z0-9]{8,32}$/;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PATH = /^\/[A-Za-z0-9\-._~/]*$/;
const CAPABILITY = /^site\.[a-z_]+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const HTTPS = /^https:\/\/[^\s/]+(\/[^\s]*)?$/;

const TOP_KEYS = ['schemaVersion', 'kind', 'publicRef', 'publicationVersion', 'locale', 'canonicalHost', 'publishedAt', 'validUntil', 'entitlement', 'title', 'description', 'theme', 'business', 'pages'];
const PAGE_KEYS = ['path', 'title', 'description', 'blocks'];
const BLOCK_KEYS: Record<string, string[]> = {
  heading: ['type', 'level', 'text'],
  text: ['type', 'text'],
  hours: ['type', 'lines'],
  cta: ['type', 'label', 'href'],
  image: ['type', 'mediaHandle', 'src', 'alt', 'consent'],
};
export const MAX_PAGES = 50;
export const MAX_BLOCKS_PER_PAGE = 200;
export const MAX_TEXT = 20_000;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = MAX_TEXT): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

function closed(o: Record<string, unknown>, allowed: string[], path: string, errors: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`${path}.${k}: unknown field (closed schema)`);
}

function validateBlock(b: unknown, path: string, errors: string[]): void {
  if (!isObj(b) || typeof b['type'] !== 'string' || !(b['type'] in BLOCK_KEYS)) { errors.push(`${path}: unknown block type`); return; }
  const type = b['type'];
  closed(b, BLOCK_KEYS[type] ?? [], path, errors);
  switch (type) {
    case 'heading':
      if (![1, 2, 3].includes(b['level'] as number)) errors.push(`${path}.level: must be 1, 2 or 3`);
      if (!str(b['text'], 300)) errors.push(`${path}.text: required string`);
      break;
    case 'text':
      if (!str(b['text'])) errors.push(`${path}.text: required string`);
      break;
    case 'hours':
      if (!Array.isArray(b['lines']) || b['lines'].length === 0 || b['lines'].length > 14 || !b['lines'].every((l) => str(l, 200))) errors.push(`${path}.lines: 1 to 14 short strings`);
      break;
    case 'cta':
      if (!str(b['label'], 100)) errors.push(`${path}.label: required string`);
      if (typeof b['href'] !== 'string' || !(HTTPS.test(b['href']) || /^\/[A-Za-z0-9\-._~/?=&#]*$/.test(b['href']))) errors.push(`${path}.href: https URL or site path`);
      break;
    case 'image':
      if (typeof b['mediaHandle'] !== 'string' || !MEDIA.test(b['mediaHandle'])) errors.push(`${path}.mediaHandle: opaque media handle required`);
      if (typeof b['src'] !== 'string' || !HTTPS.test(b['src'])) errors.push(`${path}.src: https URL required`);
      if (!str(b['alt'], 300)) errors.push(`${path}.alt: required string`);
      if (b['consent'] !== 'GRANTED') errors.push(`${path}.consent: only GRANTED media may be sealed (fail closed)`);
      break;
  }
}

export function validateSnapshot(input: unknown): ValidationResult<PublishedSnapshot> {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ['$: object required'] };
  // 1. Forbidden data first, so a private field is always reported as such.
  errors.push(...scanForbidden(input));
  // 2. Closed schema.
  closed(input, TOP_KEYS, '$', errors);
  if (input['schemaVersion'] !== SNAPSHOT_SCHEMA_VERSION) errors.push(`$.schemaVersion: unsupported (supported: ${SNAPSHOT_SCHEMA_VERSION})`);
  if (input['kind'] !== SNAPSHOT_KIND) errors.push('$.kind: wrong kind');
  if (typeof input['publicRef'] !== 'string' || !REF.test(input['publicRef'])) errors.push('$.publicRef: opaque public handle required (pub_...)');
  if (!Number.isInteger(input['publicationVersion']) || (input['publicationVersion'] as number) < 1) errors.push('$.publicationVersion: integer >= 1');
  if (typeof input['locale'] !== 'string' || !LOCALE.test(input['locale'])) errors.push('$.locale: BCP 47 tag required');
  if (typeof input['canonicalHost'] !== 'string' || !HOST.test(input['canonicalHost'])) errors.push('$.canonicalHost: lowercase host name required');
  for (const k of ['publishedAt', 'validUntil'] as const) if (typeof input[k] !== 'string' || !ISO.test(input[k] as string)) errors.push(`$.${k}: UTC ISO timestamp required`);
  if (typeof input['publishedAt'] === 'string' && typeof input['validUntil'] === 'string' && ISO.test(input['publishedAt']) && ISO.test(input['validUntil']) && Date.parse(input['validUntil']) <= Date.parse(input['publishedAt'])) errors.push('$.validUntil: must be after publishedAt');
  const ent = input['entitlement'];
  if (!isObj(ent)) errors.push('$.entitlement: object required');
  else {
    closed(ent, ['state', 'capabilities'], '$.entitlement', errors);
    if (ent['state'] !== 'ACTIVE') errors.push('$.entitlement.state: only ACTIVE sites are sealed (fail closed)');
    if (!Array.isArray(ent['capabilities']) || ent['capabilities'].length === 0 || !ent['capabilities'].every((c) => typeof c === 'string' && CAPABILITY.test(c))) errors.push('$.entitlement.capabilities: site.* capability keys required');
  }
  if (!str(input['title'], 300)) errors.push('$.title: required string');
  if (input['description'] !== undefined && !str(input['description'], 1000)) errors.push('$.description: string up to 1000');
  if (input['theme'] !== undefined) errors.push(...validateTheme(input['theme'], input['locale']));
  if (input['business'] !== undefined) errors.push(...validateBusiness(input['business']));
  const pages = input['pages'];
  if (!Array.isArray(pages) || pages.length === 0 || pages.length > MAX_PAGES) errors.push(`$.pages: 1 to ${MAX_PAGES} pages`);
  else {
    const seen = new Set<string>();
    pages.forEach((p, i) => {
      const pp = `$.pages[${i}]`;
      if (!isObj(p)) { errors.push(`${pp}: object required`); return; }
      closed(p, PAGE_KEYS, pp, errors);
      if (typeof p['path'] !== 'string' || !PATH.test(p['path']) || p['path'].includes('..')) errors.push(`${pp}.path: site path required`);
      else if (seen.has(p['path'])) errors.push(`${pp}.path: duplicate`);
      else seen.add(p['path']);
      if (!str(p['title'], 300)) errors.push(`${pp}.title: required string`);
      if (p['description'] !== undefined && !str(p['description'], 1000)) errors.push(`${pp}.description: string up to 1000`);
      if (!Array.isArray(p['blocks']) || p['blocks'].length > MAX_BLOCKS_PER_PAGE) errors.push(`${pp}.blocks: array up to ${MAX_BLOCKS_PER_PAGE}`);
      else p['blocks'].forEach((b, j) => validateBlock(b, `${pp}.blocks[${j}]`, errors));
    });
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: input as unknown as PublishedSnapshot };
}

export interface SealedSnapshot {
  /** `sha256:<hex>` over the canonical JSON of `snapshot`. */
  hash: string;
  /** Object key suffix; versioned and immutable: a new publication gets a new key, an existing key is never overwritten. */
  objectKey: string;
  snapshot: Readonly<PublishedSnapshot>;
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object') { Object.values(v).forEach(deepFreeze); Object.freeze(v); }
  return v;
}

/** Validate, then seal. Throws on any validation error: an invalid or private snapshot can never obtain a hash or an object key. */
export function sealSnapshot(input: unknown): SealedSnapshot {
  const r = validateSnapshot(input);
  if (!r.ok) throw new Error(`snapshot rejected: ${r.errors.join('; ')}`);
  const snapshot = deepFreeze(structuredClone(r.value));
  const hash = contentHash(snapshot as unknown as Json);
  return { hash, objectKey: `sites/${snapshot.publicRef}/v${snapshot.publicationVersion}/${snapshot.locale}.json`, snapshot };
}

/** Re-validates and recomputes the address. A tampered or private-data-carrying object fails. */
export function verifySealed(hash: string, candidate: unknown): boolean {
  const r = validateSnapshot(candidate);
  return r.ok && contentHash(r.value as unknown as Json) === hash;
}
