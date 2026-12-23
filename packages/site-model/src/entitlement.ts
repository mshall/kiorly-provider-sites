/**
 * Entitlement and SKU contract (capability only). Provider Sites reads entitlements; billing and plan truth stay in Provider Services
 * and Kiorly Pay. This contract has no price, no currency, no activation or checkout field: a standalone Kiorly Websites SKU is a
 * named capability set that can be granted without a Business management subscription, and the reverse.
 */
export const ENTITLEMENT_SCHEMA_VERSION = 1;

export const SITE_CAPABILITIES = ['site.basic', 'site.custom_domain', 'site.multilingual', 'site.analytics', 'site.extra_pages'] as const;
export type SiteCapability = (typeof SITE_CAPABILITIES)[number];

export const ENTITLEMENT_SOURCES = ['business_management', 'standalone', 'bundle'] as const;
export type EntitlementSource = (typeof ENTITLEMENT_SOURCES)[number];

export const ENTITLEMENT_STATES = ['ACTIVE', 'LAPSED', 'SUSPENDED'] as const;
export type EntitlementState = (typeof ENTITLEMENT_STATES)[number];

export const STANDALONE_SKU_KEY = 'sku.provider_sites.standalone';

export interface SkuDefinition {
  schemaVersion: typeof ENTITLEMENT_SCHEMA_VERSION;
  skuKey: typeof STANDALONE_SKU_KEY;
  source: 'standalone';
  capabilities: SiteCapability[];
}

export interface EntitlementGrant {
  capability: SiteCapability;
  source: EntitlementSource;
  state: EntitlementState;
  /** Absent = no expiry. A grant past `validUntil` is not active. */
  validUntil?: string;
}

/** `entitlement-view` v1: the read view Provider Sites receives per organization. */
export interface EntitlementView {
  schemaVersion: typeof ENTITLEMENT_SCHEMA_VERSION;
  organizationRef: string;
  grants: EntitlementGrant[];
}

/** Anything that would turn the capability contract into a commercial or activation contract is rejected, wherever it appears. */
const COMMERCIAL_KEY = /price|pricing|amount|currency|cost|fee|billing|invoice|checkout|payment|discount|trial|activate|activation|activated|subscribe|purchase/i;

function commercialKeys(v: unknown, path: string, depth = 0): string[] {
  if (depth > 16 || v === null || typeof v !== 'object') return [];
  const out: string[] = [];
  if (Array.isArray(v)) return v.flatMap((x, i) => commercialKeys(x, `${path}[${i}]`, depth + 1));
  for (const [k, x] of Object.entries(v)) {
    if (COMMERCIAL_KEY.test(k)) out.push(`${path}.${k}: commercial or activation field not allowed (capability contract only)`);
    out.push(...commercialKeys(x, `${path}.${k}`, depth + 1));
  }
  return out;
}

const has = <T extends readonly string[]>(list: T, v: unknown): v is T[number] => typeof v === 'string' && (list as readonly string[]).includes(v);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateSku(input: unknown): { ok: true; value: SkuDefinition } | { ok: false; errors: string[] } {
  if (!isObj(input)) return { ok: false, errors: ['$: object required'] };
  const errors = commercialKeys(input, '$');
  for (const k of Object.keys(input)) if (!['schemaVersion', 'skuKey', 'source', 'capabilities'].includes(k) && !COMMERCIAL_KEY.test(k)) errors.push(`$.${k}: unknown field`);
  if (input['schemaVersion'] !== ENTITLEMENT_SCHEMA_VERSION) errors.push('$.schemaVersion: unsupported');
  if (input['skuKey'] !== STANDALONE_SKU_KEY) errors.push('$.skuKey: unknown SKU');
  if (input['source'] !== 'standalone') errors.push('$.source: must be standalone');
  const caps = input['capabilities'];
  if (!Array.isArray(caps) || caps.length === 0 || !caps.every((c) => has(SITE_CAPABILITIES, c)) || new Set(caps).size !== caps.length) errors.push('$.capabilities: non-empty unique list of known site.* capabilities');
  else if (!caps.includes('site.basic')) errors.push('$.capabilities: site.basic is required in every SKU');
  return errors.length ? { ok: false, errors } : { ok: true, value: input as unknown as SkuDefinition };
}

export function validateEntitlementView(input: unknown): { ok: true; value: EntitlementView } | { ok: false; errors: string[] } {
  if (!isObj(input)) return { ok: false, errors: ['$: object required'] };
  const errors = commercialKeys(input, '$');
  for (const k of Object.keys(input)) if (!['schemaVersion', 'organizationRef', 'grants'].includes(k) && !COMMERCIAL_KEY.test(k)) errors.push(`$.${k}: unknown field`);
  if (input['schemaVersion'] !== ENTITLEMENT_SCHEMA_VERSION) errors.push('$.schemaVersion: unsupported');
  if (typeof input['organizationRef'] !== 'string' || input['organizationRef'].length === 0 || input['organizationRef'].length > 128) errors.push('$.organizationRef: required string');
  if (!Array.isArray(input['grants'])) errors.push('$.grants: array required');
  else input['grants'].forEach((g, i) => {
    const p = `$.grants[${i}]`;
    if (!isObj(g)) { errors.push(`${p}: object required`); return; }
    for (const k of Object.keys(g)) if (!['capability', 'source', 'state', 'validUntil'].includes(k) && !COMMERCIAL_KEY.test(k)) errors.push(`${p}.${k}: unknown field`);
    if (!has(SITE_CAPABILITIES, g['capability'])) errors.push(`${p}.capability: unknown capability`);
    if (!has(ENTITLEMENT_SOURCES, g['source'])) errors.push(`${p}.source: unknown source`);
    if (!has(ENTITLEMENT_STATES, g['state'])) errors.push(`${p}.state: unknown state`);
    if (g['validUntil'] !== undefined && (typeof g['validUntil'] !== 'string' || Number.isNaN(Date.parse(g['validUntil'])))) errors.push(`${p}.validUntil: ISO timestamp`);
  });
  return errors.length ? { ok: false, errors } : { ok: true, value: input as unknown as EntitlementView };
}

/**
 * Capabilities a view grants at `nowMs`. Fails closed: an invalid view grants nothing; a grant is active only when its state is ACTIVE and
 * it has not expired. The source does not matter for the answer (standalone works without business_management, and the reverse), so Sites
 * can be sold on its own; the source is reported only for reconciliation.
 */
export function resolveCapabilities(view: unknown, nowMs: number): Set<SiteCapability> {
  const r = validateEntitlementView(view);
  const out = new Set<SiteCapability>();
  if (!r.ok || !Number.isFinite(nowMs)) return out;
  for (const g of r.value.grants) {
    if (g.state !== 'ACTIVE') continue;
    if (g.validUntil !== undefined && Date.parse(g.validUntil) <= nowMs) continue;
    out.add(g.capability);
  }
  // site.basic is the base of every other capability: without it nothing is served.
  return out.has('site.basic') ? out : new Set();
}
