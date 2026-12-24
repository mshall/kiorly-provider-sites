import { describe, expect, it } from 'vitest';
import { assertHygienic, lintSnapshot, scanSnapshots, type HygieneRule } from './lint.js';
import { validSnapshot } from '../__fixtures__/snapshots.js';
import { validateSnapshot } from '../snapshot.js';

type Rec = Record<string, unknown>;
const block = (s: Rec, i: number): Rec => ((((s['pages'] as Rec[])[0] as Rec)['blocks']) as Rec[])[i] as Rec;
const setText = (s: Rec, text: string): void => { block(s, 1)['text'] = text; };
/** Built at run time so no secret-shaped literal sits in the repository. */
const uuid = (): string => ['0a1b2c3d', '4e5f', '4a7b', '8c9d', '0e1f2a3b4c5d'].join('-');
const jwt = (): string => ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiJ4In0', 'c2lnbmF0dXJlMTIz'].join('.');
const q = (name: string): string => `https://shop.example.com/p?${name}=abc123def456`;

describe('hygiene linter: clean fixtures pass', () => {
  it('the valid sample snapshot is clean', () => {
    expect(lintSnapshot(validSnapshot())).toEqual({ ok: true, findings: [] });
    expect(() => assertHygienic(validSnapshot())).not.toThrow();
  });
  it('ordinary copy, prices, hours, dates, years and site paths do not trip it', () => {
    const s = validSnapshot() as unknown as Rec;
    setText(s, 'Family dentistry since 1998. Check-up from 250 EGP, open 09:00-17:00. Updated 2026-12-24. See /services and https://www.example.com/about?lang=en.');
    expect(lintSnapshot(s).findings).toEqual([]);
  });
  it('a declared contact email and phone are allowed anywhere; any other is not', () => {
    const s = validSnapshot() as unknown as Rec;
    setText(s, 'Call +20 100 555 0101 or write hello@sample-clinic.example.com');
    const opts = { declaredContact: { emails: ['Hello@sample-clinic.example.com'], phones: ['+20 100 555 0101'] } };
    expect(lintSnapshot(s, opts).ok).toBe(true);
    expect(lintSnapshot(s).findings.map((f) => f.rule).sort()).toEqual(['EMAIL', 'PHONE']);
    setText(s, 'Call +20 100 555 0199');
    expect(lintSnapshot(s, opts).findings.map((f) => f.rule)).toEqual(['PHONE']);
  });
});

/** Negative fixtures: each must FAIL the linter with the named rule. */
const negatives: { name: string; rule: HygieneRule; mutate: (s: Rec) => void; opts?: Parameters<typeof lintSnapshot>[1] }[] = [
  { name: 'uuid in text', rule: 'ID_SHAPE', mutate: (s) => setText(s, `ref ${uuid()}`) },
  { name: 'long hex row id', rule: 'ID_SHAPE', mutate: (s) => setText(s, 'obj 507f1f77bcf86cd799439011aa') },
  { name: 'prefixed organisation id', rule: 'ID_SHAPE', mutate: (s) => setText(s, 'org_9f3k2m1x8q') },
  { name: 'branch id in a title', rule: 'ID_SHAPE', mutate: (s) => { ((s['pages'] as Rec[])[0] as Rec)['title'] = 'branch-77aa91bc'; } },
  { name: 'numeric id assignment', rule: 'ID_SHAPE', mutate: (s) => setText(s, 'id=1048213') },
  { name: 'internal id read by the projection', rule: 'INTERNAL_ID', mutate: (s) => setText(s, 'Welcome to ZX9-clinic-77'), opts: { internalIds: ['ZX9-clinic-77'] } },
  { name: 'internal id inside a cta href', rule: 'INTERNAL_ID', mutate: (s) => { block(s, 3)['href'] = '/book?c=ZX9-clinic-77'; }, opts: { internalIds: ['ZX9-clinic-77'] } },
  { name: 'staff email', rule: 'EMAIL', mutate: (s) => setText(s, 'Contact dr.someone@sample-clinic.example.com') },
  { name: 'email in alt text', rule: 'EMAIL', mutate: (s) => { block(s, 4)['alt'] = 'photo by a.b@example.org'; } },
  { name: 'mobile phone number', rule: 'PHONE', mutate: (s) => setText(s, 'Dr direct line 0100 555 0123') },
  { name: 'international phone', rule: 'PHONE', mutate: (s) => setText(s, 'Reach +20 (2) 2555-0123 now') },
  { name: 'token query parameter', rule: 'URL_TOKEN', mutate: (s) => { block(s, 4)['src'] = q('token'); } },
  { name: 'signed url (signature)', rule: 'URL_TOKEN', mutate: (s) => { block(s, 4)['src'] = 'https://media.example.com/a.jpg?X-Amz-Signature=abc123def456&X-Amz-Expires=60'; } },
  { name: 'api key parameter in text', rule: 'URL_TOKEN', mutate: (s) => setText(s, `see ${q('api_key')}`) },
  { name: 'token in fragment', rule: 'URL_TOKEN', mutate: (s) => setText(s, `go https://a.example.com/x#${['access', 'token'].join('_')}=${'ab12'.repeat(2)}`) },
  { name: 'url with userinfo', rule: 'URL_CREDENTIALS', mutate: (s) => { block(s, 4)['src'] = 'https://user:pw12345678@media.example.com/a.jpg'; } },
  { name: 'ip address host', rule: 'INTERNAL_HOST', mutate: (s) => { block(s, 4)['src'] = 'https://10.20.30.40/a.jpg'; } },
  { name: 'internal tld host', rule: 'INTERNAL_HOST', mutate: (s) => { block(s, 4)['src'] = 'https://media.svc.internal/a.jpg'; } },
  { name: 'localhost host', rule: 'INTERNAL_HOST', mutate: (s) => { block(s, 4)['src'] = 'http://localhost:3000/a.jpg'; } },
  { name: 'jwt in text', rule: 'SECRET', mutate: (s) => setText(s, jwt()) },
  { name: 'bearer header in text', rule: 'SECRET', mutate: (s) => setText(s, 'Authorization Bearer abcdefghijklmnop1234') },
  { name: 'private key block', rule: 'SECRET', mutate: (s) => setText(s, '-----BEGIN ' + 'PRIVATE KEY-----') },
  { name: 'medical record number', rule: 'MEDICAL', mutate: (s) => setText(s, 'MRN 4455') },
  { name: 'patient name', rule: 'MEDICAL', mutate: (s) => setText(s, 'Patient name: A. Example') },
  { name: 'diagnosis marker', rule: 'MEDICAL', mutate: (s) => setText(s, 'Diagnosis: example condition') },
  { name: 'prescription marker', rule: 'MEDICAL', mutate: (s) => setText(s, 'prescription for the example drug') },
  { name: 'date of birth', rule: 'MEDICAL', mutate: (s) => setText(s, 'DOB: 1990') },
  { name: 'booking reference', rule: 'MEDICAL', mutate: (s) => setText(s, 'your booking ref is on the slip') },
  { name: 'forbidden key (organizationId)', rule: 'FORBIDDEN_KEY', mutate: (s) => { s['organizationId'] = 'x'; } },
  { name: 'forbidden key nested (patient)', rule: 'FORBIDDEN_KEY', mutate: (s) => { block(s, 0)['patient'] = 'x'; } },
  { name: 'email used as an object key', rule: 'EMAIL', mutate: (s) => { s['meta'] = { 'a.b@example.org': 'x' }; } },
  { name: 'id-shaped key', rule: 'ID_SHAPE', mutate: (s) => { s['meta'] = { [uuid()]: 'x' }; } },
  { name: 'hostile nesting', rule: 'DEPTH', mutate: (s) => { let o: Rec = {}; s['deep'] = o; for (let i = 0; i < 40; i++) { const n: Rec = {}; o['n'] = n; o = n; } } },
];

