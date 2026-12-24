import { describe, expect, it } from 'vitest';
import { INGRESS_HEADERS as SIGNER_HEADERS, INGRESS_SECRETS_ENV as SIGNER_ENV, parseSigningSecrets, signIngress as edgeSign, signIngressHeaders, withSignedIngress } from '@kiorly/provider-sites-edge-signer';
import { handle } from './handler.js';
import { INGRESS_HEADERS, INGRESS_MAX_SKEW_S, INGRESS_SECRETS_ENV, createHostVerifier, parseIngressSecrets, signIngress } from './ingress.js';

// Round trip: the edge signer (package) against the data-plane verifier (this app). Secrets are obvious fixtures.
const NOW = Date.parse('2026-12-24T20:00:00Z');
const S_NEW = 'synthetic-new-secret';
const S_OLD = 'synthetic-old-secret';
const sign = (over: Partial<Parameters<typeof signIngressHeaders>[0]> = {}) =>
  signIngressHeaders({ secrets: [S_NEW, S_OLD], host: 'Clinic.Example.Test.:443', edgeId: 'edge-1', nowMs: NOW, ...over });

describe('edge signer <-> ingress verifier (ingress contract v1)', () => {
  it('both sides agree on constants and on the signature function', () => {
    expect(SIGNER_HEADERS).toEqual(INGRESS_HEADERS);
    expect(SIGNER_ENV).toBe(INGRESS_SECRETS_ENV);
    expect(edgeSign('k', 'a.example.test', 'e', 7)).toBe(signIngress('k', 'a.example.test', 'e', 7));
    expect(parseSigningSecrets(' a, b ,,')).toEqual(parseIngressSecrets(' a, b ,,'));
  });
  it('a signed request verifies and yields the canonical host', () => {
    const v = createHostVerifier([S_NEW, S_OLD], () => NOW);
    expect(v(sign())).toBe('clinic.example.test');
    expect(v(sign({ host: 'plain.example.test' }))).toBe('plain.example.test');
  });
  it('accepts the skew boundary and refuses stale or future requests', () => {
    const v = createHostVerifier([S_NEW], () => NOW);
    expect(v(sign({ nowMs: NOW - INGRESS_MAX_SKEW_S * 1000 }))).toBe('clinic.example.test');
    expect(v(sign({ nowMs: NOW + INGRESS_MAX_SKEW_S * 1000 }))).toBe('clinic.example.test');
    expect(v(sign({ nowMs: NOW - (INGRESS_MAX_SKEW_S + 1) * 1000 }))).toBeNull();
    expect(v(sign({ nowMs: NOW + (INGRESS_MAX_SKEW_S + 1) * 1000 }))).toBeNull();
  });
  it('refuses a wrong secret and an empty verifier list', () => {
    expect(createHostVerifier(['synthetic-other-secret'], () => NOW)(sign())).toBeNull();
    expect(createHostVerifier([], () => NOW)(sign())).toBeNull();
  });
  it('refuses a tampered host, id, timestamp or signature', () => {
    const v = createHostVerifier([S_NEW], () => NOW);
    const h = sign();
    expect(v({ ...h, [INGRESS_HEADERS.host]: 'other.example.test' })).toBeNull();
    expect(v({ ...h, [INGRESS_HEADERS.id]: 'edge-2' })).toBeNull();
    expect(v({ ...h, [INGRESS_HEADERS.ts]: String(NOW / 1000 + 1) })).toBeNull();
    expect(v({ ...h, [INGRESS_HEADERS.sig]: h[INGRESS_HEADERS.sig].replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) })).toBeNull();
  });
  it('refuses duplicated headers whether array or injected before the signed set', () => {
    const v = createHostVerifier([S_NEW], () => NOW);
    const h = sign();
    for (const name of Object.values(INGRESS_HEADERS)) expect(v({ ...h, [name]: [h[name], h[name]] })).toBeNull();
    // A visitor-supplied copy is dropped by the signer, so the origin never sees a duplicate and the signed host wins.
    const fwd = withSignedIngress({ [INGRESS_HEADERS.host]: ['evil.example.test', 'evil.example.test'], 'X-Kiorly-Edge-Sig': 'forged' }, { secrets: [S_NEW], host: 'clinic.example.test', edgeId: 'edge-1', nowMs: NOW });
    expect(v(fwd)).toBe('clinic.example.test');
  });
  it('rotation: new secret first on the edge, verifier list holds both, then the old one retires', () => {
    // 1. Verifier learns the new secret (list [new, old]) while the edge still signs with old: still served.
    const edgeOld = signIngressHeaders({ secrets: [S_OLD], host: 'a.example.test', edgeId: 'e', nowMs: NOW });
    expect(createHostVerifier([S_NEW, S_OLD], () => NOW)(edgeOld)).toBe('a.example.test');
    // 2. Edge switches to new (list [new, old]); verifier with both and verifier with new only both serve it.
    const edgeNew = signIngressHeaders({ secrets: [S_NEW, S_OLD], host: 'a.example.test', edgeId: 'e', nowMs: NOW });
    expect(createHostVerifier([S_NEW, S_OLD], () => NOW)(edgeNew)).toBe('a.example.test');
    expect(createHostVerifier([S_NEW], () => NOW)(edgeNew)).toBe('a.example.test');
    // 3. After the old secret retires from the verifier, anything still signed with it is refused.
    expect(createHostVerifier([S_NEW], () => NOW)(edgeOld)).toBeNull();
  });
  it('through the handler: unsigned or forged is 421, signed but unknown host stays 404', async () => {
    const deps = {
      store: { getHostEntry: async () => null, getSnapshot: async () => null },
      revocations: { activeFor: async () => [] },
      verifyHost: createHostVerifier([S_NEW], () => NOW),
      now: () => NOW,
    } as unknown as Parameters<typeof handle>[1];
    const call = (headers: Record<string, string | string[] | undefined>) => handle({ method: 'GET', url: '/', headers }, deps);
    expect((await call({})).status).toBe(421);
    expect((await call({ ...sign(), [INGRESS_HEADERS.host]: 'other.example.test' })).status).toBe(421);
    expect((await call({ ...sign({ nowMs: NOW - 600_000 }) })).status).toBe(421);
    expect((await call({ ...sign({ secrets: ['synthetic-other-secret'] }) })).status).toBe(421);
    expect((await call(sign())).status).toBe(404);
  });
});
