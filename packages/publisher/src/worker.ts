import type { PublisherDeps } from './deps.js';
import { classify, executePublish } from './pipeline.js';
import { backoffMs } from './retry.js';
import { mutateSite } from './site-record.js';
import type { PublishJob } from './types.js';

export type RunResult = { jobId: string; siteRef: string; outcome: 'PUBLISHED' | 'NOOP' | 'RETRY_WAIT' | 'DEAD' | 'FENCED'; code?: string };

/**
 * A stateless queue consumer. Run as many as the load needs, in any process: a claim takes a time-boxed lease and a fence, and every state change
 * is fenced, so a worker that stalls past its lease cannot overwrite the outcome of the worker that took over. There is no leader and no shared memory.
 */
export class PublishWorker {
  constructor(private readonly d: PublisherDeps, readonly workerId: string) {}

  async runOnce(): Promise<RunResult | null> {
    const d = this.d;
    const t0 = d.clock.now();
    const job = await d.store.claim(t0, this.workerId, d.config.leaseMs);
    if (!job) return null;
    d.metrics.observe('publisher_queue_lag_ms', Math.max(0, t0 - job.nextRunAt));
    try {
      const out = await executePublish(job, d);
      const status = out.kind === 'PUBLISHED' ? 'SUCCEEDED' : 'NOOP';
      const fin = await d.store.finish(job.jobId, job.fence, { status, finishedAt: d.clock.now(), lastErrorCode: null, result: { publicationVersion: out.version, contentHash: out.contentHash, degraded: out.degraded } });
      if (fin === 'FENCED') { d.metrics.inc('publisher_fenced_total'); return { jobId: job.jobId, siteRef: job.siteRef, outcome: 'FENCED' }; }
      if (out.kind === 'NOOP') await this.recordNoop(job);
      d.metrics.inc('publisher_jobs_total', { result: out.kind });
      d.metrics.observe('publisher_attempt_duration_ms', d.clock.now() - t0, { result: out.kind });
      await d.audit.append({ actor: 'system:publisher', action: out.kind === 'PUBLISHED' ? 'PUBLISHED' : 'PUBLISH_NOOP', siteRef: job.siteRef, jobId: job.jobId, version: out.version, contentHash: out.contentHash, detail: { degraded: out.degraded.join(',') || 'none', attempts: job.attempts } });
      if (out.kind === 'PUBLISHED') {
        await this.afterPublish(job, out.version);
      }
      return { jobId: job.jobId, siteRef: job.siteRef, outcome: out.kind };
    } catch (e) {
      return this.fail(job, classify(e), t0);
    }
  }

  async drain(max = 100): Promise<RunResult[]> {
    const out: RunResult[] = [];
    for (let i = 0; i < max; i++) { const r = await this.runOnce(); if (!r) break; out.push(r); }
    return out;
  }

  private async afterPublish(job: PublishJob, version: number): Promise<void> {
    const d = this.d;
    const active = await d.writer.readActive(job.siteRef).catch(() => null);
    // Purge is defence in depth only (pages revalidate on every use); a failed request is counted and left to the reconciler's refresh, never a failed publish.
    await d.purger.requestPurge({ siteRef: job.siteRef, hosts: active?.hosts ?? [], committedAtMs: d.clock.now() }).catch(() => d.metrics.inc('publisher_purge_failed_total'));
    await d.events.emit({ eventId: `${job.jobId}:published`, type: 'site.published', siteRef: job.siteRef, at: new Date(d.clock.now()).toISOString(), data: { version } }).catch(() => d.metrics.inc('publisher_event_failed_total'));
  }

  private async recordNoop(job: PublishJob): Promise<void> {
    const d = this.d;
    await mutateSite(d, job.siteRef, (cur) => ({ ...cur, lastPublish: { jobId: job.jobId, status: 'NOOP', at: new Date(d.clock.now()).toISOString() } })).catch(() => null);
  }

  private async fail(job: PublishJob, err: ReturnType<typeof classify>, t0: number): Promise<RunResult> {
    const d = this.d;
    const exhausted = job.attempts >= d.config.retry.maxAttempts;
    const dead = err.kind === 'PERMANENT' || exhausted;
    const patch = dead
      ? { status: 'DEAD' as const, lastErrorCode: err.code, finishedAt: d.clock.now() }
      : { status: 'RETRY_WAIT' as const, lastErrorCode: err.code, nextRunAt: d.clock.now() + backoffMs(d.config.retry, job.attempts, d.rng, err.retryAfterMs) };
    const fin = await d.store.finish(job.jobId, job.fence, patch);
    if (fin === 'FENCED') { d.metrics.inc('publisher_fenced_total'); return { jobId: job.jobId, siteRef: job.siteRef, outcome: 'FENCED', code: err.code }; }
    d.metrics.observe('publisher_attempt_duration_ms', d.clock.now() - t0, { result: dead ? 'DEAD' : 'RETRY' });
    if (!dead) {
      d.metrics.inc('publisher_retries_total', { code: err.code });
      await d.audit.append({ actor: 'system:publisher', action: 'PUBLISH_RETRY_SCHEDULED', siteRef: job.siteRef, jobId: job.jobId, detail: { code: err.code, attempts: job.attempts } });
      return { jobId: job.jobId, siteRef: job.siteRef, outcome: 'RETRY_WAIT', code: err.code };
    }
    d.metrics.inc('publisher_jobs_total', { result: 'DEAD' });
    d.metrics.gauge('publisher_dlq_depth', (await d.store.listJobs('DEAD')).length);
    await mutateSite(d, job.siteRef, (cur) => {
      // A site that never published becomes FAILED; a published site keeps serving its last good snapshot and only records the failure.
      const lifecycle = cur.lifecycle === 'DRAFT' || cur.lifecycle === 'PREVIEW' ? 'FAILED' : cur.lifecycle;
      return { ...cur, lifecycle, lastPublish: { jobId: job.jobId, status: 'DEAD', at: new Date(d.clock.now()).toISOString(), code: err.code } };
    }).catch(() => null);
    await d.audit.append({ actor: 'system:publisher', action: 'PUBLISH_DEAD_LETTERED', siteRef: job.siteRef, jobId: job.jobId, detail: { code: err.code, kind: err.kind, attempts: job.attempts } });
    await d.events.emit({ eventId: `${job.jobId}:failed`, type: 'site.publish_failed', siteRef: job.siteRef, at: new Date(d.clock.now()).toISOString(), data: { code: err.code } }).catch(() => d.metrics.inc('publisher_event_failed_total'));
    return { jobId: job.jobId, siteRef: job.siteRef, outcome: 'DEAD', code: err.code };
  }
}
