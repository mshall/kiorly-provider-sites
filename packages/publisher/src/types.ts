import type { SnapshotBusiness, SnapshotPage, SnapshotTheme } from '@kiorly/provider-sites-site-model';

/** Lifecycle of a site as the publisher sees it. `FAILED` means "never published successfully and the last publish gave up": a published site whose republish fails stays PUBLISHED (it keeps serving its last good snapshot). */
export type SiteLifecycle = 'DRAFT' | 'PREVIEW' | 'PUBLISHED' | 'SUSPENDED' | 'FAILED' | 'ARCHIVED';

export interface LocaleContent {
  locale: string;
  title: string;
  description?: string | undefined;
  theme?: SnapshotTheme | undefined;
  business?: SnapshotBusiness | undefined;
  pages: SnapshotPage[];
}

/** Public projection of a site, already allowlisted by the owner of the editor (nothing private). The publisher re-validates it on sealing. */
export interface SiteContent {
  /** Opaque public handle (`pub_...`). */
  publicRef: string;
  entitlement: { state: 'ACTIVE' | 'GRACE' | 'LAPSED'; capabilities: string[] };
  /** First entry is the default locale (the one a host entry points at). */
  locales: LocaleContent[];
  /** How long a sealed snapshot may be served without a fresh one. Default 30 days; the refresh sweep republishes before it lapses. */
  validForMs?: number | undefined;
}

export interface SiteHost { host: string; bindingEpoch: number }

export interface SiteRecord {
  siteRef: string;
  lifecycle: SiteLifecycle;
  /** Optimistic concurrency token; every write states the revision it read. */
  revision: number;
  activeVersion: number | null;
  activeContentHash: string | null;
  /** Result of the most recent publish attempt, for status views. */
  lastPublish: { jobId: string; status: 'SUCCEEDED' | 'NOOP' | 'FAILED' | 'DEAD'; at: string; code?: string | undefined } | null;
  /** Publish jobs with a sequence number up to this are void (set when the site is suspended, unpublished, archived or resumed): a queued job cannot outlive a later decision. */
  blockJobsThroughSeq: number;
  /** Last published versions (newest last, at most 20) for rollback: the locales each one holds. */
  history: { version: number; contentHash: string; locales: string[]; at: string }[];
  updatedAt: string;
}

export type JobStatus = 'QUEUED' | 'RUNNING' | 'RETRY_WAIT' | 'SUCCEEDED' | 'NOOP' | 'DEAD';

export interface PublishJob {
  jobId: string;
  /** Global, strictly increasing enqueue order. */
  seq: number;
  siteRef: string;
  /** Opaque revision token of the draft the editor wants published; dedupes in-flight submissions. The CONTENT hash (the real idempotency key) is computed by the worker. */
  sourceRevision: string;
  /** Publish even when the content hash equals the active one (validity refresh). */
  force: boolean;
  /** Re-publish an earlier version's content as a new version (rollback). */
  rollbackToVersion: number | null;
  requestedBy: string;
  correlationId: string;
  status: JobStatus;
  attempts: number;
  redrives: number;
  nextRunAt: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  /** Raised on every claim; a finish with an old fence is refused (a worker that lost its lease cannot overwrite a newer outcome). */
  fence: number;
  lastErrorCode: string | null;
  result: { publicationVersion: number; contentHash: string; degraded: string[] } | null;
  createdAt: number;
  finishedAt: number | null;
}

/** What `activate` and `readActive` carry: the one pointer that makes a version live. */
export interface ActivePointer {
  siteRef: string;
  publicationVersion: number;
  contentHash: string;
  /** locale -> `sha256:` address of the sealed snapshot. */
  snapshotHashes: Record<string, string>;
  validUntil: string;
  activatedAt: string;
  jobId: string;
  /** Optional fields the renderer could not take when this version was built (`theme`, `business`); a sweep republishes once it can. */
  degraded: string[];
  /** Optional fields this version actually carries (`theme`, `business`). A renderer rolled back behind one of them would refuse the snapshot, so a sweep republishes without it. */
  emits: string[];
  /** Hosts whose entries this activation wrote (needed to tombstone them later). */
  hosts: string[];
  state: 'ACTIVE';
}

/** Same shape as the snapshot server's host map entry (`apps/snapshot-server/src/ports.ts`); the contract test pins it. */
export interface HostEntry {
  host: string;
  siteRef: string;
  publicationVersion: number;
  locale: string;
  bindingEpoch: number;
  state: 'ACTIVE' | 'SUSPENDED' | 'UNPUBLISHED' | 'LAPSED';
  snapshotHash: string;
}
