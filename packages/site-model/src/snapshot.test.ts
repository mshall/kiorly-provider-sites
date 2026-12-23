import { describe, expect, it } from 'vitest';
import { contentHash, sealSnapshot, validateSnapshot, verifySealed, type Json } from './index.js';
import { negativeFixtures, validSnapshot } from './__fixtures__/snapshots.js';

describe('published snapshot contract', () => {
  it('accepts a valid public snapshot', () => {
    const r = validateSnapshot(validSnapshot());
    expect(r.ok).toBe(true);
  });

  describe('rejects private or internal data (negative fixtures)', () => {
    it.each(negativeFixtures)('$name', ({ mutate, expect: needle }) => {
      const s = structuredClone(validSnapshot()) as unknown as Record<string, unknown>;
      mutate(s);
      const r = validateSnapshot(s);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.join('\n').toLowerCase()).toContain(needle.toLowerCase());
    });

    it('never seals a snapshot that carries private data', () => {
      const s = structuredClone(validSnapshot()) as unknown as Record<string, unknown>;
      s['patientId'] = 'x';
      expect(() => sealSnapshot(s)).toThrow(/snapshot rejected/);
    });

    it.each([null, undefined, 'x', 3, []])('rejects non-object input %j', (v) => {
      expect(validateSnapshot(v).ok).toBe(false);
    });
  });

  describe('immutable, versioned, content-addressed', () => {
    it('same content gives the same address and a versioned object key', () => {
      const a = sealSnapshot(validSnapshot());
      const b = sealSnapshot(validSnapshot());
      expect(a.hash).toBe(b.hash);
      expect(a.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(a.objectKey).toBe('sites/pub_k3j9x2m1q8/v3/en.json');
    });
    it('a new publication version changes both key and address', () => {
      const next = { ...validSnapshot(), publicationVersion: 4 };
      const a = sealSnapshot(validSnapshot());
      const b = sealSnapshot(next);
      expect(b.objectKey).not.toBe(a.objectKey);
      expect(b.hash).not.toBe(a.hash);
    });
    it('is deeply frozen', () => {
      const s = sealSnapshot(validSnapshot());
      expect(() => { (s.snapshot as { title: string }).title = 'x'; }).toThrow();
      expect(() => { (s.snapshot.pages[0] as { path: string }).path = '/x'; }).toThrow();
    });
    it('does not alias the caller input', () => {
      const input = validSnapshot();
      const s = sealSnapshot(input);
      input.title = 'changed later';
      expect(s.snapshot.title).toBe('Sample Clinic');
    });
    it('verifySealed detects tampering and private data', () => {
      const s = sealSnapshot(validSnapshot());
      expect(verifySealed(s.hash, s.snapshot)).toBe(true);
      expect(verifySealed(s.hash, { ...s.snapshot, title: 'Other' })).toBe(false);
      const polluted = { ...s.snapshot, patientId: 'x' };
      expect(verifySealed(contentHash(polluted as unknown as Json), polluted)).toBe(false);
    });
  });
});
