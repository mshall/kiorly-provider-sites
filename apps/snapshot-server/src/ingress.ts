import { createHmac, timingSafeEqual } from 'node:crypto';
import { domainToASCII } from 'node:url';
import type { HostVerifier } from './ports.js';

/**
 * Ingress contract v1 (owner: provider-services `PROVIDER_DOMAINS_REGISTRY_CONTRACT.md` section 4, unchanged here).
 * Only the platform edge may tell this server which host was requested. `Host`, `X-Forwarded-Host` and `Forwarded` are never read.
 * Signature: base64url HMAC-SHA256(secret, `v1|<host as sent>|<edge-id>|<ts>`), `ts` in unix seconds, accepted skew 120 s.
 * Every doubt fails closed: the verifier returns null and the handler answers an empty 404.
 */
export const INGRESS_HEADERS = { host: 'x-kiorly-edge-host', id: 'x-kiorly-edge-id', ts: 'x-kiorly-edge-ts', sig: 'x-kiorly-edge-sig' } as const;
export const INGRESS_MAX_SKEW_S = 120;
export const INGRESS_SECRETS_ENV = 'PROVIDER_SITE_INGRESS_SECRETS';

type Headers = Readonly<Record<string, string | string[] | undefined>>;
const LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** Signing side (used by tests and by the edge conformance check). Same input as the edge signer. */
export function signIngress(secret: string, hostAsSent: string, edgeId: string, tsSeconds: number): string {
  return createHmac('sha256', secret).update(`v1|${hostAsSent}|${edgeId}|${tsSeconds}`).digest('base64url');
}

/** What arrives from the edge, normalised: lower case, optional port and trailing dot removed, punycode, DNS labels only. No ownership policy here. */
export function normalizeIngressHost(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed.length > 260) return null;
  const m = /^(.*?)(?::(\d{1,5}))?$/.exec(trimmed);
  const s = (m?.[1] ?? '').replace(/\.+$/, '');
  if (!s || /[/?#@\s*\\]/.test(s)) return null;
  const ascii = domainToASCII(s);
  if (!ascii || ascii.length > 253) return null;
  return ascii.split('.').every((l) => LABEL_RE.test(l)) ? ascii : null;
}

const single = (v: string | string[] | undefined): string | null => (typeof v === 'string' ? v : null);

/** Secrets are a list, current first and previous kept during rotation, so rotation never drops traffic. Empty list = serve nothing. */
export function parseIngressSecrets(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export function createHostVerifier(secrets: readonly string[], nowMs: () => number): HostVerifier {
  return (headers: Headers) => {
    if (secrets.length === 0) return null;
    // A duplicated header arrives as an array (or a comma-joined string for the headers Node joins): both are refused.
    const hostRaw = single(headers[INGRESS_HEADERS.host]);
    const id = single(headers[INGRESS_HEADERS.id]);
    const tsRaw = single(headers[INGRESS_HEADERS.ts]);
    const sig = single(headers[INGRESS_HEADERS.sig]);
    if (!hostRaw || !id || !tsRaw || !sig || !/^\d{1,12}$/.test(tsRaw)) return null;
    const ts = Number(tsRaw);
    if (Math.abs(nowMs() / 1000 - ts) > INGRESS_MAX_SKEW_S) return null;
    const got = Buffer.from(sig);
    let good = false;
    for (const s of secrets) {
      const want = Buffer.from(signIngress(s, hostRaw, id, ts));
      if (want.length === got.length && timingSafeEqual(want, got)) good = true;
    }
    return good ? normalizeIngressHost(hostRaw) : null;
  };
}
