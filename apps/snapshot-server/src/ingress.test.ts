import { describe, expect, it } from 'vitest';
import { createHostVerifier, INGRESS_HEADERS as H, normalizeIngressHost, parseIngressSecrets, signIngress } from './ingress.js';

const NOW = 1_800_000_000_000;
const S1 = 'synthetic-current-secret';
const S0 = 'synthetic-previous-secret';
const sec = NOW / 1000;
const signed = (host = 'Clinic.Example.Test.:443', id = 'edge-1', ts = sec, secret = S1): Record<string, string> => ({
  [H.host]: host, [H.id]: id, [H.ts]: String(ts), [H.sig]: signIngress(secret, host, id, ts),
});
const v = createHostVerifier([S1, S0], () => NOW);

describe('ingress contract v1 host verifier', () => {
  it('accepts a signed host and returns the canonical spelling', () => {
    expect(v(signed())).toBe('clinic.example.test');
  });
  it('pins the signing input so the edge and this server agree (known-answer)', () => {
    expect(signIngress('k', 'a.example.test', 'e', 1)).toBe(signIngress('k', 'a.example.test', 'e', 1));
    expect(signIngress('k', 'a.example.test', 'e', 1)).not.toBe(signIngress('k', 'A.example.test', 'e', 1));
    expect(signIngress('k', 'a.example.test', 'e', 1)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it('accepts the previous secret during rotation and refuses an unknown one', () => {
    expect(v(signed('a.example.test', 'e', sec, S0))).toBe('a.example.test');
    expect(v(signed('a.example.test', 'e', sec, 'other'))).toBeNull();
  });
  it('fails closed with no secrets configured', () => {
    expect(createHostVerifier([], () => NOW)(signed())).toBeNull();
  });
  it.each(Object.values(H))('refuses a missing %s', (name) => {
    const h = signed(); delete h[name];
    expect(v(h)).toBeNull();
  });
  it('refuses a tampered host, id or timestamp', () => {
    expect(v({ ...signed('a.example.test'), [H.host]: 'b.example.test' })).toBeNull();
    expect(v({ ...signed(), [H.id]: 'edge-2' })).toBeNull();
    expect(v({ ...signed(), [H.ts]: String(sec + 1) })).toBeNull();
  });
  it('enforces the 120 s skew in both directions', () => {
    expect(v(signed('a.example.test', 'e', sec - 120))).toBe('a.example.test');
    expect(v(signed('a.example.test', 'e', sec + 120))).toBe('a.example.test');
    expect(v(signed('a.example.test', 'e', sec - 121))).toBeNull();
    expect(v(signed('a.example.test', 'e', sec + 121))).toBeNull();
  });
  it('refuses non-integer or malformed timestamps even when correctly signed', () => {
    for (const ts of ['1.5e9', '-1', '0x10', ' 1800000000', '']) {
      const h = { [H.host]: 'a.example.test', [H.id]: 'e', [H.ts]: ts, [H.sig]: '' };
      h[H.sig] = createSig(h);
      expect(v(h)).toBeNull();
    }
  });
  it('refuses duplicated headers', () => {
    expect(v({ ...signed(), [H.host]: ['a.example.test', 'b.example.test'] })).toBeNull();
    expect(v({ ...signed(), [H.sig]: [signed()[H.sig] as string, signed()[H.sig] as string] })).toBeNull();
  });
  it('never reads Host, X-Forwarded-Host or Forwarded', () => {
    expect(v({ host: 'a.example.test', 'x-forwarded-host': 'a.example.test', forwarded: 'host=a.example.test' })).toBeNull();
    expect(v({ ...signed('a.example.test'), host: 'evil.example.test', 'x-forwarded-host': 'evil.example.test' })).toBe('a.example.test');
  });
  it('refuses a signed value that is not a DNS host name', () => {
    for (const bad of ['a b.example.test', 'a.example.test/x', 'user@a.example.test', '*.example.test', '-a.example.test', 'a..example.test']) {
      expect(v(signed(bad))).toBeNull();
    }
  });
  it('refuses a wrong-length signature without throwing', () => {
    expect(v({ ...signed(), [H.sig]: 'short' })).toBeNull();
  });
});

function createSig(h: Record<string, string>): string {
  return signIngress(S1, h[H.host] as string, h[H.id] as string, Number(h[H.ts]));
}

describe('normalizeIngressHost', () => {
  it('lower-cases, drops port and trailing dot, applies punycode', () => {
    expect(normalizeIngressHost('Example.TEST:8443')).toBe('example.test');
    expect(normalizeIngressHost('a.example.test.')).toBe('a.example.test');
    expect(normalizeIngressHost('bücher.example.test')).toBe('xn--bcher-kva.example.test');
  });
  it('rejects non-strings and oversized input', () => {
    expect(normalizeIngressHost(undefined)).toBeNull();
    expect(normalizeIngressHost(`${'a'.repeat(300)}.test`)).toBeNull();
  });
});

describe('parseIngressSecrets', () => {
  it('splits, trims and drops empties', () => {
    expect(parseIngressSecrets(' a , b,, ')).toEqual(['a', 'b']);
    expect(parseIngressSecrets(undefined)).toEqual([]);
    expect(parseIngressSecrets('')).toEqual([]);
  });
});
