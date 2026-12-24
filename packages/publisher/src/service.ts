import { canTransition } from './lifecycle.js';
import type { PublisherDeps } from './deps.js';
import { PublishError, permanent } from './errors.js';
import { buildSnapshots, imageHandles } from './build.js';
import { negotiate } from './compat.js';
import { mutateSite, withLifecycle } from './site-record.js';
import type { ActivePointer, PublishJob, SiteLifecycle, SiteRecord } from './types.js';
import type { RevocationReason } from './ports.js';

const REF = /^pub_[a-z0-9]{8,32}$/;
const iso = (ms: number): string => new Date(ms).toISOString();

export interface SubmitRequest { siteRef: string; sourceRevision: string; requestedBy: string; correlationId: string; force?: boolean }

export interface SiteStatus {
  site: SiteRecord | null;
  active: Pick<ActivePointer, 'publicationVersion' | 'activatedAt' | 'validUntil' | 'degraded' | 'hosts'> | null;
  activeUnavailable: boolean;
  queue: { queued: number; retryWait: number; running: number; dead: number };
}

/**
 * The control surface of the publisher. Every method is cheap and idempotent: `submit` only records the request (the heavy work runs in workers),
 * and the take-down methods record the INTENT first (so the reconciler can finish a half-applied one), then revoke, then tombstone, then purge.
 */
export class PublisherService {
  constructor(private readonly d: PublisherDeps) {}

  /** Queue a publish. Cheap: no content is loaded here. In-flight duplicates of the same (site, source revision) collapse into one job. */
  async submit(r: SubmitRequest): Promise<{ job: PublishJob; deduped: boolean }> {
    if (!REF.test(r.siteRef)) throw permanent('SITE_UNKNOWN', 'invalid site reference');
    await mutateSite(this.d, r.siteRef, (cur) => cur, true);
    const res = await this.d.store.enqueue({ siteRef: r.siteRef, sourceRevision: r.sourceRevision, force: r.force ?? false, rollbackToVersion: null, requestedBy: r.requestedBy, correlationId: r.correlationId }, this.d.clock.now());
    this.d.metrics.inc('publisher_submissions_total', { deduped: String(res.deduped) });
    if (!res.deduped) await this.d.audit.append({ actor: r.requestedBy, action: 'PUBLISH_REQUESTED', siteRef: r.siteRef, jobId: res.job.jobId, detail: { sourceRevision: r.sourceRevision.slice(0, 64) } });
    return res;
  }

  /** Re-publish an earlier version as a NEW version. Refused for revoked versions; consent, entitlement and renderer compatibility are re-checked by the worker. */
  async rollback(siteRef: string, toVersion: number, requestedBy: string, correlationId: string): Promise<PublishJob> {
    const site = await this.d.store.getSite(siteRef);
    if (!site) throw permanent('SITE_UNKNOWN', 'unknown site');
    if (!site.history.some((h) => h.version === toVersion)) throw permanent('ROLLBACK_REFUSED', 'version is not in the rollback history');
    const { job } = await this.d.store.enqueue({ siteRef, sourceRevision: `rollback-${toVersion}`, force: true, rollbackToVersion: toVersion, requestedBy, correlationId }, this.d.clock.now());
    await this.d.audit.append({ actor: requestedBy, action: 'ROLLBACK_REQUESTED', siteRef, jobId: job.jobId, version: toVersion });
    return job;
  }

  /** Builds the sealed snapshots of the current draft and stores them where only the preview endpoint can read them. Never writes a host entry or a pointer. */
  async createPreview(siteRef: string, actor: string): Promise<{ previewId: string; version: number; expiresAt: number; degraded: string[] }> {
    const d = this.d;
    const site = await d.store.getSite(siteRef);
    if (!site) throw permanent('SITE_UNKNOWN', 'unknown site');
    if (site.lifecycle === 'SUSPENDED' || site.lifecycle === 'ARCHIVED') throw permanent('PUBLISH_BLOCKED', `site is ${site.lifecycle}`);
    const content = await d.source.load(siteRef);
    if (content === null || content === 'UNAVAILABLE') throw new PublishError(content === null ? 'PERMANENT' : 'TRANSIENT', content === null ? 'SITE_UNKNOWN' : 'SOURCE_UNAVAILABLE', 'no content');
    const host = await d.hosts.primary(siteRef);
    if (!host) throw permanent('NO_ACTIVE_HOST', 'no active primary host');
    const neg = negotiate(content.locales, await d.probe.probe());
    const version = (await d.store.peekVersion(siteRef)) + 1; // not reserved: a preview is never addressable by a host
    const sealed = buildSnapshots({ publicRef: siteRef, entitlement: { ...content.entitlement, state: 'ACTIVE' }, locales: neg.locales }, host.host, version, d.clock.now(), d.config.previewTtlMs);
    const previewId = `prv_${d.clock.now().toString(36)}${sealed[0]?.hash.slice(7, 15) ?? ''}`;
    const expiresAt = d.clock.now() + d.config.previewTtlMs;
    await d.previews.put(siteRef, previewId, sealed, expiresAt);
    await mutateSite(d, siteRef, (cur) => (cur.lifecycle === 'DRAFT' || cur.lifecycle === 'FAILED' ? withLifecycle(cur, 'PREVIEW') : null));
    await d.audit.append({ actor, action: 'PREVIEW_CREATED', siteRef, version, detail: { images: imageHandles(neg.locales).length } });
    return { previewId, version, expiresAt, degraded: neg.degraded };
  }

