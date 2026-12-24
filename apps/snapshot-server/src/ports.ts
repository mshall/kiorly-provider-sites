import type { RevocationEvent } from '@kiorly/provider-sites-revocation';

// The read-side store types live with the storage engine (one definition, consumed here and implemented by the signed store and the fixture store).
export type { Unavailable, HostEntry, SnapshotRecord, SnapshotStore } from '@kiorly/provider-sites-snapshot-store';
import type { Unavailable } from '@kiorly/provider-sites-snapshot-store';

/** Revocations known for a site. In production this is the verified signed feed (`RevocationFeedClient`); the data plane has no control-plane dependency. */
export interface RevocationSource {
  activeFor(siteRef: string): Promise<readonly RevocationEvent[] | Unavailable>;
}

/**
 * Turns request headers into the verified visitor host, or null. The ingress contract v1 signs the host; the real verifier lands with the ingress step.
 * The default in server.ts rejects everything (fail closed), so an unconfigured container serves nothing.
 */
export type HostVerifier = (headers: Readonly<Record<string, string | string[] | undefined>>) => string | null;
