import { describe, expect, it } from 'vitest';
import { AdapterError } from '@kiorly/provider-sites-cloud-adapters';
import { verifySealed } from '@kiorly/provider-sites-site-model';
import { content, HOST, makeWorld, OLD_CAPS, publishNow, SITE } from './testkit.js';
import { LIFECYCLE_TRANSITIONS, canTransition } from './lifecycle.js';
import { backoffMs, DEFAULT_RETRY } from './retry.js';

describe('publish and activate', () => {
  it('publishes every locale as immutable objects and activates once, atomically', async () => {
    const w = makeWorld();
    await publishNow(w);
    const active = await w.writer.readActive(SITE);
    expect(active?.publicationVersion).toBe(1);
    expect(Object.keys(active?.snapshotHashes ?? {}).sort()).toEqual(['ar', 'en']);
    expect(w.writer.servedVersion(HOST)).toBe(1);
    for (const [loc, hash] of Object.entries(active?.snapshotHashes ?? {})) expect(verifySealed(hash, w.writer.objects.get(`sites/${SITE}/v1/${loc}.json`)?.snapshot)).toBe(true);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('PUBLISHED');
    expect(w.purger.requests).toHaveLength(1);
    expect(w.events.types()).toEqual(['site.published']);
    expect(w.audit.verifyChain()).toBe(true);
    expect(w.audit.actions()).toEqual(['PUBLISH_REQUESTED', 'PUBLISHED']);
  });

  it('is idempotent by content hash: same content, new request -> NOOP, no new version, no new objects', async () => {
    const w = makeWorld();
    await publishNow(w, 'r1');
    const objects = w.writer.objects.size;
    await publishNow(w, 'r2');
    expect((await w.writer.readActive(SITE))?.publicationVersion).toBe(1);
    expect(w.writer.objects.size).toBe(objects);
    expect(w.metrics.counter('publisher_jobs_total', { result: 'NOOP' })).toBe(1);
    expect(w.purger.requests).toHaveLength(1);
  });

  it('collapses an in-flight duplicate submission (same site and source revision)', async () => {
    const w = makeWorld();
    const a = await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'a' });
    const b = await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'b' });
    expect(b.deduped).toBe(true);
    expect(b.job.jobId).toBe(a.job.jobId);
  });

  it('changed content gets a new immutable version; the old version stays untouched', async () => {
    const w = makeWorld();
    await publishNow(w, 'r1');
    const v1 = structuredClone(w.writer.objects.get(`sites/${SITE}/v1/en.json`));
    const c = content(); c.locales[0]!.title = 'Renamed Clinic';
    w.source.sites.set(SITE, c);
    await publishNow(w, 'r2');
    expect((await w.writer.readActive(SITE))?.publicationVersion).toBe(2);
    expect(w.writer.objects.get(`sites/${SITE}/v1/en.json`)).toEqual(v1);
    expect(w.writer.servedVersion(HOST)).toBe(2);
    expect(await w.writer.listVersions(SITE)).toEqual([1, 2]);
  });

  it('never overwrites an immutable object with other content', async () => {
    const w = makeWorld();
    await publishNow(w);
    const sealed = w.writer.objects.get(`sites/${SITE}/v1/en.json`)!;
    const other = { ...sealed, hash: 'sha256:other' };
    await expect(w.writer.putImmutable(sealed.objectKey, other, { bindingEpoch: 1 })).rejects.toThrow(/CORRUPT/);
    expect(await w.writer.putImmutable(sealed.objectKey, sealed, { bindingEpoch: 1 })).toBe('EXISTS_SAME');
  });
});

