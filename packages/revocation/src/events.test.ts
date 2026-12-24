import { describe, expect, it } from 'vitest';
import {
  NORMAL_PROPAGATION_MS, REVOCATION_PROPAGATION_MS, isRevocation, propagationCompliant, propagationDeadlineMs, revocationCoversVersion, validateRevocationEvent,
  type RevocationEvent,
} from './index.js';

const base = { schemaVersion: 1, eventRef: 'evt_a1b2c3d4e5', siteRef: 'pub_k3j9x2m1q8', occurredAt: '2026-12-24T10:00:00Z' } as const;
const T0 = Date.parse(base.occurredAt);

export const samples: RevocationEvent[] = [
  { ...base, type: 'site.suspended', reason: 'NON_PAYMENT' },
  { ...base, type: 'site.unpublished' },
  { ...base, type: 'site.deleted' },
  { ...base, type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' },
  { ...base, type: 'domain.reassigned', host: 'sample-clinic.example.com', bindingEpoch: 2 },
  { ...base, type: 'site.emergency_takedown', reason: 'LEGAL' },
  { ...base, type: 'entitlement.changed', state: 'LAPSED' },
];

describe('revocation event contract', () => {
  it.each(samples)('accepts $type', (e) => {
    expect(validateRevocationEvent(e).ok).toBe(true);
  });
  it('covers every required revocation kind', () => {
    expect(samples.map((s) => s.type).sort()).toEqual([
      'domain.reassigned', 'entitlement.changed', 'media.consent.withdrawn', 'site.deleted', 'site.emergency_takedown', 'site.suspended', 'site.unpublished',
    ]);
  });
  it('rejects unknown types, extra fields and malformed handles', () => {
    expect(validateRevocationEvent({ ...base, type: 'site.renamed' }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'site.deleted', content: 'x' }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'site.deleted', patientId: 'x' }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'site.deleted', siteRef: 'org-123' }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'media.consent.withdrawn' }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'domain.reassigned', host: 'Bad Host', bindingEpoch: 0 }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'site.suspended', reason: 'because' }).ok).toBe(false);
    expect(validateRevocationEvent(null).ok).toBe(false);
  });
});

describe('propagation targets as requirements', () => {
  it('every taking-away event has the 10 s deadline', () => {
    for (const e of samples) {
      expect(isRevocation(e)).toBe(true);
      expect(propagationDeadlineMs(e)).toBe(REVOCATION_PROPAGATION_MS);
    }
  });
  it('an entitlement returning to ACTIVE is ordinary content (60 s)', () => {
    const e: RevocationEvent = { ...base, type: 'entitlement.changed', state: 'ACTIVE' };
    expect(isRevocation(e)).toBe(false);
    expect(propagationDeadlineMs(e)).toBe(NORMAL_PROPAGATION_MS);
  });
  it('compliant at the boundary, not one millisecond later', () => {
    const e = samples[0]!;
    expect(propagationCompliant(e, T0 + REVOCATION_PROPAGATION_MS)).toBe(true);
    expect(propagationCompliant(e, T0 + REVOCATION_PROPAGATION_MS + 1)).toBe(false);
    const ok: RevocationEvent = { ...base, type: 'entitlement.changed', state: 'ACTIVE' };
    expect(propagationCompliant(ok, T0 + NORMAL_PROPAGATION_MS)).toBe(true);
    expect(propagationCompliant(ok, T0 + NORMAL_PROPAGATION_MS + 1)).toBe(false);
  });
  it('never compliant on missing or impossible timings', () => {
    const e = samples[0]!;
    expect(propagationCompliant(e, Number.NaN)).toBe(false);
    expect(propagationCompliant(e, T0 - 1)).toBe(false);
    expect(propagationCompliant({ ...e, occurredAt: 'x' }, T0)).toBe(false);
  });
});

describe('upToVersion (scoped suspension and unpublish)', () => {
  const base = { schemaVersion: 1, eventRef: 'evt_a1b2c3d4e5', siteRef: 'pub_k3j9x2m1q8', occurredAt: '2026-12-24T11:59:59Z' };
  it('is optional on site.suspended and site.unpublished (events filed before the field existed stay valid)', () => {
    expect(validateRevocationEvent({ ...base, type: 'site.suspended', reason: 'POLICY' }).ok).toBe(true);
    expect(validateRevocationEvent({ ...base, type: 'site.suspended', reason: 'POLICY', upToVersion: 3 }).ok).toBe(true);
    expect(validateRevocationEvent({ ...base, type: 'site.unpublished', upToVersion: 1 }).ok).toBe(true);
  });
  it.each([0, -1, 1.5, '3', null, NaN, Infinity, 2 ** 60, undefined, [3], {}])('rejects a malformed upToVersion (%s)', (u) => {
    expect(validateRevocationEvent({ ...base, type: 'site.suspended', reason: 'POLICY', upToVersion: u }).ok).toBe(false);
    expect(validateRevocationEvent({ ...base, type: 'site.unpublished', upToVersion: u }).ok).toBe(false);
  });
  it.each([
    { type: 'site.deleted' }, { type: 'site.emergency_takedown', reason: 'LEGAL' }, { type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' },
    { type: 'domain.reassigned', host: 'a.example.com', bindingEpoch: 1 }, { type: 'entitlement.changed', state: 'LAPSED' },
  ])('is an unknown field on every other type (%o): deletion and takedown can never be scoped', (e) => {
    expect(validateRevocationEvent({ ...base, ...e, upToVersion: 2 }).ok).toBe(false);
  });
  it('revocationCoversVersion: scoped covers up to and including, fail closed on anything odd', () => {
    const s = (u: unknown) => ({ ...base, type: 'site.suspended', reason: 'POLICY', upToVersion: u }) as never;
    expect(revocationCoversVersion(s(3), 3)).toBe(true);
    expect(revocationCoversVersion(s(3), 4)).toBe(false);
    expect(revocationCoversVersion(s(3), 1)).toBe(true);
    expect(revocationCoversVersion(s(undefined), 99)).toBe(true);
    for (const bad of [0, -2, 1.5, '3', null, NaN]) expect(revocationCoversVersion(s(bad), 99)).toBe(true);
    for (const v of [0, -1, 2.5, NaN, Infinity]) expect(revocationCoversVersion(s(3), v)).toBe(true);
    expect(revocationCoversVersion({ ...base, type: 'site.deleted' } as never, 99)).toBe(true);
  });
});
