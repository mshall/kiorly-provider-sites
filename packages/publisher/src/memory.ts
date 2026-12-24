import { Faults } from '@kiorly/provider-sites-cloud-adapters';
import { verifySealed, type SealedSnapshot } from '@kiorly/provider-sites-site-model';
import type { ConsentCheck, ConsentState, HostDirectory, NewJob, PreviewStore, PublishStore, PurgeRequester, RevocationPort, RevocationReason, SiteSource, SnapshotWriter } from './ports.js';
import type { ActivePointer, HostEntry, JobStatus, PublishJob, SiteContent, SiteHost, SiteRecord } from './types.js';
import type { RendererCapabilities, RendererProbe } from './compat.js';

/** In-memory doubles. They implement the SAME semantics a production adapter must (CAS, create-if-absent, fencing) so the engine tests prove the engine, and a conformance suite can be pointed at a real adapter. */

export class MemorySnapshotWriter implements SnapshotWriter {
  readonly faults = new Faults();
  readonly objects = new Map<string, SealedSnapshot>();
  readonly actives = new Map<string, ActivePointer>();
  readonly hostEntries = new Map<string, HostEntry>();
  private readonly hostOf = new Map<string, string>();

  readonly metas = new Map<string, { bindingEpoch: number }>();
  async putImmutable(key: string, sealed: SealedSnapshot, meta: { bindingEpoch: number }): Promise<'CREATED' | 'EXISTS_SAME'> {
    await this.faults.check('store.putImmutable');
    const ex = this.objects.get(key);
    if (ex) {
      if (ex.hash === sealed.hash) return 'EXISTS_SAME';
      throw new Error(`CORRUPT: ${key} exists with other content`);
    }
    this.objects.set(key, sealed);
    this.metas.set(key, { ...meta });
    return 'CREATED';
  }
  async getImmutable(key: string): Promise<unknown | null> {
    await this.faults.check('store.getImmutable');
    return this.objects.get(key)?.snapshot ?? null;
  }
  async activate(a: Parameters<SnapshotWriter['activate']>[0]): ReturnType<SnapshotWriter['activate']> {
    await this.faults.check('store.activate');
    const cur = this.actives.get(a.siteRef) ?? null;
    const curV = cur?.publicationVersion ?? null;
    if (curV !== a.expectedActiveVersion) return { ok: false, reason: 'CONFLICT', activeVersion: curV };
    if (curV !== null && a.next.publicationVersion <= curV) return { ok: false, reason: 'CONFLICT', activeVersion: curV };
    // Single atomic step: pointer and host entries move together.
    this.actives.set(a.siteRef, a.next);
    for (const e of a.hostEntries) { this.hostEntries.set(e.host, e); this.hostOf.set(e.host, a.siteRef); }
    return { ok: true };
  }
  async readActive(siteRef: string): Promise<ActivePointer | null> { await this.faults.check('store.readActive'); return this.actives.get(siteRef) ?? null; }
  async tombstone(siteRef: string, hosts: readonly string[], state: 'SUSPENDED' | 'UNPUBLISHED' | 'LAPSED'): Promise<void> {
    await this.faults.check('store.tombstone');
    for (const h of hosts) { const e = this.hostEntries.get(h); if (e && e.siteRef === siteRef) this.hostEntries.set(h, { ...e, state }); }
  }
  async deleteHostEntry(host: string): Promise<void> { await this.faults.check('store.deleteHostEntry'); this.hostEntries.delete(host); this.hostOf.delete(host); }
  async listVersions(siteRef: string): Promise<number[]> {
    await this.faults.check('store.listVersions');
    const prefix = `sites/${siteRef}/v`;
    return [...new Set([...this.objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => Number(k.slice(prefix.length).split('/')[0])))].sort((a, b) => a - b);
  }
  /** Test helper: a host is served iff its entry is ACTIVE, the snapshot exists, and the hash verifies (what the data plane checks). */
  servedVersion(host: string): number | null {
    const e = this.hostEntries.get(host);
    if (!e || e.state !== 'ACTIVE') return null;
    const o = this.objects.get(`sites/${e.siteRef}/v${e.publicationVersion}/${e.locale}.json`);
    return o && verifySealed(e.snapshotHash, o.snapshot) ? e.publicationVersion : null;
  }
}

