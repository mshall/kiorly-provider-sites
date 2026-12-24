import { createHmac } from 'node:crypto';

/**
 * Edge signer for ingress contract v1 (owner: provider-services `PROVIDER_DOMAINS_REGISTRY_CONTRACT.md` section 4).
 * Pure functions: no network, no clock, no environment reads. The edge passes the current time and the secret list in.
 * The snapshot server (`apps/snapshot-server/src/ingress.ts`) is the verifier; a round-trip test there keeps both sides in step.
 *
 * Signature: base64url HMAC-SHA256(secret, `v1|<host exactly as sent>|<edge-id>|<ts>`), `ts` unix seconds.
 * The signed host is the header value verbatim, so the edge must sign the same string it puts in the header.
 */
export const INGRESS_HEADERS = { host: 'x-kiorly-edge-host', id: 'x-kiorly-edge-id', ts: 'x-kiorly-edge-ts', sig: 'x-kiorly-edge-sig' } as const;
export const INGRESS_SECRETS_ENV = 'PROVIDER_SITE_INGRESS_SECRETS';

export type IngressHeaderSet = Readonly<Record<(typeof INGRESS_HEADERS)[keyof typeof INGRESS_HEADERS], string>>;
export type IncomingHeaders = Readonly<Record<string, string | string[] | undefined>>;

export class EdgeSignerError extends Error {
  constructor(readonly code: 'NO_SECRET' | 'BAD_HOST' | 'BAD_EDGE_ID' | 'BAD_TIME', message: string) {
    super(message);
    this.name = 'EdgeSignerError';
  }
}

/** Same parsing as the verifier: comma separated, trimmed, empty entries dropped. Current secret first, previous kept during rotation. */
export function parseSigningSecrets(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Rotation rule: always sign with the FIRST secret; the verifier accepts the whole list, so a new secret is added at the front of both lists. */
export function selectSigningSecret(secrets: readonly string[]): string {
  const first = secrets[0];
  if (first === undefined || first.length === 0) throw new EdgeSignerError('NO_SECRET', 'no ingress signing secret configured');
  return first;
}

const EDGE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
// Printable ASCII only, no `|` (the signing separator), no whitespace, bounded length; comma is refused separately (header-joining ambiguity).
const HOST_RE = /^[\x21-\x7b\x7d-\x7e]{1,260}$/;

export function signIngress(secret: string, hostAsSent: string, edgeId: string, tsSeconds: number): string {
  return createHmac('sha256', secret).update(`v1|${hostAsSent}|${edgeId}|${tsSeconds}`).digest('base64url');
}

export interface SignInput {
  /** The secret list, current first (see {@link parseSigningSecrets}). */
  secrets: readonly string[];
  /** The host the visitor asked for, exactly as the edge saw it (the edge's own view, never a client-supplied forwarding header). */
  host: string;
  edgeId: string;
  nowMs: number;
}

/** Produce the four ingress headers for one request. Refuses input the verifier could never accept, so a misconfigured edge fails loudly. */
export function signIngressHeaders(input: SignInput): IngressHeaderSet {
  const secret = selectSigningSecret(input.secrets);
  if (!HOST_RE.test(input.host) || input.host.includes(',')) throw new EdgeSignerError('BAD_HOST', 'host is not signable');
  if (!EDGE_ID_RE.test(input.edgeId)) throw new EdgeSignerError('BAD_EDGE_ID', 'edge id is not signable');
  if (!Number.isFinite(input.nowMs) || input.nowMs < 0) throw new EdgeSignerError('BAD_TIME', 'invalid time');
  const ts = Math.floor(input.nowMs / 1000);
  if (String(ts).length > 12) throw new EdgeSignerError('BAD_TIME', 'invalid time');
  return {
    [INGRESS_HEADERS.host]: input.host,
    [INGRESS_HEADERS.id]: input.edgeId,
    [INGRESS_HEADERS.ts]: String(ts),
    [INGRESS_HEADERS.sig]: signIngress(secret, input.host, input.edgeId, ts),
  };
}

/**
 * Build the headers to forward to the origin: every client-supplied ingress header is dropped (case-insensitive, so a visitor can never inject
 * or duplicate one), then the signed set is added. Other headers pass through unchanged.
 */
export function withSignedIngress(incoming: IncomingHeaders, input: SignInput): Record<string, string | string[] | undefined> {
  const reserved = new Set<string>(Object.values(INGRESS_HEADERS));
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(incoming)) if (!reserved.has(k.toLowerCase())) out[k] = v;
  return { ...out, ...signIngressHeaders(input) };
}
