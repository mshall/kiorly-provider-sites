/** Read-side types of the snapshot data plane. The serving app re-exports them; the engine and the signed store implement them. */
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

export const HOST_STATES = ['ACTIVE', 'SUSPENDED', 'UNPUBLISHED', 'LAPSED'] as const;
