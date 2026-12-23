import type { RevocationEvent } from '@kiorly/provider-sites-revocation';

export type Unavailable = 'UNAVAILABLE';

/** Host map entry (design 5.2: `hosts/<canonicalHost>.json`). Written by the registry on every binding or publication change. */
export interface HostEntry {
  host: string;
  siteRef: string;
  publicationVersion: number;
  locale: string;
  /** Raised on every reassignment of the host. */
  bindingEpoch: number;
  /** Tombstone: anything but ACTIVE is never served. */
  state: 'ACTIVE' | 'SUSPENDED' | 'UNPUBLISHED' | 'LAPSED';
  /** Content address of the snapshot this entry points to; the server recomputes it. */
  snapshotHash: string;
}

export interface SnapshotRecord {
  /** The stored object, untrusted until validated and hash-checked. */
  object: unknown;
  /** Binding epoch the host held when this snapshot was published. */
  bindingEpoch: number;
}

/** Read port over the immutable snapshot store (object storage in production). Never writes. */
export interface SnapshotStore {
  getHostEntry(host: string): Promise<HostEntry | null | Unavailable>;
  getSnapshot(siteRef: string, publicationVersion: number, locale: string): Promise<SnapshotRecord | null | Unavailable>;
}

/** Revocations known for a site. In production this is fed by the signed event port; here it is an interface so the data plane has no control-plane dependency. */
export interface RevocationSource {
  activeFor(siteRef: string): Promise<readonly RevocationEvent[] | Unavailable>;
}

/**
 * Turns request headers into the verified visitor host, or null. The ingress contract v1 signs the host; the real verifier lands with the ingress step.
 * The default in server.ts rejects everything (fail closed), so an unconfigured container serves nothing.
 */
export type HostVerifier = (headers: Readonly<Record<string, string | string[] | undefined>>) => string | null;
