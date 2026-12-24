import { REVOCATION_PROPAGATION_MS, NORMAL_PROPAGATION_MS } from './targets.js';

/**
 * Revocation and invalidation event contract, version 1. Payloads carry opaque public handles and hosts only: no content, no patient data,
 * no internal ids. Every type below except an entitlement grant is a REVOCATION: it must reach every serving node within 10 s.
 */
export const REVOCATION_SCHEMA_VERSION = 1;

export const REVOCATION_TYPES = [
  'site.suspended',
  'site.unpublished',
  'site.deleted',
  'media.consent.withdrawn',
  'domain.reassigned',
  'site.emergency_takedown',
  'entitlement.changed',
] as const;
export type RevocationType = (typeof REVOCATION_TYPES)[number];

export type ReasonCode = 'POLICY' | 'OWNER_REQUEST' | 'NON_PAYMENT' | 'ABUSE' | 'LEGAL' | 'SECURITY' | 'OTHER';
const REASONS: readonly string[] = ['POLICY', 'OWNER_REQUEST', 'NON_PAYMENT', 'ABUSE', 'LEGAL', 'SECURITY', 'OTHER'];

interface Base<T extends RevocationType> {
  schemaVersion: typeof REVOCATION_SCHEMA_VERSION;
  /** Opaque event handle, used for dedupe by the inbox. */
  eventRef: string;
  type: T;
  /** Public handle of the affected site (the `publicRef` of its snapshots). */
  siteRef: string;
  occurredAt: string;
}
/**
 * `upToVersion` (optional, additive within event schema 1): the revocation covers publication versions 1..upToVersion only, so a deliberate later publication
 * (a resumed or republished site) serves again. Absent means ALL versions, forever (the original meaning; every event filed before this field existed).
 * Only the two reversible site-level events carry it; deletion, emergency takedown and every other type are never scoped.
 */
export type SiteSuspended = Base<'site.suspended'> & { reason: ReasonCode; upToVersion?: number };
export type SiteUnpublished = Base<'site.unpublished'> & { upToVersion?: number };
export type SiteDeleted = Base<'site.deleted'>;
export type MediaConsentWithdrawn = Base<'media.consent.withdrawn'> & { mediaHandle: string };
/** The host now belongs to another site (or to nobody). `siteRef` is the PREVIOUS owner; content of the previous owner must stop at once. */
export type DomainReassigned = Base<'domain.reassigned'> & { host: string; bindingEpoch: number };
export type EmergencyTakedown = Base<'site.emergency_takedown'> & { reason: ReasonCode };
export type EntitlementChanged = Base<'entitlement.changed'> & { state: 'ACTIVE' | 'LAPSED' | 'SUSPENDED' };

export type RevocationEvent = SiteSuspended | SiteUnpublished | SiteDeleted | MediaConsentWithdrawn | DomainReassigned | EmergencyTakedown | EntitlementChanged;

/** A revocation takes content away. An entitlement returning to ACTIVE gives content back, which is ordinary 60 s propagation. */
export function isRevocation(e: RevocationEvent): boolean {
  return e.type !== 'entitlement.changed' || e.state !== 'ACTIVE';
}

export function propagationDeadlineMs(e: RevocationEvent): number {
  return isRevocation(e) ? REVOCATION_PROPAGATION_MS : NORMAL_PROPAGATION_MS;
}

const REF = /^pub_[a-z0-9]{8,32}$/;
const EVT = /^evt_[a-z0-9]{8,40}$/;
const MEDIA = /^med_[a-z0-9]{8,32}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const COMMON = ['schemaVersion', 'eventRef', 'type', 'siteRef', 'occurredAt'];
const EXTRA: Record<RevocationType, string[]> = {
  'site.suspended': ['reason', 'upToVersion'],
  'site.unpublished': ['upToVersion'],
  'site.deleted': [],
  'media.consent.withdrawn': ['mediaHandle'],
  'domain.reassigned': ['host', 'bindingEpoch'],
  'site.emergency_takedown': ['reason'],
  'entitlement.changed': ['state'],
};

export function validateRevocationEvent(input: unknown): { ok: true; value: RevocationEvent } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['$: object required'] };
  const o = input as Record<string, unknown>;
  const type = o['type'];
  if (typeof type !== 'string' || !(REVOCATION_TYPES as readonly string[]).includes(type)) return { ok: false, errors: ['$.type: unknown event type'] };
  const allowed = [...COMMON, ...EXTRA[type as RevocationType]];
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`$.${k}: unknown field (payload carries handles only)`);
  if (o['schemaVersion'] !== REVOCATION_SCHEMA_VERSION) errors.push('$.schemaVersion: unsupported');
  if (typeof o['eventRef'] !== 'string' || !EVT.test(o['eventRef'])) errors.push('$.eventRef: evt_ handle required');
  if (typeof o['siteRef'] !== 'string' || !REF.test(o['siteRef'])) errors.push('$.siteRef: pub_ handle required');
  if (typeof o['occurredAt'] !== 'string' || !ISO.test(o['occurredAt'])) errors.push('$.occurredAt: UTC ISO timestamp required');
  if (EXTRA[type as RevocationType].includes('reason') && !(typeof o['reason'] === 'string' && REASONS.includes(o['reason']))) errors.push('$.reason: known reason code required');
  if (Object.hasOwn(o, 'upToVersion') && !(typeof o['upToVersion'] === 'number' && Number.isSafeInteger(o['upToVersion']) && o['upToVersion'] >= 1)) errors.push('$.upToVersion: integer >= 1');
  if (type === 'media.consent.withdrawn' && !(typeof o['mediaHandle'] === 'string' && MEDIA.test(o['mediaHandle']))) errors.push('$.mediaHandle: med_ handle required');
  if (type === 'domain.reassigned') {
    if (!(typeof o['host'] === 'string' && HOST.test(o['host']))) errors.push('$.host: lowercase host required');
    if (!Number.isInteger(o['bindingEpoch']) || (o['bindingEpoch'] as number) < 1) errors.push('$.bindingEpoch: integer >= 1');
  }
  if (type === 'entitlement.changed' && !['ACTIVE', 'LAPSED', 'SUSPENDED'].includes(o['state'] as string)) errors.push('$.state: ACTIVE, LAPSED or SUSPENDED');
  return errors.length ? { ok: false, errors } : { ok: true, value: input as RevocationEvent };
}

/** Time from the event to the moment a node applied it. NaN, negative or missing values never count as compliant. */
export function propagationCompliant(e: RevocationEvent, appliedAtMs: number): boolean {
  const occurred = Date.parse(e.occurredAt);
  if (!Number.isFinite(occurred) || !Number.isFinite(appliedAtMs)) return false;
  const elapsed = appliedAtMs - occurred;
  return elapsed >= 0 && elapsed <= propagationDeadlineMs(e);
}

/**
 * Does a site-level event cover this publication version? Fail closed: no `upToVersion`, a malformed one, or a version that is not a positive integer all mean "covered".
 * Only `site.suspended` and `site.unpublished` can be scoped; every other site-level type covers every version.
 */
export function revocationCoversVersion(e: RevocationEvent, publicationVersion: number): boolean {
  if (e.type !== 'site.suspended' && e.type !== 'site.unpublished') return true;
  const u: unknown = e.upToVersion;
  if (u === undefined) return true;
  if (typeof u !== 'number' || !Number.isSafeInteger(u) || u < 1) return true;
  if (!Number.isSafeInteger(publicationVersion) || publicationVersion < 1) return true;
  return publicationVersion <= u;
}
