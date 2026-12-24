import { describe, expect, it } from 'vitest';
import { defaultNamePolicy, normalizeCustomHost } from './names.js';

const policy = defaultNamePolicy({ reserved: ['admin', 'www'], forbiddenSubstrings: ['kiorly'], protectedNames: ['kiorly-health'] });
describe('included name policy', () => {
  it.each([['ab'], ['-abc'], ['abc-'], ['a--b'], ['12345'], ['UPPER'], ['has_underscore'], ['x'.repeat(41)]])('rejects %s as invalid', (s) => expect(policy.check(s)).toEqual({ ok: false, state: 'INVALID' }));
  it('rejects reserved names and platform look-alikes', () => {
    expect(policy.check('admin')).toEqual({ ok: false, state: 'RESERVED_NAME' });
    expect(policy.check('k1orly-clinic')).toEqual({ ok: false, state: 'RESERVED_NAME' });
    expect(policy.check('kiorlyclinic')).toEqual({ ok: false, state: 'RESERVED_NAME' });
  });
  it('accepts an ordinary name', () => expect(policy.check('sample-clinic')).toEqual({ ok: true }));
});

describe('custom host normalisation', () => {
  const zones = ['sites.example.com'];
  it('canonicalises case, trailing dot and IDN', () => {
    expect(normalizeCustomHost('Clinic.Example.ORG.', zones)).toEqual({ ok: true, host: 'clinic.example.org' });
    expect(normalizeCustomHost('عيادة.example.org', zones)).toMatchObject({ ok: true, host: expect.stringMatching(/^xn--/) as unknown as string });
  });
  it.each([
    ['*.example.org', 'WILDCARD'], ['https://clinic.example.org', 'HAS_SCHEME_PATH_OR_PORT'], ['clinic.example.org/path', 'HAS_SCHEME_PATH_OR_PORT'], ['clinic.example.org:8080', 'HAS_SCHEME_PATH_OR_PORT'],
    ['192.168.0.1', 'IP_LITERAL'], ['localhost', 'SINGLE_LABEL'], ['clinic.123', 'NUMERIC_TLD'], ['clinic.invalid', 'RESERVED_TLD'], ['sites.example.com', 'PLATFORM_ZONE'], ['a.sites.example.com', 'PLATFORM_ZONE'],
    ['com.eg', 'PUBLIC_SUFFIX_ONLY'], ['аpple.example.org', 'MIXED_SCRIPT'],
  ])('refuses %s (%s)', (h, reason) => expect(normalizeCustomHost(h, zones)).toEqual({ ok: false, reason }));
  it('reserved TLDs are allowed only where the caller says so (local/test)', () => expect(normalizeCustomHost('clinic.example', zones, true)).toEqual({ ok: true, host: 'clinic.example' }));
});
