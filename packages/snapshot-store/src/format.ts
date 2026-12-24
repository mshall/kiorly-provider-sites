import { verifyEnvelope, type Keyring, type SignedEnvelope } from '@kiorly/provider-sites-signing';
import type { ObjectStoreAdapter } from './adapter.js';
import { HOST_STATES, type HostEntry } from './types.js';

/**
 * Object layout and signed documents (docs/STORAGE.md). Everything below the root is addressed by closed patterns, never by free text.
 *   hosts/<host>.json                      signed pointer (the activation pointer: one atomic object per host)
 *   hosts-log/<host>/<generation>.json     the same signed pointer, create-only: the arbiter of concurrent publishers and the audit trail
 *   sites/<ref>/v<N>/<locale>.json         the sealed snapshot (immutable, content addressed by `snapshotHash`)
 *   sites/<ref>/v<N>/<locale>.meta.json    signed manifest binding ref, version, locale, binding epoch and hash
 */
export const POINTER_PREFIX = 'kiorly.snapshot-pointer.v1\n';
export const MANIFEST_PREFIX = 'kiorly.snapshot-manifest.v1\n';

export const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const REF_RE = /^pub_[a-z0-9]{8,32}$/;
export const LOCALE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const KEY_RE = /^key_[a-z0-9]{4,32}$/;

export interface PointerDoc extends HostEntry { v: 1; keyId: string; signedAt: number; generation: number }
export interface ManifestDoc { v: 1; keyId: string; signedAt: number; siteRef: string; publicationVersion: number; locale: string; bindingEpoch: number; snapshotHash: string }

export const hostKey = (host: string): string => `hosts/${host}.json`;
export const logKey = (host: string, generation: number): string => `hosts-log/${host}/${String(generation).padStart(10, '0')}.json`;
export const objectKey = (ref: string, v: number, locale: string): string => `sites/${ref}/v${v}/${locale}.json`;
export const manifestKey = (ref: string, v: number, locale: string): string => `sites/${ref}/v${v}/${locale}.meta.json`;

const isInt = (n: unknown, min: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min;
const exact = (o: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(o).length === keys.length && keys.every((k) => k in o);

export function isPointerDoc(d: unknown): d is PointerDoc {
  if (d === null || typeof d !== 'object') return false;
  const o = d as Record<string, unknown>;
  return exact(o, ['v', 'keyId', 'signedAt', 'generation', 'host', 'siteRef', 'publicationVersion', 'locale', 'bindingEpoch', 'state', 'snapshotHash'])
    && o['v'] === 1 && typeof o['keyId'] === 'string' && KEY_RE.test(o['keyId']) && isInt(o['signedAt'], 1) && isInt(o['generation'], 1)
    && typeof o['host'] === 'string' && HOST_RE.test(o['host']) && typeof o['siteRef'] === 'string' && REF_RE.test(o['siteRef'])
    && isInt(o['publicationVersion'], 1) && typeof o['locale'] === 'string' && LOCALE_RE.test(o['locale']) && isInt(o['bindingEpoch'], 1)
    && (HOST_STATES as readonly unknown[]).includes(o['state']) && typeof o['snapshotHash'] === 'string' && HASH_RE.test(o['snapshotHash']);
}
export function isManifestDoc(d: unknown): d is ManifestDoc {
  if (d === null || typeof d !== 'object') return false;
  const o = d as Record<string, unknown>;
  return exact(o, ['v', 'keyId', 'signedAt', 'siteRef', 'publicationVersion', 'locale', 'bindingEpoch', 'snapshotHash'])
    && o['v'] === 1 && typeof o['keyId'] === 'string' && KEY_RE.test(o['keyId']) && isInt(o['signedAt'], 1)
    && typeof o['siteRef'] === 'string' && REF_RE.test(o['siteRef']) && isInt(o['publicationVersion'], 1) && typeof o['locale'] === 'string' && LOCALE_RE.test(o['locale'])
    && isInt(o['bindingEpoch'], 1) && typeof o['snapshotHash'] === 'string' && HASH_RE.test(o['snapshotHash']);
}

export const toHostEntry = (d: PointerDoc): HostEntry => ({ host: d.host, siteRef: d.siteRef, publicationVersion: d.publicationVersion, locale: d.locale, bindingEpoch: d.bindingEpoch, state: d.state, snapshotHash: d.snapshotHash });
export const encode = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

/** `invalid` covers every integrity failure (malformed JSON, bad shape, bad or unknown signature, revoked or expired key): never served, counted by reason. */
export type Read<T> = { kind: 'ok'; doc: T; etag: string; bytes: Uint8Array } | { kind: 'missing' } | { kind: 'invalid'; reason: string } | { kind: 'unavailable' };

async function readSigned<T extends { keyId: string; signedAt: number }>(adapter: ObjectStoreAdapter, ring: Keyring, key: string, prefix: string, purpose: 'snapshot', guard: (d: unknown) => d is T): Promise<Read<T>> {
  let got;
  try { got = await adapter.get(key); } catch { return { kind: 'unavailable' }; }
  if (!got) return { kind: 'missing' };
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(got.bytes)); } catch { return { kind: 'invalid', reason: 'MALFORMED' }; }
  const env = parsed as SignedEnvelope<unknown> | null;
  if (!env || typeof env !== 'object' || !guard(env.doc)) return { kind: 'invalid', reason: 'MALFORMED' };
  const v = verifyEnvelope<T>(prefix, env, ring, purpose, (d) => d.signedAt);
  return v.ok ? { kind: 'ok', doc: v.doc, etag: got.etag, bytes: got.bytes } : { kind: 'invalid', reason: v.reason };
}

export const readPointer = (a: ObjectStoreAdapter, ring: Keyring, key: string): Promise<Read<PointerDoc>> => readSigned(a, ring, key, POINTER_PREFIX, 'snapshot', isPointerDoc);
export const readManifest = (a: ObjectStoreAdapter, ring: Keyring, ref: string, v: number, locale: string): Promise<Read<ManifestDoc>> => readSigned(a, ring, manifestKey(ref, v, locale), MANIFEST_PREFIX, 'snapshot', isManifestDoc);
