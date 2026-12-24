import { contentHash, validateSnapshot, type Json, type PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import { AdapterError } from '@kiorly/provider-sites-cloud-adapters';
import { buildSnapshots, imageHandles } from './build.js';
import { negotiate } from './compat.js';
import type { PublisherDeps } from './deps.js';
import { PublishError, permanent, transient } from './errors.js';
import { PUBLISHABLE } from './lifecycle.js';
import { mutateSite } from './site-record.js';
import type { ActivePointer, HostEntry, LocaleContent, PublishJob, SiteContent } from './types.js';

export type PipelineOutcome =
  | { kind: 'PUBLISHED'; version: number; contentHash: string; degraded: string[] }
  | { kind: 'NOOP'; version: number; contentHash: string; degraded: string[] };

/** Anything thrown by a port becomes a classified PublishError: adapter-transient and unknown failures retry (bounded), the rest are permanent. */
export function classify(e: unknown): PublishError {
  if (e instanceof PublishError) return e;
  if (e instanceof AdapterError) {
    if (e.kind === 'TRANSIENT') return transient('STORE_UNAVAILABLE', e.message, e.retryAfterMs);
    if (e.kind === 'CONFLICT') return permanent('STORE_CORRUPT', e.message);
    return permanent('STORE_CORRUPT', e.message);
  }
  if (e instanceof Error && e.message.startsWith('CORRUPT')) return permanent('STORE_CORRUPT', e.message);
  return transient('UNEXPECTED', e instanceof Error ? e.message.slice(0, 200) : 'unexpected failure');
}

const objectKey = (ref: string, version: number, locale: string): string => `sites/${ref}/v${version}/${locale}.json`;

/** Re-reads the locales of an earlier published version from immutable storage (rollback source). Validates every object again. */
async function localesOfVersion(d: PublisherDeps, siteRef: string, version: number, locales: readonly string[]): Promise<LocaleContent[]> {
  const out: LocaleContent[] = [];
  for (const locale of locales) {
    const raw = await d.writer.getImmutable(objectKey(siteRef, version, locale));
    const r = raw === null ? null : validateSnapshot(raw);
    if (!r || !r.ok) throw permanent('ROLLBACK_REFUSED', `version ${version} (${locale}) is not readable or no longer valid`);
    const s: PublishedSnapshot = r.value;
    out.push({ locale: s.locale, title: s.title, description: s.description, theme: s.theme, business: s.business, pages: structuredClone(s.pages) });
  }
  return out;
}

/** The content address used for idempotency: everything that changes what a visitor sees, nothing that changes per attempt (version, timestamps). */
export function contentKey(host: string, epoch: number, caps: string[], locales: readonly LocaleContent[]): string {
  return contentHash(JSON.parse(JSON.stringify({ host, epoch, caps, locales })) as Json);
}

/**
 * One publish attempt. Order is the safety argument:
 *  1 gates (site state, stale job, entitlement, consent, host, renderer compatibility) -> nothing is written until all pass
 *  2 content hash equals the active one -> NOOP (idempotent)
 *  3 version reserved, ALL locale snapshots written as immutable objects that nothing references yet (a failure here exposes nothing; orphans are inert)
 *  4 lifecycle re-check, then ONE atomic activation (pointer + host entry) guarded by the expected active version
 *  5 lost race -> re-plan (bounded); post-activation re-check compensates a suspension that landed in between
 */
export async function executePublish(job: PublishJob, d: PublisherDeps): Promise<PipelineOutcome> {
  const siteRef = job.siteRef;
  for (let attempt = 0; attempt <= d.config.maxConflictRetries; attempt++) {
    const site = await d.store.getSite(siteRef);
    if (!site) throw permanent('SITE_UNKNOWN', 'unknown site');
    if (!PUBLISHABLE.includes(site.lifecycle)) throw permanent('PUBLISH_BLOCKED', `site is ${site.lifecycle}`);
    if (job.seq <= site.blockJobsThroughSeq) throw permanent('PUBLISH_BLOCKED', 'request predates a later suspension, unpublish or resume');

    const current = await d.source.load(siteRef);
    if (current === 'UNAVAILABLE') throw transient('SOURCE_UNAVAILABLE', 'content source unavailable');
    if (current === null) throw permanent('SITE_UNKNOWN', 'no content for this site');
    if (current.publicRef !== siteRef) throw permanent('SNAPSHOT_INVALID', 'content publicRef does not match the site');
    if (current.entitlement.state !== 'ACTIVE') throw permanent('ENTITLEMENT_NOT_ACTIVE', `entitlement is ${current.entitlement.state}`);

    let locales: LocaleContent[] = current.locales;
    if (job.rollbackToVersion !== null) {
      if (await d.revocations.isRevoked(siteRef, job.rollbackToVersion)) throw permanent('REVOKED_CONTENT', 'that version was revoked and cannot be restored');
      const entry = site.history.find((h) => h.version === job.rollbackToVersion);
      if (!entry) throw permanent('ROLLBACK_REFUSED', 'version is not in the rollback history');
      locales = await localesOfVersion(d, siteRef, entry.version, entry.locales);
    }
    if (locales.length === 0) throw permanent('SNAPSHOT_INVALID', 'no locales');

    const handles = imageHandles(locales);
    if (handles.length > 0) {
      const consent = await d.consent.verify(siteRef, handles);
      if (consent === 'UNAVAILABLE') throw transient('CONSENT_UNAVAILABLE', 'consent service unavailable');
      const bad = handles.filter((h) => consent[h] !== 'GRANTED');
      if (bad.length > 0) throw permanent('CONSENT_NOT_GRANTED', `media consent not granted for ${bad.length} item(s)`);
    }

    const host = await d.hosts.primary(siteRef);
    if (!host) throw permanent('NO_ACTIVE_HOST', 'no active primary host');

    const caps = await d.probe.probe();
    const neg = negotiate(locales, caps);
    for (const f of neg.degraded) d.metrics.inc('publisher_degraded_total', { field: f });

    const key = contentKey(host.host, host.bindingEpoch, [...current.entitlement.capabilities].sort(), neg.locales);
    const active = await d.writer.readActive(siteRef);
    const sameDegrade = active !== null && active.degraded.join() === neg.degraded.join();
    const winnerSame = attempt > 0 && active !== null && active.contentHash === key && sameDegrade; // a concurrent publisher already activated this very content
    if (active && active.contentHash === key && sameDegrade && !job.force && (winnerSame || (site.lifecycle === 'PUBLISHED' && site.activeVersion === active.publicationVersion))) {
      return { kind: 'NOOP', version: active.publicationVersion, contentHash: key, degraded: active.degraded };
    }

    let version = await d.store.nextVersion(siteRef);
    for (let i = 0; active && version <= active.publicationVersion && i < 5; i++) version = await d.store.nextVersion(siteRef);
    if (active && version <= active.publicationVersion) throw transient('STORE_UNAVAILABLE', 'version counter is behind the store');

    const now = d.clock.now();
    const validFor = current.validForMs ?? d.config.defaultValidForMs;
    const sealed = buildSnapshots({ publicRef: siteRef, entitlement: current.entitlement as SiteContent['entitlement'], locales: neg.locales }, host.host, version, now, validFor);

    for (const s of sealed) await d.writer.putImmutable(s.objectKey, s, { bindingEpoch: host.bindingEpoch });

    // Intent check just before the single activation step: a suspension recorded after the checks above must win.
    const again = await d.store.getSite(siteRef);
    if (!again || !PUBLISHABLE.includes(again.lifecycle) || job.seq <= again.blockJobsThroughSeq) throw permanent('PUBLISH_BLOCKED', 'site changed state during the publish');

    const hashes = Object.fromEntries(sealed.map((s) => [s.snapshot.locale, s.hash]));
    const defaultLocale = neg.locales[0]?.locale as string;
    const pointer: ActivePointer = {
      siteRef, publicationVersion: version, contentHash: key, snapshotHashes: hashes, validUntil: sealed[0]?.snapshot.validUntil as string,
      activatedAt: new Date(now).toISOString(), jobId: job.jobId, degraded: neg.degraded, emits: (['business', 'theme'] as const).filter((f) => neg.locales.some((l) => l[f] !== undefined)), hosts: [host.host], state: 'ACTIVE',
    };
    const entry: HostEntry = { host: host.host, siteRef, publicationVersion: version, locale: defaultLocale, bindingEpoch: host.bindingEpoch, state: 'ACTIVE', snapshotHash: hashes[defaultLocale] as string };
    const res = await d.writer.activate({ siteRef, expectedActiveVersion: active?.publicationVersion ?? null, next: pointer, hostEntries: [entry] });
    if (!res.ok) {
      d.metrics.inc('publisher_conflicts_total');
      continue; // another publisher won: re-plan from the new state (a same-content winner makes this a NOOP)
    }

    // Post-activation: record, then re-check the intent. A suspension that raced in is already revoked (upToVersion covers this version); tombstone anyway.
    await recordPublished(d, siteRef, job, version, key, sealed.map((s) => s.snapshot.locale));
    const post = await d.store.getSite(siteRef);
    if (post && !PUBLISHABLE.includes(post.lifecycle)) {
      await d.writer.tombstone(siteRef, [host.host], 'SUSPENDED');
      d.metrics.inc('publisher_compensations_total');
      await d.audit.append({ actor: 'system:publisher', action: 'PUBLISH_COMPENSATED', siteRef, jobId: job.jobId, version });
      throw permanent('PUBLISH_BLOCKED', 'site was suspended during activation; the new version was tombstoned');
    }
    return { kind: 'PUBLISHED', version, contentHash: key, degraded: neg.degraded };
  }
  throw transient('CONFLICT_EXHAUSTED', 'activation lost the race repeatedly');
}

async function recordPublished(d: PublisherDeps, siteRef: string, job: PublishJob, version: number, key: string, locales: string[]): Promise<void> {
  try {
    await mutateSite(d, siteRef, (cur) => {
      if (cur.lifecycle === 'SUSPENDED' || cur.lifecycle === 'ARCHIVED') return null;
      const history = [...cur.history, { version, contentHash: key, locales, at: new Date(d.clock.now()).toISOString() }].slice(-d.config.historyLimit);
      return { ...cur, lifecycle: 'PUBLISHED', activeVersion: version, activeContentHash: key, history, lastPublish: { jobId: job.jobId, status: 'SUCCEEDED', at: new Date(d.clock.now()).toISOString() } };
    });
  } catch {
    // Activation already happened and is the source of truth; the reconciler heals the record from the store pointer.
    d.metrics.inc('publisher_record_write_failed_total');
  }
}
