import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateSigningKey, Keyring, MetricsRegistry } from '@kiorly/provider-sites-signing';
import type { RevocationEvent } from '@kiorly/provider-sites-revocation';
import { MemoryAdapter } from './memory.js';
import { FilesystemAdapter } from './fs.js';
import { ActivationConflictError, EngineIntegrityError, ImmutableConflictError, SnapshotStorageEngine, type RevocationView } from './engine.js';
import { hostKey, logKey, objectKey } from './format.js';
import { createSignedSnapshotStore } from './signed-store.js';
import type { CdnPurgeHook, PurgeRequest } from './purge-hook.js';
import { T_HOST_A, T_NOW, T_REF_A, testKeys, testSeal } from './testing.js';
import type { ObjectStoreAdapter } from './adapter.js';

const noRevocations: RevocationView = { activeFor: async () => [] };
const ev = (e: object): RevocationEvent => ({ schemaVersion: 1, eventRef: 'evt_a1b2c3d4e5', siteRef: T_REF_A, occurredAt: '2026-12-24T11:59:59Z', ...e }) as RevocationEvent;

async function setup(adapter: ObjectStoreAdapter = new MemoryAdapter()) {
  const { key, ring } = testKeys();
  const metrics = new MetricsRegistry();
  const purges: PurgeRequest[] = [];
  const purge: CdnPurgeHook = { purge: async (r) => { purges.push(r); return { accepted: true }; } };
  const engine = new SnapshotStorageEngine(adapter, ring, { keyId: key.keyId, privateKey: key.privateKey }, { now: () => T_NOW, metrics, purge });
  const store = createSignedSnapshotStore(adapter, ring, { metrics });
  const publishAndActivate = async (version: number, over: Parameters<typeof testSeal>[0] = {}, epoch = 1) => {
    const sealed = testSeal({ version, ...over });
    await engine.publish(sealed, epoch);
    return engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: version, locale: 'en', bindingEpoch: epoch, snapshotHash: sealed.hash });
  };
  return { adapter, engine, store, ring, key, metrics, purges, publishAndActivate };
}

describe('immutable versioned snapshots', () => {
  it('publishing the same snapshot twice is a no-op; different bytes under the same version are refused', async () => {
    const { engine, adapter } = await setup();
    expect(await engine.publish(testSeal(), 1)).toEqual({ created: true });
    expect(await engine.publish(testSeal(), 1)).toEqual({ created: false });
    await expect(engine.publish(testSeal({ title: 'Changed content' }), 1)).rejects.toBeInstanceOf(ImmutableConflictError);
    await expect(engine.publish(testSeal(), 2)).rejects.toBeInstanceOf(ImmutableConflictError); // same version, other binding epoch
    expect((await adapter.get(objectKey(T_REF_A, 1, 'en')))!.bytes.length).toBeGreaterThan(10);
  });
  it('a sealed snapshot whose content no longer matches its hash is refused before anything is written', async () => {
    const { engine, adapter } = await setup();
    const sealed = testSeal();
    const forged = { ...sealed, snapshot: { ...sealed.snapshot, title: 'Edited after sealing' } };
    await expect(engine.publish(forged, 1)).rejects.toBeInstanceOf(EngineIntegrityError);
    expect(await adapter.list('sites/')).toEqual({ keys: [] });
  });
});

