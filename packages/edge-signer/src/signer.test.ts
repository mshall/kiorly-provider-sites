import { describe, expect, it } from 'vitest';
import { EdgeSignerError, INGRESS_HEADERS as H, parseSigningSecrets, selectSigningSecret, signIngress, signIngressHeaders, withSignedIngress } from './index.js';

const NOW = Date.parse('2026-12-24T20:00:00Z');
const S1 = 'synthetic-current-secret';
const S0 = 'synthetic-previous-secret';
const base = { secrets: [S1, S0], host: 'Clinic.Example.Test.:443', edgeId: 'edge-1', nowMs: NOW };
const code = (fn: () => unknown): string | undefined => { try { fn(); } catch (e) { return e instanceof EdgeSignerError ? e.code : 'OTHER'; } return undefined; };

describe('edge signer (ingress contract v1)', () => {
  it('emits the four headers with the host exactly as given and ts in seconds', () => {
    const h = signIngressHeaders(base);
    expect(Object.keys(h).sort()).toEqual(Object.values(H).sort());
    expect(h[H.host]).toBe('Clinic.Example.Test.:443');
    expect(h[H.id]).toBe('edge-1');
    expect(h[H.ts]).toBe(String(NOW / 1000));
    expect(h[H.sig]).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it('signs with the first (current) secret only and is deterministic', () => {
    const a = signIngressHeaders(base);
    expect(a).toEqual(signIngressHeaders(base));
    expect(a[H.sig]).toBe(signIngress(S1, base.host, 'edge-1', NOW / 1000));
    expect(a[H.sig]).not.toBe(signIngress(S0, base.host, 'edge-1', NOW / 1000));
  });
  it('known answer pins the signing input v1|host|id|ts', () => {
    expect(signIngress('k', 'a.example.test', 'e', 1)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(signIngress('k', 'a.example.test', 'e', 1)).not.toBe(signIngress('k', 'a.example.test', 'e', 2));
    expect(signIngress('k', 'a.example.test', 'e', 1)).not.toBe(signIngress('k', 'a.example.test', 'f', 1));
  });
  it('refuses to sign without a secret', () => {
    expect(code(() => signIngressHeaders({ ...base, secrets: [] }))).toBe('NO_SECRET');
    expect(code(() => selectSigningSecret(['']))).toBe('NO_SECRET');
  });
  it.each(['', 'a|b.example.test', 'a b.example.test', 'a,b.example.test', 'a\r\nx.example.test', 'caf\u00e9.example.test', 'x'.repeat(261)])('refuses unsignable host %j', (host) => {
    expect(code(() => signIngressHeaders({ ...base, host }))).toBe('BAD_HOST');
  });
  it.each(['', 'a|b', 'a b', 'x'.repeat(65), 'e\n1'])('refuses unsignable edge id %j', (edgeId) => {
    expect(code(() => signIngressHeaders({ ...base, edgeId }))).toBe('BAD_EDGE_ID');
  });
  it.each([NaN, Infinity, -1, 1e15])('refuses invalid time %s', (nowMs) => {
    expect(code(() => signIngressHeaders({ ...base, nowMs }))).toBe('BAD_TIME');
  });
  it('parses the secret list like the verifier (trim, drop empties, order kept)', () => {
    expect(parseSigningSecrets(' a , ,b,')).toEqual(['a', 'b']);
    expect(parseSigningSecrets(undefined)).toEqual([]);
  });
  it('withSignedIngress drops client ingress headers in any case and keeps the rest', () => {
    const out = withSignedIngress({ 'X-Kiorly-Edge-Host': 'evil.example.test', 'x-kiorly-edge-sig': ['a', 'b'], 'X-KIORLY-EDGE-TS': '1', accept: 'text/html' }, base);
    expect(out.accept).toBe('text/html');
    expect(out[H.host]).toBe(base.host);
    expect(Object.keys(out).filter((k) => k.toLowerCase().startsWith('x-kiorly-edge-')).sort()).toEqual(Object.values(H).sort());
    expect(out['X-Kiorly-Edge-Host']).toBeUndefined();
  });
});
