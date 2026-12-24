import { describe, expect, it } from 'vitest';
import { mintMediaHandle, mintPublicRef, verifyPublicRef, MIN_SITE_SECRET_BYTES } from './public-ref.js';
import { validateSnapshot } from '../snapshot.js';
import { validSnapshot } from '../__fixtures__/snapshots.js';

/** Synthetic secrets derived from public labels; no real key material. */
const secret = (label: string): Uint8Array => new Uint8Array(Buffer.alloc(MIN_SITE_SECRET_BYTES, label));

describe('publicRef minting', () => {
  it('is deterministic per (id, secret) and matches the snapshot contract shape', () => {
    const a = mintPublicRef('site-internal-1', secret('a'));
    expect(a).toBe(mintPublicRef('site-internal-1', secret('a')));
    expect(a).toMatch(/^pub_[a-z2-7]{26}$/);
    const snap = { ...validSnapshot(), publicRef: a };
    expect(validateSnapshot(snap).ok).toBe(true);
  });
  it('differs across sites, ids and secrets, and never contains the internal id', () => {
    const base = mintPublicRef('site-internal-1', secret('a'));
    expect(mintPublicRef('site-internal-2', secret('a'))).not.toBe(base);
    expect(mintPublicRef('site-internal-1', secret('b'))).not.toBe(base);
    expect(base).not.toContain('internal');
  });
  it('separates site and media handle domains and prefixes', () => {
    const m = mintMediaHandle('x1', secret('a'));
    expect(m).toMatch(/^med_[a-z2-7]{26}$/);
    expect(m.slice(4)).not.toBe(mintPublicRef('x1', secret('a')).slice(4));
  });
  it('has no collisions over 5000 ids', () => {
    const s = secret('c');
    const set = new Set<string>();
    for (let i = 0; i < 5000; i++) set.add(mintPublicRef(`id-${i}`, s));
    expect(set.size).toBe(5000);
  });
  it('refuses short secrets and empty ids (fail closed)', () => {
    expect(() => mintPublicRef('x', new Uint8Array(8))).toThrow(/secret/);
    expect(() => mintPublicRef('', secret('a'))).toThrow(/internal id/);
    expect(() => mintMediaHandle('x', 'not-bytes' as unknown as Uint8Array)).toThrow();
  });
  it('verifies in constant time shape: right id yes; wrong id, wrong secret, garbage no', () => {
    const h = mintPublicRef('site-1', secret('a'));
    expect(verifyPublicRef(h, 'site-1', secret('a'))).toBe(true);
    expect(verifyPublicRef(h, 'site-2', secret('a'))).toBe(false);
    expect(verifyPublicRef(h, 'site-1', secret('b'))).toBe(false);
    expect(verifyPublicRef('pub_short', 'site-1', secret('a'))).toBe(false);
    expect(verifyPublicRef(h, 'site-1', new Uint8Array(4))).toBe(false);
  });
});