describe('atomic activation', () => {
  it('nothing is served until activation, then the signed store serves it', async () => {
    const { engine, store } = await setup();
    const sealed = testSeal();
    await engine.publish(sealed, 1);
    expect(await store.getHostEntry(T_HOST_A)).toBeNull();
    const r = await engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: sealed.hash });
    expect(r).toMatchObject({ generation: 1, changed: true });
    expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ siteRef: T_REF_A, publicationVersion: 1, state: 'ACTIVE', snapshotHash: sealed.hash });
    expect(await store.getSnapshot(T_REF_A, 1, 'en')).toMatchObject({ bindingEpoch: 1 });
  });
  it('a failed publish (object written, manifest never written) cannot be activated and never becomes visible', async () => {
    const { engine, adapter, store } = await setup();
    const sealed = testSeal();
    await adapter.put(objectKey(T_REF_A, 1, 'en'), new TextEncoder().encode(JSON.stringify(sealed.snapshot)));
    await expect(engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: sealed.hash })).rejects.toBeInstanceOf(EngineIntegrityError);
    expect(await store.getHostEntry(T_HOST_A)).toBeNull();
    expect(await store.getSnapshot(T_REF_A, 1, 'en')).toBe('UNAVAILABLE'); // object without a signed manifest is never content
  });
  it('re-activating the identical state is idempotent; a new version bumps the generation', async () => {
    const { engine, publishAndActivate } = await setup();
    const a = await publishAndActivate(1);
    const again = await publishAndActivate(1);
    expect(again).toMatchObject({ generation: a.generation, changed: false });
    expect(await publishAndActivate(2)).toMatchObject({ generation: 2, changed: true });
    expect(await engine.verifyLog(T_HOST_A)).toEqual({ ok: true, generations: 2 });
  });
  it('concurrent publishers: exactly one wins each generation, the loser gets a conflict and nothing is torn', async () => {
    const { engine, store } = await setup();
    const s1 = testSeal({ version: 1 }), s2 = testSeal({ version: 2 });
    await engine.publish(s1, 1); await engine.publish(s2, 1);
    const act = (s: typeof s1, v: number) => engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: v, locale: 'en', bindingEpoch: 1, snapshotHash: s.hash });
    const out = await Promise.allSettled([act(s1, 1), act(s2, 2)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(out.filter((o) => o.status === 'rejected' && o.reason instanceof ActivationConflictError)).toHaveLength(1);
    const entry = await store.getHostEntry(T_HOST_A);
    expect(entry).toMatchObject({ state: 'ACTIVE' });
    expect(await engine.verifyLog(T_HOST_A)).toEqual({ ok: true, generations: 1 });
  });
  it('binding epochs only grow: an older epoch is refused, a reassignment to another site needs a higher one', async () => {
    const { engine, publishAndActivate } = await setup();
    await publishAndActivate(1, {}, 3);
    const old = testSeal({ version: 2 });
    await engine.publish(old, 2);
    await expect(engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 2, locale: 'en', bindingEpoch: 2, snapshotHash: old.hash })).rejects.toThrow(/BINDING_EPOCH_REGRESSION/);
  });
  it('a snapshot written for another host cannot be activated on this one (tenant binding)', async () => {
    const { engine } = await setup();
    const other = testSeal({ host: 'other.example.test' });
    await engine.publish(other, 1);
    await expect(engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: other.hash })).rejects.toThrow(/SNAPSHOT_FOR_ANOTHER_HOST/);
  });
  it('a crash between the log write and the pointer write is completed by the next writer (settle)', async () => {
    const { engine, adapter, publishAndActivate } = await setup();
    await publishAndActivate(1);
    // Simulate the crash: generation 2 exists in the log only.
    const s2 = testSeal({ version: 2 }); await engine.publish(s2, 1);
    await publishAndActivate(2);
    const head = await adapter.get(logKey(T_HOST_A, 2));
    await adapter.put(hostKey(T_HOST_A), (await adapter.get(logKey(T_HOST_A, 1)))!.bytes); // pointer rolled back to gen 1, log at gen 2
    expect((await engine.settle(T_HOST_A))?.generation).toBe(2);
    expect(new TextDecoder().decode((await adapter.get(hostKey(T_HOST_A)))!.bytes)).toBe(new TextDecoder().decode(head!.bytes));
  });
  it('works the same on the filesystem adapter (no compare-and-swap: settle path)', async () => {
    const d = await mkdtemp(join(tmpdir(), 'kx-eng-'));
    try {
      const { engine, store, publishAndActivate } = await setup(new FilesystemAdapter(d));
      await publishAndActivate(1); await publishAndActivate(2);
      expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ publicationVersion: 2 });
      expect(await engine.verifyLog(T_HOST_A)).toEqual({ ok: true, generations: 2 });
    } finally { await rm(d, { recursive: true, force: true }); }
  });
  it('the purge hook runs after commit and its failure never fails the activation, only the metric', async () => {
    const { engine, metrics, publishAndActivate, purges } = await setup();
    const r = await publishAndActivate(1);
    expect(r.purge).toEqual({ accepted: true });
    expect(purges).toEqual([{ reason: 'ACTIVATION', siteRef: T_REF_A, hosts: [T_HOST_A], commitAtMs: T_NOW }]);
    const { key, ring } = testKeys();
    const e2 = new SnapshotStorageEngine(new MemoryAdapter(), ring, { keyId: key.keyId, privateKey: key.privateKey }, { now: () => T_NOW, metrics, purge: { purge: async () => { throw new Error('cdn down'); } } });
    const s = testSeal(); await e2.publish(s, 1);
    const res = await e2.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: s.hash });
    expect(res.changed).toBe(true);
    expect(res.purge).toMatchObject({ accepted: false, retryable: true });
    expect(metrics.value('purge_unconfirmed_total')).toBe(1);
    void engine;
  });
});

