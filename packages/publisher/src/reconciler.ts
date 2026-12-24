import { canUpgrade, mustDowngrade } from './compat.js';
import type { PublisherDeps } from './deps.js';
import type { PublishErrorCode } from './errors.js';
import { mutateSite } from './site-record.js';
import type { SiteRecord } from './types.js';

export interface ReconcileReport {
  /** RUNNING jobs whose lease expired (a worker died); the next claim takes them over. */
  stuck: number;
  redriven: string[];
  /** Site records repaired from the store pointer (activation succeeded but the record write was lost). */
  healed: string[];
  /** Sites that must NOT be served but whose store still said otherwise; tombstone and revocation were applied again. */
  retombstoned: string[];
  refreshQueued: string[];
  upgradeQueued: string[];
  /** Live versions carrying fields the (rolled back) renderer no longer supports; republished without them. */
  downgradeQueued: string[];
  /** Stored versions nothing references any more (report only: deleting data is never done here). */
  orphanVersions: Record<string, number[]>;
  anomalies: string[];
}

/** Dead-letter codes a machine may redrive: the cause was a dependency, not the content. Content problems wait for a human edit. */
const REDRIVABLE: readonly PublishErrorCode[] = ['STORE_UNAVAILABLE', 'SOURCE_UNAVAILABLE', 'CONSENT_UNAVAILABLE', 'CONFLICT_EXHAUSTED', 'UNEXPECTED', 'RENDERER_INCOMPATIBLE'];
const TAKEN_DOWN: readonly SiteRecord['lifecycle'][] = ['SUSPENDED', 'ARCHIVED'];

/**
 * The repair loop. Safe to run any time, from several processes (every step is idempotent or fenced). It enforces the one invariant that matters
 * most: the data plane never serves what the control plane says must not be served, even after a crash between two steps.
 */
export class Reconciler {
  constructor(private readonly d: PublisherDeps) {}

  async run(): Promise<ReconcileReport> {
    const d = this.d;
    const now = d.clock.now();
    const rep: ReconcileReport = { stuck: 0, redriven: [], healed: [], retombstoned: [], refreshQueued: [], upgradeQueued: [], downgradeQueued: [], orphanVersions: {}, anomalies: [] };

    rep.stuck = (await d.store.listJobs('RUNNING')).filter((j) => (j.leaseUntil ?? 0) <= now).length;

    const caps = await d.probe.probe();
    const sites = await d.store.listSites();
    const busy = new Set<string>();
    for (const s of ['QUEUED', 'RUNNING', 'RETRY_WAIT'] as const) for (const j of await d.store.listJobs(s)) busy.add(j.siteRef);

    for (const site of sites) {
      try {
        await this.site(site, caps, now, rep, busy);
      } catch (e) {
        rep.anomalies.push(`${site.siteRef}: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}`);
      }
    }

    for (const j of await d.store.listJobs('DEAD')) {
      const code = j.lastErrorCode as PublishErrorCode | null;
      if (!code || !REDRIVABLE.includes(code) || j.redrives >= d.config.redriveLimit || busy.has(j.siteRef)) continue;
      if (code === 'RENDERER_INCOMPATIBLE' && caps === 'UNAVAILABLE') continue;
      const site = await d.store.getSite(j.siteRef);
      if (!site || TAKEN_DOWN.includes(site.lifecycle) || j.seq <= site.blockJobsThroughSeq) continue;
      if (await d.store.redrive(j.jobId, now)) { rep.redriven.push(j.jobId); busy.add(j.siteRef); d.metrics.inc('publisher_redrives_total'); }
    }

    d.metrics.gauge('publisher_dlq_depth', (await d.store.listJobs('DEAD')).length);
    d.metrics.gauge('publisher_queue_depth', (await d.store.listJobs('QUEUED')).length + (await d.store.listJobs('RETRY_WAIT')).length);
    d.metrics.gauge('publisher_stuck_jobs', rep.stuck);
    if (rep.anomalies.length > 0) d.metrics.inc('publisher_reconcile_anomalies_total', {}, rep.anomalies.length);
    await d.audit.append({ actor: 'system:reconciler', action: 'RECONCILED', detail: { stuck: rep.stuck, redriven: rep.redriven.length, healed: rep.healed.length, retombstoned: rep.retombstoned.length, refresh: rep.refreshQueued.length, anomalies: rep.anomalies.length } });
    return rep;
  }

