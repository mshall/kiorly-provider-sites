import type { SealedSnapshot } from '@kiorly/provider-sites-site-model';
import type { ActivePointer, HostEntry, LocaleContent, PublishJob, SiteContent, SiteHost, SiteRecord, JobStatus } from './types.js';

/** Where the draft content comes from (the editor/Provider Services side). Returns the ALREADY allowlisted public projection, never a database row. */
export interface SiteSource {
  load(siteRef: string): Promise<SiteContent | null | 'UNAVAILABLE'>;
}

/** Media consent at publish time. Anything not GRANTED fails the publish closed. */
export type ConsentState = 'GRANTED' | 'WITHDRAWN' | 'UNKNOWN';
export interface ConsentCheck {
  verify(siteRef: string, mediaHandles: readonly string[]): Promise<Readonly<Record<string, ConsentState>> | 'UNAVAILABLE'>;
}

/** The primary serving host of a site and its binding epoch, from the host registry. A site with no ACTIVE primary host cannot be published. */
export interface HostDirectory {
  primary(siteRef: string): Promise<SiteHost | null>;
  /** Every host that holds the site now (primary and aliases): a take-down tombstones all of them, not only the one the last publish wrote. */
  allHosts(siteRef: string): Promise<string[]>;
}

/**
 * Write side of the snapshot store. Structural contract (mailbox REQUEST W276 to W275): the storage engine's adapters satisfy it, the publisher does not import them.
 * - `putImmutable`: create-if-absent; `meta.bindingEpoch` is the host's epoch at publication time (the data plane compares it with the current binding, so a snapshot cannot outlive a reassignment of its host). Same key and same hash is `EXISTS_SAME` (idempotent retry); same key with other content throws (CORRUPT), never overwrites.
 * - `activate`: ONE atomic pointer swap per site. It writes the active pointer and the host entries together or not at all, and only when the current active version
 *   equals `expectedActiveVersion` (null = no active version). A reader sees the old complete version or the new complete version, never a mixture.
 * - `tombstone` and `deleteHostEntry` are idempotent.
 */
export interface SnapshotWriter {
  putImmutable(key: string, sealed: SealedSnapshot, meta: { bindingEpoch: number }): Promise<'CREATED' | 'EXISTS_SAME'>;
  getImmutable(key: string): Promise<unknown | null>;
  activate(a: { siteRef: string; expectedActiveVersion: number | null; next: ActivePointer; hostEntries: readonly HostEntry[] }): Promise<{ ok: true } | { ok: false; reason: 'CONFLICT'; activeVersion: number | null }>;
  readActive(siteRef: string): Promise<ActivePointer | null>;
  tombstone(siteRef: string, hosts: readonly string[], state: 'SUSPENDED' | 'UNPUBLISHED' | 'LAPSED'): Promise<void>;
  deleteHostEntry(host: string): Promise<void>;
  listVersions(siteRef: string): Promise<number[]>;
}

export type RevocationReason = 'SUSPENDED' | 'UNPUBLISHED' | 'CONSENT_WITHDRAWN' | 'LAPSED' | 'ARCHIVED';
/**
 * Signed revocation feed (W275). `upToVersion` revokes every version up to and including it, so a version allocated before a suspension but activated after it
 * is still denied; a version allocated afterwards (a deliberate new publish) is not.
 */
export interface RevocationPort {
  revoke(e: { siteRef: string; reason: RevocationReason; upToVersion: number }): Promise<{ committedAtMs: number }>;
  isRevoked(siteRef: string, publicationVersion: number): Promise<boolean>;
}

/** Cache purge hook (the CDN adapter plus `packages/purge-order`, owned by the storage lane). Best effort: serving never depends on it (every page revalidates). */
export interface PurgeRequester {
  requestPurge(r: { siteRef: string; hosts: readonly string[]; committedAtMs: number }): Promise<void>;
}

/** Draft preview storage. Never reachable from a public host. */
export interface PreviewStore {
  put(siteRef: string, previewId: string, sealed: readonly SealedSnapshot[], expiresAt: number): Promise<void>;
  get(siteRef: string, previewId: string): Promise<readonly SealedSnapshot[] | null>;
}

export interface NewJob {
  siteRef: string; sourceRevision: string; force: boolean; rollbackToVersion: number | null; requestedBy: string; correlationId: string;
}

/** Durable job queue, site records and version counter. One database or table set; every method is atomic. */
export interface PublishStore {
  getSite(siteRef: string): Promise<SiteRecord | null>;
  /** Compare-and-set on `revision` (null = create only if absent). */
  putSite(rec: SiteRecord, expectedRevision: number | null): Promise<'OK' | 'CONFLICT'>;
  /** Atomic, monotonic, never reused (gaps allowed). */
  nextVersion(siteRef: string): Promise<number>;
  peekVersion(siteRef: string): Promise<number>;
  /** Highest job sequence number issued so far (0 = none). */
  lastJobSeq(): Promise<number>;
  enqueue(j: NewJob, now: number): Promise<{ job: PublishJob; deduped: boolean }>;
  /** Claims the oldest due job (QUEUED, RETRY_WAIT, or RUNNING with an expired lease); increments `attempts` and `fence`. */
  claim(now: number, workerId: string, leaseMs: number): Promise<PublishJob | null>;
  finish(jobId: string, fence: number, patch: Partial<Pick<PublishJob, 'status' | 'nextRunAt' | 'lastErrorCode' | 'result' | 'finishedAt'>>): Promise<'OK' | 'FENCED'>;
  getJob(jobId: string): Promise<PublishJob | null>;
  listJobs(status: JobStatus): Promise<PublishJob[]>;
  listSites(): Promise<SiteRecord[]>;
  /** Reset a DEAD job to QUEUED with fresh attempts (reconciliation or an operator). */
  redrive(jobId: string, now: number): Promise<boolean>;
}

export type { LocaleContent };