describe('hygiene linter: negative fixtures must fail', () => {
  for (const n of negatives) {
    it(`${n.name} -> ${n.rule}`, () => {
      const s = validSnapshot() as unknown as Rec;
      n.mutate(s);
      const r = lintSnapshot(s, n.opts);
      expect(r.ok).toBe(false);
      expect(r.findings.map((f) => f.rule)).toContain(n.rule);
      expect(() => assertHygienic(s, n.opts)).toThrow(/hygiene failed/);
    });
  }
  it('every rule has at least one negative fixture', () => {
    const covered = new Set(negatives.map((n) => n.rule));
    for (const r of ['ID_SHAPE', 'INTERNAL_ID', 'EMAIL', 'PHONE', 'URL_TOKEN', 'URL_CREDENTIALS', 'INTERNAL_HOST', 'MEDICAL', 'SECRET', 'FORBIDDEN_KEY', 'DEPTH'] as HygieneRule[]) expect(covered.has(r)).toBe(true);
  });
});

describe('hygiene linter: safety properties', () => {
  it('findings and errors never echo the offending value', () => {
    const s = validSnapshot() as unknown as Rec;
    setText(s, 'Contact secret.person@hidden-domain.example and 0100 555 0123');
    const r = lintSnapshot(s);
    const dump = JSON.stringify(r) + (() => { try { assertHygienic(s); return ''; } catch (e) { return String(e); } })();
    expect(dump).not.toContain('secret.person');
    expect(dump).not.toContain('hidden-domain');
    expect(dump).not.toContain('555');
  });
  it('does not throw on hostile input (null, numbers, cycles-free exotic shapes)', () => {
    for (const v of [null, undefined, 1, 'x', [], {}, [[[]]], { a: [null, { b: undefined }] }]) expect(() => lintSnapshot(v)).not.toThrow();
  });
  it('is a second line of defence: the schema validator accepts a snapshot that only the linter rejects', () => {
    const s = validSnapshot() as unknown as Rec;
    setText(s, 'Call 0100 555 0123');
    expect(validateSnapshot(s).ok).toBe(true);
    expect(lintSnapshot(s).ok).toBe(false);
  });
});

describe('nightly scan (A11)', () => {
  it('passes when every live snapshot is clean and reports the failing label otherwise', () => {
    const bad = validSnapshot() as unknown as Rec;
    setText(bad, 'mail me at x@example.org');
    const ok = scanSnapshots([{ label: 'pub_a', snapshot: validSnapshot() }]);
    expect(ok).toEqual({ scanned: 1, failing: [], ok: true });
    const r = scanSnapshots([{ label: 'pub_a', snapshot: validSnapshot() }, { label: 'pub_b', snapshot: bad }]);
    expect(r.ok).toBe(false);
    expect(r.scanned).toBe(2);
    expect(r.failing.map((f) => f.label)).toEqual(['pub_b']);
  });
  it('an empty scan is vacuously ok but reports scanned 0 so a caller can alarm on it', () => {
    expect(scanSnapshots([])).toEqual({ scanned: 0, failing: [], ok: true });
  });
});
