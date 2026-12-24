import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SecretsAdapter } from '@kiorly/provider-sites-cloud-adapters';
import type { ChallengeOperation, Env } from './types.js';

export const CHALLENGE_LABEL = '_kiorly-challenge';
export const challengeName = (host: string): string => `${CHALLENGE_LABEL}.${host}`;

export interface ProofInput { operation: ChallengeOperation; env: Env; siteRef: string; host: string; epoch: number; nonce: string; expiresAt: string }

/**
 * TXT value `kiorly-verify=<base64url HMAC-SHA256>` over operation, environment, site, exact host, host epoch, nonce and expiry. The proof therefore
 * belongs to ONE site, ONE host claim and ONE moment: it cannot be replayed on another tenant, another environment, a later claim of the same name, or after expiry.
 * The secret comes from the secrets adapter (current first, previous kept during rotation); a secret read failure means "cannot verify", never "valid".
 */
const mac = (secret: string, p: ProofInput): Buffer => createHmac('sha256', secret).update(['v1', p.operation, p.env, p.siteRef, p.host, String(p.epoch), p.nonce, p.expiresAt].join('|')).digest();

export const newNonce = (): string => randomBytes(16).toString('base64url');

export async function proofValue(secrets: SecretsAdapter, secretName: string, p: ProofInput): Promise<string> {
  const { versions } = await secrets.get(secretName);
  const current = versions[0];
  if (!current) throw new Error('no challenge secret');
  return `kiorly-verify=${mac(current.value, p).toString('base64url')}`;
}

export async function verifyProof(secrets: SecretsAdapter, secretName: string, p: ProofInput, observed: readonly string[]): Promise<boolean> {
  const { versions } = await secrets.get(secretName);
  const wanted = versions.map((v) => mac(v.value, p));
  let ok = false;
  for (const txt of observed) {
    const m = /^kiorly-verify=([A-Za-z0-9_-]{43})$/.exec(txt.trim().replace(/^"|"$/g, ''));
    if (!m) continue;
    const got = Buffer.from(m[1] as string, 'base64url');
    for (const w of wanted) if (got.length === w.length && timingSafeEqual(got, w)) ok = true; // no early exit: constant work per candidate
  }
  return ok;
}