  suspend(siteRef: string, actor: string, reason: Extract<RevocationReason, 'SUSPENDED' | 'LAPSED'> = 'SUSPENDED'): Promise<void> { return this.takeDown(siteRef, actor, 'SUSPENDED', reason, reason === 'LAPSED' ? 'LAPSED' : 'SUSPENDED'); }
  unpublish(siteRef: string, actor: string): Promise<void> { return this.takeDown(siteRef, actor, 'DRAFT', 'UNPUBLISHED', 'UNPUBLISHED'); }
  archive(siteRef: string, actor: string): Promise<void> { return this.takeDown(siteRef, actor, 'ARCHIVED', 'ARCHIVED', 'UNPUBLISHED'); }

  /** Lifts a suspension. The old content is NOT restored: the site returns to DRAFT and a fresh publish (with fresh entitlement, consent and compatibility checks) creates a version above the revoked ones. */
  async resume(siteRef: string, actor: string): Promise<void> {
    const d = this.d;
    const seq = await d.store.lastJobSeq();
    await mutateSite(d, siteRef, (cur) => {
      if (cur.lifecycle !== 'SUSPENDED') throw permanent('PUBLISH_BLOCKED', `site is ${cur.lifecycle}, not SUSPENDED`);
      return { ...withLifecycle(cur, 'DRAFT') as SiteRecord, blockJobsThroughSeq: seq };
    });
    await d.audit.append({ actor, action: 'RESUMED', siteRef, from: 'SUSPENDED', to: 'DRAFT' });
    await d.events.emit({ eventId: `${siteRef}:resumed:${d.clock.now()}`, type: 'site.resumed', siteRef, at: iso(d.clock.now()) });
  }

  private async takeDown(siteRef: string, actor: string, to: SiteLifecycle, reason: RevocationReason, tombstone: 'SUSPENDED' | 'UNPUBLISHED' | 'LAPSED'): Promise<void> {
    const d = this.d;
    const t0 = d.clock.now();
    const seq = await d.store.lastJobSeq();
    // 1 intent first: from here on no queued or running publish can activate (pipeline re-checks it), and the reconciler can finish a half-applied take-down.
    const before = await mutateSite(d, siteRef, (cur) => {
      if (cur.lifecycle === to) return cur;
      if (!canTransition(cur.lifecycle, to)) throw permanent('PUBLISH_BLOCKED', `illegal lifecycle transition ${cur.lifecycle} -> ${to}`);
      return { ...cur, lifecycle: to, blockJobsThroughSeq: seq };
    });
    // 2 revocation commits BEFORE anything else changes (revocation first), covering every version allocated so far, including one still in flight.
    const upTo = await d.store.peekVersion(siteRef);
    const rev = await d.revocations.revoke({ siteRef, reason, upToVersion: upTo });
    // 3 tombstone the host entries (idempotent), 4 purge (best effort).
    const active = await d.writer.readActive(siteRef);
    const hosts = [...new Set([...(active?.hosts ?? []), ...(await d.hosts.allHosts(siteRef))])];
    if (hosts.length > 0) await d.writer.tombstone(siteRef, hosts, tombstone);
    await d.purger.requestPurge({ siteRef, hosts, committedAtMs: rev.committedAtMs }).catch(() => d.metrics.inc('publisher_purge_failed_total'));
    d.metrics.observe('publisher_takedown_ms', d.clock.now() - t0, { reason });
    await d.audit.append({ actor, action: `TAKEDOWN_${reason}`, siteRef, from: before?.lifecycle, to, version: upTo });
    await d.events.emit({ eventId: `${siteRef}:${reason}:${rev.committedAtMs}`, type: reason === 'UNPUBLISHED' ? 'site.unpublished' : reason === 'ARCHIVED' ? 'site.archived' : 'site.suspended', siteRef, at: iso(d.clock.now()) });
  }

  /** Publishing status and operational visibility for one site. */
  async status(siteRef: string): Promise<SiteStatus> {
    const d = this.d;
    const site = await d.store.getSite(siteRef);
    let active: SiteStatus['active'] = null;
    let activeUnavailable = false;
    try {
      const a = await d.writer.readActive(siteRef);
      if (a) active = { publicationVersion: a.publicationVersion, activatedAt: a.activatedAt, validUntil: a.validUntil, degraded: a.degraded, hosts: a.hosts };
    } catch { activeUnavailable = true; }
    const count = async (s: Parameters<typeof d.store.listJobs>[0]): Promise<number> => (await d.store.listJobs(s)).filter((j) => j.siteRef === siteRef).length;
    return { site, active, activeUnavailable, queue: { queued: await count('QUEUED'), retryWait: await count('RETRY_WAIT'), running: await count('RUNNING'), dead: await count('DEAD') } };
  }
}