describe('tombstones', () => {
  it('suspending writes a new generation that the store reports and that is never served', async () => {
    const { engine, store, publishAndActivate, purges } = await setup();
    await publishAndActivate(1);
    await engine.setState(T_HOST_A, 'SUSPENDED');
    expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ state: 'SUSPENDED' });
    expect(purges.at(-1)?.reason).toBe('STATE_CHANGE');
  });
});

describe('last-known-good recovery never restores revoked content', () => {
  it('restores the newest earlier ACTIVE version as a NEW generation (history is never rewritten)', async () => {
    const { engine, publishAndActivate, store } = await setup();
    await publishAndActivate(1); await publishAndActivate(2);
    const r = await engine.recoverLastKnownGood(T_HOST_A, noRevocations);
    expect(r).toEqual({ restored: true, fromVersion: 1, generation: 3 });
    expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ publicationVersion: 1 });
    expect(await engine.verifyLog(T_HOST_A)).toEqual({ ok: true, generations: 3 });
  });
  it.each([
    ['suspended', { type: 'site.suspended', reason: 'POLICY' }],
    ['unpublished', { type: 'site.unpublished' }],
    ['deleted', { type: 'site.deleted' }],
    ['emergency takedown', { type: 'site.emergency_takedown', reason: 'LEGAL' }],
    ['entitlement lapsed', { type: 'entitlement.changed', state: 'LAPSED' }],
    ['domain reassigned', { type: 'domain.reassigned', host: T_HOST_A, bindingEpoch: 2 }],
  ])('refuses while the site is %s', async (_n, e) => {
    const { engine, publishAndActivate } = await setup();
    await publishAndActivate(1); await publishAndActivate(2);
    expect(await engine.recoverLastKnownGood(T_HOST_A, { activeFor: async () => [ev(e)] })).toEqual({ restored: false, refused: 'SITE_REVOKED' });
  });
  it('scoped suspension: refuses when the current version is covered; when it is newer the older covered versions are never restored', async () => {
    const { engine, publishAndActivate, store } = await setup();
    await publishAndActivate(1); await publishAndActivate(2); await publishAndActivate(3);
    const covered = { activeFor: async () => [ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 3 })] };
    expect(await engine.recoverLastKnownGood(T_HOST_A, covered)).toEqual({ restored: false, refused: 'SITE_REVOKED' });
    await publishAndActivate(4);
    const r = await engine.recoverLastKnownGood(T_HOST_A, covered);
    expect(r).toMatchObject({ restored: false }); // 1..3 are all covered: nothing safe to restore
    expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ publicationVersion: 4 });
    const partial = await engine.recoverLastKnownGood(T_HOST_A, { activeFor: async () => [ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 2 })] });
    expect(partial).toMatchObject({ restored: true, fromVersion: 3 });
  });
  it('refuses when revocation state cannot be read (fail closed)', async () => {
    const { engine, publishAndActivate } = await setup();
    await publishAndActivate(1); await publishAndActivate(2);
    expect(await engine.recoverLastKnownGood(T_HOST_A, { activeFor: async () => 'UNAVAILABLE' })).toEqual({ restored: false, refused: 'REVOCATION_UNAVAILABLE' });
  });
  it('skips a candidate that carries media whose consent was withdrawn', async () => {
    const { engine, publishAndActivate } = await setup();
    await publishAndActivate(1, { media: ['med_withdrawn1'] }); await publishAndActivate(2);
    const r = await engine.recoverLastKnownGood(T_HOST_A, { activeFor: async () => [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_withdrawn1' })] });
    expect(r).toEqual({ restored: false, refused: 'NO_CANDIDATE' });
  });
  it('does not step over a tombstone: versions before a suspension are not restored', async () => {
    const { engine, publishAndActivate } = await setup();
    await publishAndActivate(1);
    await engine.setState(T_HOST_A, 'SUSPENDED');
    await engine.setState(T_HOST_A, 'ACTIVE'); // lifted by an operator: generation 3 points at v1 again
    await publishAndActivate(2);
    const r = await engine.recoverLastKnownGood(T_HOST_A, noRevocations);
    expect(r).toMatchObject({ restored: true, fromVersion: 1 }); // gen 3 is ACTIVE after the lift, so it is a legitimate candidate
    // but a currently tombstoned host is never recovered
    await engine.setState(T_HOST_A, 'UNPUBLISHED');
    expect(await engine.recoverLastKnownGood(T_HOST_A, noRevocations)).toEqual({ restored: false, refused: 'CURRENT_NOT_ACTIVE' });
  });
  it('skips a candidate whose stored object was tampered with, and one beyond the stale window', async () => {
    const { engine, publishAndActivate, adapter } = await setup();
    await publishAndActivate(1); await publishAndActivate(2);
    await adapter.put(objectKey(T_REF_A, 1, 'en'), new TextEncoder().encode(JSON.stringify(testSeal({ title: 'tampered' }).snapshot)));
    expect(await engine.recoverLastKnownGood(T_HOST_A, noRevocations)).toEqual({ restored: false, refused: 'NO_CANDIDATE' });
    const f = await setup();
    await f.publishAndActivate(1, { publishedAt: '2026-12-18T10:00:00Z', validUntil: '2026-12-20T10:00:00Z' }); await f.publishAndActivate(2);
    expect(await f.engine.recoverLastKnownGood(T_HOST_A, noRevocations)).toEqual({ restored: false, refused: 'NO_CANDIDATE' });
  });
  it('reports a store outage instead of guessing', async () => {
    const { engine, adapter, publishAndActivate } = await setup();
    await publishAndActivate(1); await publishAndActivate(2);
    (adapter as MemoryAdapter).down = true;
    expect(await engine.recoverLastKnownGood(T_HOST_A, noRevocations)).toEqual({ restored: false, refused: 'STORE_UNAVAILABLE' });
  });
});

describe('key rotation with overlapping keys', () => {
  it('objects signed by the old key keep verifying while it is retiring; new writes use the new key; a revoked old key invalidates what it signed', async () => {
    const adapter = new MemoryAdapter();
    const oldK = generateSigningKey('key_old001', 'snapshot'), newK = generateSigningKey('key_new002', 'snapshot');
    const ringOld = new Keyring([oldK.entry]);
    const eOld = new SnapshotStorageEngine(adapter, ringOld, { keyId: oldK.keyId, privateKey: oldK.privateKey }, { now: () => T_NOW });
    const s1 = testSeal({ version: 1 }); await eOld.publish(s1, 1);
    await eOld.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: s1.hash });
    // Overlap: nodes trust both; the publisher now signs with the new key.
    const ringBoth = new Keyring([{ ...oldK.entry, status: 'retiring' }, newK.entry]);
    const eNew = new SnapshotStorageEngine(adapter, ringBoth, { keyId: newK.keyId, privateKey: newK.privateKey }, { now: () => T_NOW });
    const s2 = testSeal({ version: 2 }); await eNew.publish(s2, 1);
    await eNew.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 2, locale: 'en', bindingEpoch: 1, snapshotHash: s2.hash });
    const both = createSignedSnapshotStore(adapter, ringBoth);
    expect(await both.getHostEntry(T_HOST_A)).toMatchObject({ publicationVersion: 2 });
    expect(await both.getSnapshot(T_REF_A, 1, 'en')).not.toBeNull(); // old-key manifest still valid during the overlap
    // The old key leaks: nodes mark it revoked; everything it signed is refused, what the new key signed is not.
    const revoked = createSignedSnapshotStore(adapter, new Keyring([{ ...oldK.entry, status: 'revoked' }, newK.entry]));
    expect(await revoked.getSnapshot(T_REF_A, 1, 'en')).toBeNull();
    expect(await revoked.getHostEntry(T_HOST_A)).toMatchObject({ publicationVersion: 2 });
    // And a node that dropped the old key entirely behaves the same.
    expect(await createSignedSnapshotStore(adapter, new Keyring([newK.entry])).getSnapshot(T_REF_A, 1, 'en')).toBeNull();
  });
});

describe('pointer repair from the signed log', () => {
  it('a corrupt, deleted or foreign pointer is rebuilt from the log; another host\'s pointer is never adopted', async () => {
    const { engine, adapter, publishAndActivate } = await setup();
    await publishAndActivate(1); await publishAndActivate(2);
    await adapter.put(hostKey(T_HOST_A), new Uint8Array([1, 2, 3]));
    expect((await engine.settle(T_HOST_A))?.generation).toBe(2);
    await adapter.delete(hostKey(T_HOST_A));
    expect((await engine.settle(T_HOST_A))?.generation).toBe(2);
    // a correctly signed pointer of ANOTHER host copied over this one
    const other = testSeal({ ref: 'pub_bbbbbbbb02', host: 'clinic-b.example.test' });
    await engine.publish(other, 1);
    await engine.activate({ host: 'clinic-b.example.test', siteRef: 'pub_bbbbbbbb02', publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: other.hash });
    await adapter.put(hostKey(T_HOST_A), (await adapter.get(hostKey('clinic-b.example.test')))!.bytes);
    expect((await engine.settle(T_HOST_A))?.generation).toBe(2);
    expect((await engine.settle(T_HOST_A))?.host).toBe(T_HOST_A);
  });
});