  private async site(site: SiteRecord, caps: Awaited<ReturnType<PublisherDeps['probe']['probe']>>, now: number, rep: ReconcileReport, busy: Set<string>): Promise<void> {
    const d = this.d;
    const ref = site.siteRef;
    const active = await d.writer.readActive(ref);

    if (active) {
      const revoked = await d.revocations.isRevoked(ref, active.publicationVersion);
      const mustBeDown = TAKEN_DOWN.includes(site.lifecycle) || revoked || ((site.lifecycle === 'DRAFT' || site.lifecycle === 'PREVIEW') && site.activeVersion === active.publicationVersion);
      if (mustBeDown) {
        if (!revoked) await d.revocations.revoke({ siteRef: ref, reason: site.lifecycle === 'ARCHIVED' ? 'ARCHIVED' : site.lifecycle === 'SUSPENDED' ? 'SUSPENDED' : 'UNPUBLISHED', upToVersion: Math.max(active.publicationVersion, await d.store.peekVersion(ref)) });
        await d.writer.tombstone(ref, [...new Set([...active.hosts, ...(await d.hosts.allHosts(ref))])], site.lifecycle === 'SUSPENDED' ? 'SUSPENDED' : 'UNPUBLISHED');
        rep.retombstoned.push(ref);
        d.metrics.inc('publisher_retombstoned_total');
        return;
      }
      // Activation succeeded and was not revoked: the pointer is the truth. Repair a lost record write.
      if (site.activeVersion !== active.publicationVersion && !TAKEN_DOWN.includes(site.lifecycle)) {
        await mutateSite(d, ref, (cur) => ({ ...cur, lifecycle: 'PUBLISHED', activeVersion: active.publicationVersion, activeContentHash: active.contentHash }));
        rep.healed.push(ref);
      }
      if (site.lifecycle === 'PUBLISHED' && !busy.has(ref)) {
        if (Date.parse(active.validUntil) - now < d.config.refreshBeforeMs) {
          await d.store.enqueue({ siteRef: ref, sourceRevision: `refresh-${active.publicationVersion}`, force: true, rollbackToVersion: null, requestedBy: 'system:reconciler', correlationId: `refresh-${ref}` }, now);
          rep.refreshQueued.push(ref);
        } else if (mustDowngrade(active.emits, caps)) {
          await d.store.enqueue({ siteRef: ref, sourceRevision: `downgrade-${active.publicationVersion}`, force: true, rollbackToVersion: null, requestedBy: 'system:reconciler', correlationId: `downgrade-${ref}` }, now);
          rep.downgradeQueued.push(ref);
        } else if (canUpgrade(active.degraded, caps)) {
          await d.store.enqueue({ siteRef: ref, sourceRevision: `upgrade-${active.publicationVersion}`, force: true, rollbackToVersion: null, requestedBy: 'system:reconciler', correlationId: `upgrade-${ref}` }, now);
          rep.upgradeQueued.push(ref);
        }
      }
      const keep = new Set(site.history.map((h) => h.version));
      keep.add(active.publicationVersion);
      const orphans = (await d.writer.listVersions(ref)).filter((v) => !keep.has(v));
      if (orphans.length > 0) rep.orphanVersions[ref] = orphans;
    } else if (site.lifecycle === 'PUBLISHED') {
      rep.anomalies.push(`${ref}: record says PUBLISHED but the store has no active version`);
      await mutateSite(d, ref, (cur) => ({ ...cur, lifecycle: 'FAILED' }));
    }
  }
}
