import { STALE_WINDOW_MS } from './targets.js';
import { revocationCoversVersion, type RevocationEvent } from './events.js';

/**
 * Serve decision for one request: a pure function, so every rule is a testable requirement.
 * Rules (design sections 5.2 and 12, founder targets of 24 Dec 2026):
 *  1. A known revocation always wins: the 24 h stale window never overrides it.
 *  2. A host bound to another site never shows the previous tenant's content (domain reassignment).
 *  3. Fail closed: authorization (entitlement) or consent that cannot be established means deny (or, for one image, drop that image).
 *  4. Ordinary content may be served stale, but only inside the bounded stale window.
 */
export interface SnapshotMeta {
  siteRef: string;
  host: string;
  publicationVersion: number;
  publishedAtMs: number;
  validUntilMs: number;
  /** Entitlement state recorded when the snapshot was sealed. Anything but ACTIVE denies. */
  entitlementState: string | undefined;
  media: { handle: string; consent: string | undefined }[];
}

export interface HostBinding {
  host: string;
  /** Site the host currently belongs to. */
  siteRef: string;
  /** Raised on every reassignment; a cached binding with a lower epoch is stale. */
  bindingEpoch: number;
}

export interface ServeInput {
  nowMs: number;
  requestHost: string;
  snapshot: SnapshotMeta | null;
  /** Current host binding as last read by the node. `null` = host unknown, `'UNAVAILABLE'` = could not be read at all. */
  binding: HostBinding | null | 'UNAVAILABLE';
  /** Epoch at which the snapshot's tenant held the host (from the snapshot's cache entry). */
  snapshotBindingEpoch: number | undefined;
  /** Revocations this node has received and not yet superseded. */
  revocations: readonly RevocationEvent[];
}

export type ServeDecision =
  | { action: 'SERVE'; deniedMedia: string[]; stale: boolean; reason: string }
  | { action: 'DENY'; reason: string };

const deny = (reason: string): ServeDecision => ({ action: 'DENY', reason });

export function decideServe(i: ServeInput): ServeDecision {
  if (!Number.isFinite(i.nowMs)) return deny('clock unavailable (fail closed)');
  const s = i.snapshot;
  if (!s) return deny('no snapshot');

  // Rule 1: revocations. Checked before any freshness reasoning, so staleness can never outrank them.
  const deniedMedia: string[] = [];
  for (const e of i.revocations) {
    if (e.siteRef !== s.siteRef) continue;
    switch (e.type) {
      case 'site.suspended': case 'site.unpublished':
        // Scoped by `upToVersion` when present: a version published after the suspension (resume, republish) is not covered. Unscoped or malformed means every version.
        if (revocationCoversVersion(e, s.publicationVersion)) return deny(`revoked: ${e.type}`);
        break;
      case 'site.deleted': case 'site.emergency_takedown':
        return deny(`revoked: ${e.type}`);
      case 'entitlement.changed':
        if (e.state !== 'ACTIVE') return deny(`revoked: entitlement ${e.state}`);
        break;
      case 'domain.reassigned':
        if (e.host === i.requestHost || e.host === s.host) return deny('revoked: domain reassigned');
        break;
      case 'media.consent.withdrawn':
        deniedMedia.push(e.mediaHandle);
        break;
    }
  }

  // Rule 2: the host must still belong to the snapshot's tenant, at the epoch the snapshot was cached under.
  if (s.host !== i.requestHost) return deny('snapshot belongs to a different host');
  if (i.binding === 'UNAVAILABLE') return deny('host binding unavailable (fail closed)');
  if (i.binding === null) return deny('host not bound');
  if (i.binding.host !== i.requestHost || i.binding.siteRef !== s.siteRef) return deny('host now belongs to another site');
  if (i.snapshotBindingEpoch === undefined || i.binding.bindingEpoch !== i.snapshotBindingEpoch) return deny('host binding changed (epoch mismatch)');

  // Rule 3: authorization and consent must be established.
  if (s.entitlementState !== 'ACTIVE') return deny('authorization not established');
  for (const m of s.media) {
    if (m.consent !== 'GRANTED' && !deniedMedia.includes(m.handle)) deniedMedia.push(m.handle);
  }

  // Rule 4: bounded staleness for ordinary content.
  if (i.nowMs < s.publishedAtMs) return deny('snapshot from the future (fail closed)');
  if (i.nowMs <= s.validUntilMs) return { action: 'SERVE', deniedMedia, stale: false, reason: 'fresh' };
  if (i.nowMs - s.validUntilMs <= STALE_WINDOW_MS) return { action: 'SERVE', deniedMedia, stale: true, reason: 'stale within window' };
  return deny('stale window exceeded');
}
