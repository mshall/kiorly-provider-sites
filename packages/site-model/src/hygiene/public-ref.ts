import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Per-site pseudonymous public handles (revocation design section 2.7). `publicRef = pub_ + base32(HMAC-SHA256(siteSecret, label + id))`.
 * The projection step mints them; the model keeps internal ids private. Without the per-site secret a handle cannot be linked back to
 * (or forged for) an internal id, and handles of different sites are unrelated even for the same internal id.
 */
export const PUBLIC_REF_PREFIX = 'pub_';
export const MEDIA_HANDLE_PREFIX = 'med_';
/** Minimum secret length in bytes. Shorter secrets are refused rather than silently accepted. */
export const MIN_SITE_SECRET_BYTES = 32;

const LABEL_SITE = 'kiorly.publicref.v1\u0000site\u0000';
const LABEL_MEDIA = 'kiorly.publicref.v1\u0000media\u0000';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** 16 bytes of MAC = 26 base32 characters, inside the snapshot contract range `[a-z0-9]{8,32}`. */
const MAC_BYTES = 16;

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

function mint(prefix: string, label: string, internalId: string, siteSecret: Uint8Array): string {
  if (typeof internalId !== 'string' || internalId.length === 0 || internalId.length > 256) throw new Error('publicRef: internal id required');
  if (!(siteSecret instanceof Uint8Array) || siteSecret.length < MIN_SITE_SECRET_BYTES) throw new Error(`publicRef: site secret of at least ${MIN_SITE_SECRET_BYTES} bytes required`);
  const mac = createHmac('sha256', siteSecret).update(label + internalId, 'utf8').digest().subarray(0, MAC_BYTES);
  return prefix + base32(mac);
}

/** Opaque public handle of a site. Deterministic for (internalSiteId, siteSecret). */
export const mintPublicRef = (internalSiteId: string, siteSecret: Uint8Array): string => mint(PUBLIC_REF_PREFIX, LABEL_SITE, internalSiteId, siteSecret);

/** Opaque public handle of a media item, scoped to its site by the site secret. */
export const mintMediaHandle = (internalMediaId: string, siteSecret: Uint8Array): string => mint(MEDIA_HANDLE_PREFIX, LABEL_MEDIA, internalMediaId, siteSecret);

/** Constant-time check that `handle` is the handle of `internalSiteId` under `siteSecret`. Wrong shape, wrong id or wrong secret: false. */
export function verifyPublicRef(handle: string, internalSiteId: string, siteSecret: Uint8Array): boolean {
  let expected: string;
  try { expected = mintPublicRef(internalSiteId, siteSecret); } catch { return false; }
  const a = Buffer.from(handle, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