describe('gates fail closed before anything is written', () => {
  const dead = async (w: ReturnType<typeof makeWorld>): Promise<string | null> => {
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    const r = await w.worker().drain();
    expect(w.writer.objects.size).toBe(0);
    expect(await w.writer.readActive(SITE)).toBeNull();
    return r[0]?.code ?? null;
  };
  it('entitlement not ACTIVE', async () => { const w = makeWorld(); w.source.sites.set(SITE, content({ entitlement: { state: 'LAPSED', capabilities: ['site.basic'] } })); expect(await dead(w)).toBe('ENTITLEMENT_NOT_ACTIVE'); });
  it('media consent withdrawn', async () => {
    const w = makeWorld(); const c = content();
    c.locales[0]!.pages[0]!.blocks.push({ type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' });
    w.source.sites.set(SITE, c); w.consent.states.set('med_a1b2c3d4e5', 'WITHDRAWN');
    expect(await dead(w)).toBe('CONSENT_NOT_GRANTED');
  });
  it('unknown consent is not consent', async () => {
    const w = makeWorld(); const c = content();
    c.locales[0]!.pages[0]!.blocks.push({ type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' });
    w.source.sites.set(SITE, c);
    expect(await dead(w)).toBe('CONSENT_NOT_GRANTED');
  });
  it('no active primary host', async () => { const w = makeWorld(); w.hosts.hosts.clear(); expect(await dead(w)).toBe('NO_ACTIVE_HOST'); });
  it('private data in the content cannot be sealed', async () => {
    const w = makeWorld(); const c = content();
    (c.locales[0]!.pages[0]!.blocks as unknown[]).push({ type: 'text', text: 'ok', patientId: 'p1' });
    w.source.sites.set(SITE, c);
    expect(await dead(w)).toBe('SNAPSHOT_INVALID');
  });
  it('content whose publicRef differs from the site is refused', async () => { const w = makeWorld(); w.source.sites.set(SITE, content({ publicRef: 'pub_zzzzzzzz99' })); expect(await dead(w)).toBe('SNAPSHOT_INVALID'); });
  it('a permanent failure dead-letters at once (no retry) and marks a never-published site FAILED', async () => {
    const w = makeWorld(); w.hosts.hosts.clear();
    await dead(w);
    expect((await w.store.listJobs('DEAD'))).toHaveLength(1);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('FAILED');
    expect(w.metrics.gaugeValue('publisher_dlq_depth')).toBe(1);
    expect(w.events.types()).toContain('site.publish_failed');
  });
});

describe('renderer compatibility gate (theme and business)', () => {
  it('emits theme and business only when the deployed renderer lists them', async () => {
    const w = makeWorld(); await publishNow(w);
    const en = w.writer.objects.get(`sites/${SITE}/v1/en.json`)!.snapshot;
    expect(en.theme).toBeDefined(); expect(en.business).toBeDefined();
    expect((await w.writer.readActive(SITE))?.degraded).toEqual([]);
  });
  it('an older renderer: both fields are dropped, the site still publishes, and the degrade is recorded', async () => {
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w);
    const en = w.writer.objects.get(`sites/${SITE}/v1/en.json`)!.snapshot;
    expect(en.theme).toBeUndefined(); expect(en.business).toBeUndefined();
    expect((await w.writer.readActive(SITE))?.degraded).toEqual(['business', 'theme']);
    expect(w.metrics.counter('publisher_degraded_total', { field: 'theme' })).toBe(1);
  });
  it('unknown capabilities (probe unavailable) are treated as supporting nothing optional', async () => {
    const w = makeWorld(); w.probe.caps = 'UNAVAILABLE'; await publishNow(w);
    expect(w.writer.objects.get(`sites/${SITE}/v1/en.json`)!.snapshot.theme).toBeUndefined();
  });
  it('a renderer without the schema version blocks the publish (nothing written)', async () => {
    const w = makeWorld(); w.probe.caps = { ...OLD_CAPS, snapshotSchemaVersions: [0] };
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    const r = await w.worker().drain();
    expect(r[0]?.code).toBe('RENDERER_INCOMPATIBLE');
    expect(w.writer.objects.size).toBe(0);
  });
  it('the reconciler republishes with the fields once the renderer catches up, and redrives a dead RENDERER_INCOMPATIBLE job', async () => {
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w, 'r1');
    w.probe.caps = { snapshotSchemaVersions: [1], features: { theme: true, business: true }, appearanceCatalogVersion: 1 };
    const rep = await w.reconciler.run();
    expect(rep.upgradeQueued).toEqual([SITE]);
    await w.worker().drain();
    expect((await w.writer.readActive(SITE))?.publicationVersion).toBe(2);
    expect((await w.writer.readActive(SITE))?.degraded).toEqual([]);
    expect(w.writer.objects.get(`sites/${SITE}/v2/en.json`)!.snapshot.theme).toBeDefined();
  });
});

describe('renderer rolled back behind a feature', () => {
  it('a live version carrying theme/business is republished without them when the renderer no longer lists them', async () => {
    const w = makeWorld(); await publishNow(w);
    expect((await w.writer.readActive(SITE))?.emits).toEqual(['business', 'theme']);
    w.probe.caps = OLD_CAPS;
    const rep = await w.reconciler.run();
    expect(rep.downgradeQueued).toEqual([SITE]);
    await w.worker().drain();
    const a = await w.writer.readActive(SITE);
    expect(a?.emits).toEqual([]); expect(a?.degraded).toEqual(['business', 'theme']);
    expect(w.writer.objects.get(`sites/${SITE}/v2/en.json`)!.snapshot.theme).toBeUndefined();
  });
  it('an unknown probe never triggers a downgrade', async () => {
    const w = makeWorld(); await publishNow(w); w.probe.caps = 'UNAVAILABLE';
    expect((await w.reconciler.run()).downgradeQueued).toEqual([]);
  });
});

describe('retry, dead letter and reconciliation', () => {
  it('transient failures retry with bounded backoff, then succeed', async () => {
    const w = makeWorld();
    w.writer.faults.failNext('store.putImmutable', 2);
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    const wk = w.worker();
    expect((await wk.runOnce())?.outcome).toBe('RETRY_WAIT');
    expect(await wk.runOnce()).toBeNull(); // not due yet
    w.clock.advance(DEFAULT_RETRY.maxMs);
    expect((await wk.runOnce())?.outcome).toBe('RETRY_WAIT');
    w.clock.advance(DEFAULT_RETRY.maxMs);
    expect((await wk.runOnce())?.outcome).toBe('PUBLISHED');
    expect(w.metrics.counter('publisher_retries_total', { code: 'STORE_UNAVAILABLE' })).toBe(2);
    expect(w.writer.servedVersion(HOST)).toBeGreaterThan(0);
  });

  it('backoff is exponential, jittered and never above the bound', () => {
    const lo = backoffMs(DEFAULT_RETRY, 1, () => 0); const hi = backoffMs(DEFAULT_RETRY, 1, () => 0.999);
    expect(lo).toBe(1000); expect(hi).toBeLessThanOrEqual(2000);
    for (let n = 1; n < 30; n++) expect(backoffMs(DEFAULT_RETRY, n, () => 0.999, 10 ** 9)).toBeLessThanOrEqual(DEFAULT_RETRY.maxMs);
    expect(backoffMs(DEFAULT_RETRY, 4, () => 0)).toBeGreaterThan(backoffMs(DEFAULT_RETRY, 2, () => 0));
  });

  it('exhausted retries go to the dead-letter queue; a site that never published is FAILED; nothing is exposed', async () => {
    const w = makeWorld({ retry: { ...DEFAULT_RETRY, maxAttempts: 3 } });
    w.writer.faults.failAlways('store.putImmutable');
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    const wk = w.worker();
    for (let i = 0; i < 3; i++) { await wk.runOnce(); w.clock.advance(DEFAULT_RETRY.maxMs); }
    expect(await w.store.listJobs('DEAD')).toHaveLength(1);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('FAILED');
    expect(w.writer.servedVersion(HOST)).toBeNull();
    expect(await w.writer.readActive(SITE)).toBeNull();
  });

  it('a failed republish of a published site keeps the last good version serving', async () => {
    const w = makeWorld({ retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
    await publishNow(w, 'r1');
    const c = content(); c.locales[0]!.title = 'Changed'; w.source.sites.set(SITE, c);
    w.writer.faults.failAlways('store.putImmutable');
    await publishNow(w, 'r2');
    expect(w.writer.servedVersion(HOST)).toBe(1);
    const s = await w.store.getSite(SITE);
    expect(s?.lifecycle).toBe('PUBLISHED'); expect(s?.lastPublish?.status).toBe('DEAD');
  });

  it('reconciler redrives a dead job whose cause was a dependency, and not one caused by content', async () => {
    const w = makeWorld({ retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
    w.writer.faults.failAlways('store.putImmutable');
    await publishNow(w, 'r1');
    expect((await w.store.listJobs('DEAD'))).toHaveLength(1);
    w.writer.faults.clear();
    const rep = await w.reconciler.run();
    expect(rep.redriven).toHaveLength(1);
    await w.worker().drain();
    expect(w.writer.servedVersion(HOST)).toBe(2); // the failed first attempt consumed version 1 (gaps are allowed, versions are never reused)
    // content problem stays dead
    const w2 = makeWorld(); w2.hosts.hosts.clear(); await publishNow(w2);
    expect((await w2.reconciler.run()).redriven).toEqual([]);
  });

  it('redrive is bounded', async () => {
    const w = makeWorld({ retry: { ...DEFAULT_RETRY, maxAttempts: 1 }, redriveLimit: 2 });
    w.writer.faults.failAlways('store.putImmutable');
    await publishNow(w, 'r1');
    for (let i = 0; i < 4; i++) { await w.reconciler.run(); await w.worker().drain(); }
    const [j] = await w.store.listJobs('DEAD');
    expect(j?.redrives).toBe(2);
  });

  it('a worker that dies mid-job is recovered after the lease; the stale worker is fenced', async () => {
    const w = makeWorld({ leaseMs: 1000 });
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    const stale = await w.store.claim(w.clock.now(), 'dead-worker', 1000); // claimed, never finished
    expect(stale?.status).toBe('RUNNING');
    expect(await w.worker('w2').runOnce()).toBeNull(); // lease still valid
    w.clock.advance(1500);
    expect((await w.reconciler.run()).stuck).toBe(1);
    expect((await w.worker('w2').runOnce())?.outcome).toBe('PUBLISHED');
    expect(await w.store.finish(stale!.jobId, stale!.fence, { status: 'DEAD' })).toBe('FENCED');
    expect(w.writer.servedVersion(HOST)).toBe(1);
  });

  it('a poison job that keeps killing workers ends dead-lettered (attempts count at claim time)', async () => {
    const w = makeWorld({ leaseMs: 10, retry: { ...DEFAULT_RETRY, maxAttempts: 2 } });
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    await w.store.claim(w.clock.now(), 'x', 10); w.clock.advance(20);
    await w.store.claim(w.clock.now(), 'x', 10); w.clock.advance(20);
    w.source.faults.failAlways('source.load');
    const r = await w.worker().runOnce();
    expect(r?.outcome).toBe('DEAD');
  });
});

describe('concurrency', () => {
  it('two workers publishing different revisions of the same site: both end consistent, versions strictly increase, one pointer', async () => {
    const w = makeWorld();
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'a' });
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r2', requestedBy: 'tenant:t1', correlationId: 'b' });
    const [a, b] = await Promise.all([w.worker('a').runOnce(), w.worker('b').runOnce()]);
    expect([a?.outcome, b?.outcome].sort()).toEqual(['NOOP', 'PUBLISHED']);
    const active = await w.writer.readActive(SITE);
    expect(w.writer.servedVersion(HOST)).toBe(active?.publicationVersion);
  });

  it('lost activation race: the loser re-plans against the winner (optimistic version check)', async () => {
    const w = makeWorld();
    await publishNow(w, 'r1'); // v1 active
    const c = content(); c.locales[0]!.title = 'Mine'; w.source.sites.set(SITE, c);
    // another publisher slips in a newer version between our planning and our activation
    w.writer.faults.onNext('store.activate', async () => {
      const rivalVersion = await w.store.nextVersion(SITE); // a rival obtains its version from the same counter
      await w.writer.activate({ siteRef: SITE, expectedActiveVersion: 1, next: { ...(await w.writer.readActive(SITE))!, publicationVersion: rivalVersion, contentHash: 'sha256:rival' }, hostEntries: [] });
    });
    await publishNow(w, 'r2');
    expect(w.metrics.counter('publisher_conflicts_total')).toBe(1);
    const active = await w.writer.readActive(SITE);
    expect(active!.publicationVersion).toBe(4); // ours was 2, the rival took 3, the re-plan took 4
    expect(active!.contentHash).not.toBe('sha256:rival');
  });

  it('activation refuses a stale expected version (compare-and-set)', async () => {
    const w = makeWorld(); await publishNow(w);
    const cur = (await w.writer.readActive(SITE))!;
    const r = await w.writer.activate({ siteRef: SITE, expectedActiveVersion: null, next: { ...cur, publicationVersion: 2 }, hostEntries: [] });
    expect(r).toEqual({ ok: false, reason: 'CONFLICT', activeVersion: 1 });
    expect((await w.writer.activate({ siteRef: SITE, expectedActiveVersion: 1, next: { ...cur, publicationVersion: 1 }, hostEntries: [] })).ok).toBe(false);
  });
});

describe('a failed publish never exposes partial content (failure injection at every step)', () => {
  const steps = ['source.load', 'consent.verify', 'jobs.nextVersion', 'store.putImmutable', 'store.activate', 'store.readActive'] as const;
  for (const step of steps) {
    it(`failure at ${step} on a second publish leaves exactly the first version serving`, async () => {
      const w = makeWorld({ retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
      const c0 = content();
      c0.locales[0]!.pages[0]!.blocks.push({ type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' });
      w.source.sites.set(SITE, c0); w.consent.states.set('med_a1b2c3d4e5', 'GRANTED');
      await publishNow(w, 'r1');
      const before = structuredClone(await w.writer.readActive(SITE));
      const entryBefore = structuredClone(w.writer.hostEntries.get(HOST));
      const c = structuredClone(c0); c.locales[0]!.title = 'Second';
      w.source.sites.set(SITE, c);
      const faults = step === 'source.load' ? w.source.faults : step === 'consent.verify' ? w.consent.faults : step === 'jobs.nextVersion' ? w.store.faults : w.writer.faults;
      faults.failAlways(step);
      await publishNow(w, 'r2');
      faults.clear();
      expect(await w.writer.readActive(SITE)).toEqual(before);
      expect(w.writer.hostEntries.get(HOST)).toEqual(entryBefore);
      expect(w.writer.servedVersion(HOST)).toBe(1);
    });
  }

  it('a crash after the immutable writes but before activation leaves only inert orphans, reported not deleted', async () => {
    const w = makeWorld({ retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
    await publishNow(w, 'r1');
    const c = content(); c.locales[0]!.title = 'X'; w.source.sites.set(SITE, c);
    w.writer.faults.failAlways('store.activate');
    await publishNow(w, 'r2');
    w.writer.faults.clear();
    expect(w.writer.servedVersion(HOST)).toBe(1);
    expect(await w.writer.listVersions(SITE)).toEqual([1, 2]);
    const rep = await w.reconciler.run();
    expect(rep.orphanVersions[SITE]).toEqual([2]);
    expect(w.writer.objects.has(`sites/${SITE}/v2/en.json`)).toBe(true);
  });
});

describe('take-down: suspend, unpublish, archive, resume', () => {
  it('suspend: revocation commits first, then tombstone; the site is no longer served and cannot be published', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.suspend(SITE, 'ops:o1');
    expect(w.revocations.events[0]).toMatchObject({ reason: 'SUSPENDED', upToVersion: 1 });
    expect(w.writer.servedVersion(HOST)).toBeNull();
    expect(await w.revocations.isRevoked(SITE, 1)).toBe(true);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('SUSPENDED');
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r9', requestedBy: 'tenant:t1', correlationId: 'c' });
    expect((await w.worker().drain())[0]?.code).toBe('PUBLISH_BLOCKED');
    expect(w.events.types()).toContain('site.suspended');
  });

  it('is idempotent: suspending twice leaves the same state', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.suspend(SITE, 'ops:o1'); await w.service.suspend(SITE, 'ops:o1');
    expect(w.writer.servedVersion(HOST)).toBeNull();
  });

  it('resume does NOT restore revoked content: a fresh publish creates a version above the revoked one', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.suspend(SITE, 'ops:o1');
    await w.service.resume(SITE, 'ops:o1');
    expect(w.writer.servedVersion(HOST)).toBeNull();
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('DRAFT');
    await publishNow(w, 'r2');
    expect(w.writer.servedVersion(HOST)).toBe(2);
    expect(await w.revocations.isRevoked(SITE, 1)).toBe(true);
    expect(await w.revocations.isRevoked(SITE, 2)).toBe(false);
  });

  it('a publish queued before the suspension cannot resurrect the site after resume', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.submit({ siteRef: SITE, sourceRevision: 'old', requestedBy: 'tenant:t1', correlationId: 'c' });
    w.clock.advance(10);
    await w.service.suspend(SITE, 'ops:o1'); w.clock.advance(10);
    await w.service.resume(SITE, 'ops:o1'); w.clock.advance(10);
    const r = await w.worker().drain();
    expect(r[0]?.code).toBe('PUBLISH_BLOCKED');
    expect(w.writer.servedVersion(HOST)).toBeNull();
  });

  it('race: suspension lands between activation planning and activation: the new version is revoked and never served', async () => {
    const w = makeWorld(); await publishNow(w, 'r1');
    const c = content(); c.locales[0]!.title = 'New'; w.source.sites.set(SITE, c);
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r2', requestedBy: 'tenant:t1', correlationId: 'c' });
    w.writer.faults.onNext('store.activate', () => w.service.suspend(SITE, 'ops:o1'));
    await w.worker().drain();
    expect(w.writer.servedVersion(HOST)).toBeNull();
    expect(await w.revocations.isRevoked(SITE, 2)).toBe(true);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('SUSPENDED');
  });

  it('crash between intent and tombstone: the reconciler finishes the take-down', async () => {
    const w = makeWorld(); await publishNow(w);
    w.writer.faults.failAlways('store.tombstone');
    await expect(w.service.suspend(SITE, 'ops:o1')).rejects.toBeInstanceOf(AdapterError);
    expect(w.writer.servedVersion(HOST)).toBe(1); // exposed in this gap only because the tombstone failed; revocation is already committed
    expect(await w.revocations.isRevoked(SITE, 1)).toBe(true);
    w.writer.faults.clear();
    const rep = await w.reconciler.run();
    expect(rep.retombstoned).toEqual([SITE]);
    expect(w.writer.servedVersion(HOST)).toBeNull();
  });

  it('unpublish then publish again serves again (new version)', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.unpublish(SITE, 'tenant:t1');
    expect(w.writer.servedVersion(HOST)).toBeNull();
    w.clock.advance(5);
    await publishNow(w, 'r2');
    expect(w.writer.servedVersion(HOST)).toBe(2);
  });

  it('archive is terminal', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.archive(SITE, 'tenant:t1');
    expect(w.writer.servedVersion(HOST)).toBeNull();
    await expect(w.service.resume(SITE, 'ops:o1')).rejects.toThrow();
    await expect(w.service.unpublish(SITE, 'tenant:t1')).rejects.toThrow(/illegal lifecycle/);
  });

  it('the lifecycle table: archived has no exit, suspended only returns through DRAFT', () => {
    expect(LIFECYCLE_TRANSITIONS.ARCHIVED).toEqual([]);
    expect(canTransition('SUSPENDED', 'PUBLISHED')).toBe(false);
    expect(canTransition('SUSPENDED', 'DRAFT')).toBe(true);
    expect(canTransition('PUBLISHED', 'FAILED')).toBe(false);
  });
});

describe('rollback and last known good', () => {
  it('republishes an earlier version as a NEW version', async () => {
    const w = makeWorld(); await publishNow(w, 'r1');
    const c = content(); c.locales[0]!.title = 'Second'; w.source.sites.set(SITE, c); await publishNow(w, 'r2');
    await w.service.rollback(SITE, 1, 'tenant:t1', 'c'); await w.worker().drain();
    expect((await w.writer.readActive(SITE))?.publicationVersion).toBe(3);
    expect(w.writer.objects.get(`sites/${SITE}/v3/en.json`)!.snapshot.title).toBe('Sample Clinic');
  });

  it('refuses to restore a version that was revoked', async () => {
    const w = makeWorld(); await publishNow(w, 'r1');
    const c = content(); c.locales[0]!.title = 'Second'; w.source.sites.set(SITE, c); await publishNow(w, 'r2');
    await w.revocations.revoke({ siteRef: SITE, reason: 'CONSENT_WITHDRAWN', upToVersion: 1 });
    await w.service.rollback(SITE, 1, 'tenant:t1', 'c');
    const r = await w.worker().drain();
    expect(r[0]?.code).toBe('REVOKED_CONTENT');
    expect((await w.writer.readActive(SITE))?.publicationVersion).toBe(2);
  });

  it('re-checks consent at rollback time: media withdrawn since blocks the restore', async () => {
    const w = makeWorld(); const c0 = content();
    c0.locales[0]!.pages[0]!.blocks.push({ type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Desk', consent: 'GRANTED' });
    w.source.sites.set(SITE, c0); w.consent.states.set('med_a1b2c3d4e5', 'GRANTED'); await publishNow(w, 'r1');
    const c = structuredClone(c0); c.locales[0]!.title = 'Second'; w.source.sites.set(SITE, c); await publishNow(w, 'r2');
    w.consent.states.set('med_a1b2c3d4e5', 'WITHDRAWN');
    await w.service.rollback(SITE, 1, 'tenant:t1', 'c');
    expect((await w.worker().drain())[0]?.code).toBe('CONSENT_NOT_GRANTED');
  });

  it('refuses a version that was never published', async () => {
    const w = makeWorld(); await publishNow(w);
    await expect(w.service.rollback(SITE, 9, 'tenant:t1', 'c')).rejects.toThrow(/history/);
  });
});

describe('preview, status, refresh and drift repair', () => {
  it('preview never touches the data plane and moves DRAFT to PREVIEW', async () => {
    const w = makeWorld();
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r0', requestedBy: 'tenant:t1', correlationId: 'c' }); // creates the record
    const p = await w.service.createPreview(SITE, 'tenant:t1');
    expect(await w.previews.get(SITE, p.previewId)).toHaveLength(2);
    expect(w.writer.objects.size).toBe(0); expect(w.writer.hostEntries.size).toBe(0);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('PREVIEW');
    w.clock.advance(w.deps.config.previewTtlMs + 1);
    expect(await w.previews.get(SITE, p.previewId)).toBeNull();
  });

  it('status reports lifecycle, active version and queue state', async () => {
    const w = makeWorld(); await publishNow(w);
    const s = await w.service.status(SITE);
    expect(s.site?.lifecycle).toBe('PUBLISHED'); expect(s.active?.publicationVersion).toBe(1); expect(s.queue.dead).toBe(0);
    w.writer.faults.failAlways('store.readActive');
    expect((await w.service.status(SITE)).activeUnavailable).toBe(true);
  });

  it('refresh sweep republishes before validUntil lapses (same content, new version)', async () => {
    const w = makeWorld(); await publishNow(w);
    w.clock.advance(w.deps.config.defaultValidForMs - 1000);
    const rep = await w.reconciler.run();
    expect(rep.refreshQueued).toEqual([SITE]);
    await w.worker().drain();
    expect((await w.writer.readActive(SITE))?.publicationVersion).toBe(2);
  });

  it('repairs a lost record write from the store pointer (storage wins)', async () => {
    const w = makeWorld(); await publishNow(w);
    const c = content(); c.locales[0]!.title = 'Two'; w.source.sites.set(SITE, c);
    w.store.faults.failNext('jobs.putSite', 1);
    // the record write for the new version is lost (first putSite after activation)
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r2', requestedBy: 'tenant:t1', correlationId: 'c' });
    await w.worker().drain();
    const rep = await w.reconciler.run();
    expect((await w.store.getSite(SITE))?.activeVersion).toBe((await w.writer.readActive(SITE))?.publicationVersion);
    expect(rep.anomalies).toEqual([]);
  });

  it('a record that says PUBLISHED while the store has nothing is flagged and set FAILED', async () => {
    const w = makeWorld(); await publishNow(w);
    w.writer.actives.clear();
    const rep = await w.reconciler.run();
    expect(rep.anomalies[0]).toMatch(/no active version/);
    expect((await w.store.getSite(SITE))?.lifecycle).toBe('FAILED');
  });
});

describe('metrics', () => {
  it('counts jobs by result and observes durations and queue lag', async () => {
    const w = makeWorld(); await publishNow(w, 'r1'); await publishNow(w, 'r2');
    expect(w.metrics.counter('publisher_jobs_total', { result: 'PUBLISHED' })).toBe(1);
    expect(w.metrics.counter('publisher_jobs_total', { result: 'NOOP' })).toBe(1);
    expect(w.metrics.observations.get('publisher_queue_lag_ms')).toHaveLength(2);
  });
});
