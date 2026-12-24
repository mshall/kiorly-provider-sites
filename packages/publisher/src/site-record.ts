import { canTransition } from './lifecycle.js';
import type { PublisherDeps } from './deps.js';
import { permanent } from './errors.js';
import type { SiteLifecycle, SiteRecord } from './types.js';

export const newSiteRecord = (siteRef: string, now: number): SiteRecord => ({
  siteRef, lifecycle: 'DRAFT', revision: 0, activeVersion: null, activeContentHash: null, lastPublish: null, blockJobsThroughSeq: 0, history: [], updatedAt: new Date(now).toISOString(),
});

/**
 * Read-modify-write on the site record with compare-and-set. `fn` returns the next record, or null to leave it unchanged. Retries on a lost race,
 * so two actors (a worker finishing and an operator suspending) never overwrite each other: whoever lost re-reads and decides again.
 */
export async function mutateSite(d: PublisherDeps, siteRef: string, fn: (cur: SiteRecord) => SiteRecord | null, create = false): Promise<SiteRecord | null> {
  for (let i = 0; i < 6; i++) {
    let cur = await d.store.getSite(siteRef);
    if (!cur) {
      if (!create) throw permanent('SITE_UNKNOWN', 'unknown site');
      cur = newSiteRecord(siteRef, d.clock.now());
      const next = fn(cur) ?? cur;
      if ((await d.store.putSite({ ...next, updatedAt: new Date(d.clock.now()).toISOString() }, null)) === 'OK') return d.store.getSite(siteRef);
      continue;
    }
    const next = fn(cur);
    if (next === null || next === cur) return cur;
    if ((await d.store.putSite({ ...next, updatedAt: new Date(d.clock.now()).toISOString() }, cur.revision)) === 'OK') return d.store.getSite(siteRef);
  }
  throw new Error('site record contention');
}

export function withLifecycle(cur: SiteRecord, to: SiteLifecycle): SiteRecord | null {
  if (cur.lifecycle === to) return cur;
  if (!canTransition(cur.lifecycle, to)) throw permanent('PUBLISH_BLOCKED', `illegal lifecycle transition ${cur.lifecycle} -> ${to}`);
  return { ...cur, lifecycle: to };
}