export class MemoryRevocations implements RevocationPort {
  readonly faults = new Faults();
  readonly events: { siteRef: string; reason: RevocationReason; upToVersion: number; committedAtMs: number }[] = [];
  constructor(private readonly nowMs: () => number) {}
  async revoke(e: { siteRef: string; reason: RevocationReason; upToVersion: number }): Promise<{ committedAtMs: number }> {
    await this.faults.check('revocation.revoke');
    const committedAtMs = this.nowMs();
    this.events.push({ ...e, committedAtMs });
    return { committedAtMs };
  }
  async isRevoked(siteRef: string, version: number): Promise<boolean> {
    await this.faults.check('revocation.isRevoked');
    return this.events.some((x) => x.siteRef === siteRef && version <= x.upToVersion);
  }
}

export class MemoryPurger implements PurgeRequester {
  readonly faults = new Faults();
  readonly requests: { siteRef: string; hosts: readonly string[]; committedAtMs: number }[] = [];
  async requestPurge(r: { siteRef: string; hosts: readonly string[]; committedAtMs: number }): Promise<void> { await this.faults.check('purge.request'); this.requests.push(r); }
}

export class MemoryPreviewStore implements PreviewStore {
  private readonly m = new Map<string, { sealed: readonly SealedSnapshot[]; expiresAt: number }>();
  constructor(private readonly nowMs: () => number) {}
  async put(siteRef: string, previewId: string, sealed: readonly SealedSnapshot[], expiresAt: number): Promise<void> { this.m.set(`${siteRef}/${previewId}`, { sealed, expiresAt }); }
  async get(siteRef: string, previewId: string): Promise<readonly SealedSnapshot[] | null> {
    const v = this.m.get(`${siteRef}/${previewId}`);
    return v && v.expiresAt > this.nowMs() ? v.sealed : null;
  }
}

export class MemorySource implements SiteSource {
  readonly faults = new Faults();
  readonly sites = new Map<string, SiteContent>();
  async load(siteRef: string): Promise<SiteContent | null | 'UNAVAILABLE'> {
    try { await this.faults.check('source.load'); } catch { return 'UNAVAILABLE'; }
    const c = this.sites.get(siteRef);
    return c ? structuredClone(c) : null;
  }
}

export class MemoryConsent implements ConsentCheck {
  readonly faults = new Faults();
  readonly states = new Map<string, ConsentState>();
  async verify(_siteRef: string, handles: readonly string[]): Promise<Readonly<Record<string, ConsentState>> | 'UNAVAILABLE'> {
    try { await this.faults.check('consent.verify'); } catch { return 'UNAVAILABLE'; }
    return Object.fromEntries(handles.map((h) => [h, this.states.get(h) ?? 'UNKNOWN']));
  }
}

export class MemoryHostDirectory implements HostDirectory {
  readonly hosts = new Map<string, SiteHost>();
  async primary(siteRef: string): Promise<SiteHost | null> { return this.hosts.get(siteRef) ?? null; }
  readonly aliases = new Map<string, string[]>();
  async allHosts(siteRef: string): Promise<string[]> { const p = this.hosts.get(siteRef); return [...(p ? [p.host] : []), ...(this.aliases.get(siteRef) ?? [])]; }
}

export class MemoryProbe implements RendererProbe {
  caps: RendererCapabilities | 'UNAVAILABLE' = 'UNAVAILABLE';
  async probe(): Promise<RendererCapabilities | 'UNAVAILABLE'> { return this.caps; }
}

/** Job store with the claim/lease/fence semantics of a real queue table (`SELECT ... FOR UPDATE SKIP LOCKED` or a conditional update). */
export class MemoryPublishStore implements PublishStore {
  readonly faults = new Faults();
  private readonly sites = new Map<string, SiteRecord>();
  private readonly counters = new Map<string, number>();
  private readonly jobs = new Map<string, PublishJob>();
  private seq = 0;

