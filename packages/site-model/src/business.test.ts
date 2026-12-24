import { describe, expect, it } from 'vitest';
import { lintSnapshot, validateBusiness, validateSnapshot } from './index.js';
import { validSnapshot } from './__fixtures__/snapshots.js';

const good = () => ({
  vertical: 'CLINIC', telephone: '+20 2 5555 0100',
  address: { street: '1 Sample Street', city: 'Cairo', region: 'Cairo Governorate', postalCode: '11511', country: 'EG' },
  openingHours: [{ days: ['Sunday', 'Monday', 'Tuesday'], opens: '09:00', closes: '17:00' }, { days: ['Friday'], opens: '10:00', closes: '14:00' }],
});
const snap = (b: unknown) => ({ ...validSnapshot(), business: b });

describe('business details validation', () => {
  it('accepts a full block and each single field', () => {
    expect(validateBusiness(good())).toEqual([]);
    expect(validateBusiness({ vertical: 'PHARMACY', telephone: '+20255550100' })).toEqual([]);
    expect(validateBusiness({ vertical: 'LAB', address: { city: 'Giza' } })).toEqual([]);
    expect(validateBusiness({ vertical: 'DENTAL', openingHours: [{ days: ['Monday'], opens: '08:00', closes: '12:30' }] })).toEqual([]);
    expect(validateSnapshot(snap(good())).ok).toBe(true);
  });
  it.each([
    ['empty block', { vertical: 'CLINIC' }, 'at least one of'],
    ['unknown vertical', { ...good(), vertical: 'SPA' }, 'vertical'],
    ['phone with letters', { ...good(), telephone: 'call me' }, 'telephone'],
    ['empty address', { ...good(), address: {} }, 'at least one field'],
    ['lower case country', { ...good(), address: { country: 'eg' } }, 'country'],
    ['unknown address field', { ...good(), address: { street: 'x', geo: '1,2' } }, 'address.geo'],
    ['unknown business field (no geo, no price range, no sameAs in v1)', { ...good(), priceRange: '$$' }, 'priceRange'],
    ['bad time', { ...good(), openingHours: [{ days: ['Monday'], opens: '9:00', closes: '17:00' }] }, 'opens'],
    ['24:00', { ...good(), openingHours: [{ days: ['Monday'], opens: '09:00', closes: '24:00' }] }, 'closes'],
    ['closes before opens', { ...good(), openingHours: [{ days: ['Monday'], opens: '17:00', closes: '09:00' }] }, 'after opens'],
    ['duplicate day', { ...good(), openingHours: [{ days: ['Monday', 'Monday'], opens: '09:00', closes: '17:00' }] }, 'days'],
    ['localised day name', { ...good(), openingHours: [{ days: ['الاثنين'], opens: '09:00', closes: '17:00' }] }, 'days'],
    ['no entries', { ...good(), openingHours: [] }, 'openingHours'],
  ])('rejects %s', (_n, b, expectText) => {
    const r = validateSnapshot(snap(b));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain(expectText);
  });
  it('is not a way around the forbidden-data scan', () => {
    const r = validateSnapshot(snap({ ...good(), patientName: 'x' }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('patient');
  });
  it('hygiene: the declared phone is allowed, an undeclared one is a finding (the publisher passes declaredContact)', () => {
    expect(lintSnapshot(snap(good()), { declaredContact: { phones: ['+20 2 5555 0100'] } }).ok).toBe(true);
    expect(lintSnapshot(snap(good())).findings.map((f) => f.rule)).toContain('PHONE');
  });
});