  async getSite(siteRef: string): Promise<SiteRecord | null> { await this.faults.check('jobs.getSite'); const s = this.sites.get(siteRef); return s ? structuredClone(s) : null; }
  async putSite(rec: SiteRecord, expectedRevision: number | null): Promise<'OK' | 'CONFLICT'> {
    await this.faults.check('jobs.putSite');
    const cur = this.sites.get(rec.siteRef);
    if ((cur?.revision ?? null) !== expectedRevision) return 'CONFLICT';
    this.sites.set(rec.siteRef, structuredClone({ ...rec, revision: (expectedRevision ?? 0) + 1 }));
    return 'OK';
  }
  async nextVersion(siteRef: string): Promise<number> { await this.faults.check('jobs.nextVersion'); const n = (this.counters.get(siteRef) ?? 0) + 1; this.counters.set(siteRef, n); return n; }
  async peekVersion(siteRef: string): Promise<number> { return this.counters.get(siteRef) ?? 0; }
  async lastJobSeq(): Promise<number> { return this.seq; }
  async enqueue(j: NewJob, now: number): Promise<{ job: PublishJob; deduped: boolean }> {
    await this.faults.check('jobs.enqueue');
    const inflight = [...this.jobs.values()].find((x) => x.siteRef === j.siteRef && x.sourceRevision === j.sourceRevision && x.force === j.force && x.rollbackToVersion === j.rollbackToVersion && ['QUEUED', 'RUNNING', 'RETRY_WAIT'].includes(x.status));
    if (inflight) return { job: structuredClone(inflight), deduped: true };
    const job: PublishJob = {
      jobId: `job-${++this.seq}`, seq: this.seq, ...j, status: 'QUEUED', attempts: 0, redrives: 0, nextRunAt: now, leaseOwner: null, leaseUntil: null, fence: 0,
      lastErrorCode: null, result: null, createdAt: now, finishedAt: null,
    };
    this.jobs.set(job.jobId, job);
    return { job: structuredClone(job), deduped: false };
  }
  async claim(now: number, workerId: string, leaseMs: number): Promise<PublishJob | null> {
    await this.faults.check('jobs.claim');
    const due = [...this.jobs.values()]
      .filter((x) => ((x.status === 'QUEUED' || x.status === 'RETRY_WAIT') && x.nextRunAt <= now) || (x.status === 'RUNNING' && (x.leaseUntil ?? 0) <= now))
      .sort((a, b) => a.nextRunAt - b.nextRunAt || a.createdAt - b.createdAt)[0];
    if (!due) return null;
    due.status = 'RUNNING'; due.attempts += 1; due.fence += 1; due.leaseOwner = workerId; due.leaseUntil = now + leaseMs;
    return structuredClone(due);
  }
  async finish(jobId: string, fence: number, patch: Parameters<PublishStore['finish']>[2]): Promise<'OK' | 'FENCED'> {
    await this.faults.check('jobs.finish');
    const j = this.jobs.get(jobId);
    if (!j || j.fence !== fence || j.status !== 'RUNNING') return 'FENCED';
    Object.assign(j, patch);
    if (j.status !== 'RUNNING') { j.leaseOwner = null; j.leaseUntil = null; }
    return 'OK';
  }
  async getJob(jobId: string): Promise<PublishJob | null> { const j = this.jobs.get(jobId); return j ? structuredClone(j) : null; }
  async listJobs(status: JobStatus): Promise<PublishJob[]> { return [...this.jobs.values()].filter((j) => j.status === status).map((j) => structuredClone(j)); }
  async listSites(): Promise<SiteRecord[]> { return [...this.sites.values()].map((s) => structuredClone(s)); }
  async redrive(jobId: string, now: number): Promise<boolean> {
    const j = this.jobs.get(jobId);
    if (!j || j.status !== 'DEAD') return false;
    Object.assign(j, { status: 'QUEUED', attempts: 0, redrives: j.redrives + 1, nextRunAt: now, lastErrorCode: null, finishedAt: null });
    return true;
  }
}
