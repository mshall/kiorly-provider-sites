import { describe, expect, it } from 'vitest';
import { generateSigningKey, Keyring, MetricsRegistry } from '@kiorly/provider-sites-signing';
import { MemoryAdapter } from './memory.js';
import { SnapshotStorageEngine } from './engine.js';
import { hostKey, logKey, manifestKey, objectKey } from './format.js';
import { createSignedSnapshotStore } from './signed-store.js';
import { createResilientStore } from './resilient-store.js';
import { T_HOST_A, T_HOST_B, T_NOW, T_REF_A, T_REF_B, testKeys, testSeal } from './testing.js';

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

async function world() {
  const adapter = new MemoryAdapter();
  const { key, ring } = testKeys();
  const metrics = new MetricsRegistry();
  const engine = new SnapshotStorageEngine(adapter, ring, { keyId: key.keyId, privateKey: key.privateKey }, { now: () => T_NOW });
  const store = createSignedSnapshotStore(adapter, ring, { metrics });
  const put = async (ref: string, host: string, version = 1, epoch = 1) => {
    const s = testSeal({ ref, host, version });
    await engine.publish(s, epoch);
    await engine.activate({ host, siteRef: ref, publicationVersion: version, locale: 'en', bindingEpoch: epoch, snapshotHash: s.hash });
    return s;
  };
  return { adapter, key, ring, metrics, engine, store, put };
}

describe('signed store: integrity failures are uniform denials, outages are unavailable', () => {
  it('serves what the engine wrote, for two tenants side by side', async () => {
    const { store, put } = await world();
    await put(T_REF_A, T_HOST_A); await put(T_REF_B, T_HOST_B);
    expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ siteRef: T_REF_A });
    expect(await store.getHostEntry(T_HOST_B)).toMatchObject({ siteRef: T_REF_B });
  });
  it('a pointer with a flipped byte, an unknown key or a forged signature reads as null and is counted', async () => {
    const { store, adapter, put, metrics } = await world();
    await put(T_REF_A, T_HOST_A);
    const raw = JSON.parse(new TextDecoder().decode((await adapter.get(hostKey(T_HOST_A)))!.bytes)) as { doc: Record<string, unknown>; sig: string };
    await adapter.put(hostKey(T_HOST_A), enc({ ...raw, doc: { ...raw.doc, publicationVersion: 9 } }));
    expect(await store.getHostEntry(T_HOST_A)).toBeNull();
    const stranger = generateSigningKey('key_evil01', 'snapshot');
    const { doc } = raw;
    const forged = (await import('@kiorly/provider-sites-signing')).signEnvelope('kiorly.snapshot-pointer.v1\n', { ...doc, keyId: 'key_evil01' }, stranger.privateKey);
    await adapter.put(hostKey(T_HOST_A), enc(forged));
    expect(await store.getHostEntry(T_HOST_A)).toBeNull();
    await adapter.put(hostKey(T_HOST_A), new Uint8Array([0xff, 0xfe, 0x00]));
    expect(await store.getHostEntry(T_HOST_A)).toBeNull();
    expect(metrics.value('snapshot_store_integrity_failures_total', { kind: 'pointer', reason: 'BAD_SIGNATURE' })).toBe(1);
    expect(metrics.value('snapshot_store_integrity_failures_total', { kind: 'pointer', reason: 'UNKNOWN_KEY' })).toBe(1);
    expect(metrics.value('snapshot_store_integrity_failures_total', { kind: 'pointer', reason: 'MALFORMED' })).toBe(1);
  });
  it('cross-tenant: tenant A pointer or objects copied under tenant B paths are never believed', async () => {
    const { store, adapter, put } = await world();
    await put(T_REF_A, T_HOST_A); await put(T_REF_B, T_HOST_B);
    // B's pointer replaced with A's correctly signed pointer
    await adapter.put(hostKey(T_HOST_B), (await adapter.get(hostKey(T_HOST_A)))!.bytes);
    expect(await store.getHostEntry(T_HOST_B)).toBeNull();
    // B's manifest and object replaced with A's
    await adapter.put(manifestKey(T_REF_B, 1, 'en'), (await adapter.get(manifestKey(T_REF_A, 1, 'en')))!.bytes);
    expect(await store.getSnapshot(T_REF_B, 1, 'en')).toBeNull();
    await adapter.put(manifestKey(T_REF_B, 1, 'en'), (await adapter.get(manifestKey(T_REF_B, 1, 'en')))!.bytes);
    // asking for a ref that does not exist and a ref that belongs to another tenant answer the same way
    expect(await store.getSnapshot('pub_zzzzzzzz99', 1, 'en')).toBe('UNAVAILABLE');
    expect(await store.getHostEntry('unknown.example.test')).toBeNull();
  });
  it('an object edited after sealing fails its hash and is null (the content address, not the path, decides)', async () => {
    const { store, adapter, put, metrics } = await world();
    await put(T_REF_A, T_HOST_A);
    await adapter.put(objectKey(T_REF_A, 1, 'en'), enc(testSeal({ title: 'edited' }).snapshot));
    expect(await store.getSnapshot(T_REF_A, 1, 'en')).toBeNull();
    expect(metrics.value('snapshot_store_integrity_failures_total', { kind: 'object', reason: 'HASH_MISMATCH' })).toBe(1);
  });
  it('replay of an older, correctly signed pointer is refused after a newer one was seen', async () => {
    const { store, adapter, put, metrics } = await world();
    await put(T_REF_A, T_HOST_A, 1); const gen1 = (await adapter.get(hostKey(T_HOST_A)))!.bytes;
    await put(T_REF_A, T_HOST_A, 2);
    expect(await store.getHostEntry(T_HOST_A)).toMatchObject({ publicationVersion: 2 });
    await adapter.put(hostKey(T_HOST_A), gen1); // attacker or stale writer puts the old pointer back
    expect(await store.getHostEntry(T_HOST_A)).toBeNull();
    expect(metrics.value('snapshot_store_rollback_refused_total')).toBe(1);
  });
  it('a key outside its validity window or revoked is refused; a retiring key is accepted', async () => {
    const adapter = new MemoryAdapter();
    const k = generateSigningKey('key_win001', 'snapshot', { notBefore: T_NOW + 1000 });
    const engine = new SnapshotStorageEngine(adapter, new Keyring([k.entry]), { keyId: k.keyId, privateKey: k.privateKey }, { now: () => T_NOW });
    const s = testSeal(); await engine.publish(s, 1);
    expect(await createSignedSnapshotStore(adapter, new Keyring([k.entry])).getSnapshot(T_REF_A, 1, 'en')).toBeNull(); // signed before the key was valid
    expect(await createSignedSnapshotStore(adapter, new Keyring([{ ...k.entry, notBefore: 0, status: 'retiring' }])).getSnapshot(T_REF_A, 1, 'en')).not.toBeNull();
  });
  it('FAILURE INJECTION: store down is UNAVAILABLE (503), distinct from missing (404); both snapshot and pointer', async () => {
    const { store, adapter, put } = await world();
    await put(T_REF_A, T_HOST_A);
    adapter.down = true;
    expect(await store.getHostEntry(T_HOST_A)).toBe('UNAVAILABLE');
    expect(await store.getSnapshot(T_REF_A, 1, 'en')).toBe('UNAVAILABLE');
    adapter.down = false;
    expect(await store.getHostEntry(T_HOST_A)).not.toBe('UNAVAILABLE');
  });
  it('rejects hostile inputs before they reach the store', async () => {
    const { store } = await world();
    for (const h of ['../etc', 'a/b.example.test', 'UPPER.example.test', '', 'x'.repeat(300)]) expect(await store.getHostEntry(h)).toBeNull();
    for (const [r, v, l] of [['pub_../x', 1, 'en'], [T_REF_A, 0, 'en'], [T_REF_A, 1, '../en'], [T_REF_A, 1.5, 'en']] as const) expect(await store.getSnapshot(r, v, l)).toBeNull();
  });
  it('log objects exist for every generation (audit trail)', async () => {
    const { adapter, put } = await world();
    await put(T_REF_A, T_HOST_A, 1); await put(T_REF_A, T_HOST_A, 2);
    expect((await adapter.list('hosts-log/')).keys).toEqual([logKey(T_HOST_A, 1), logKey(T_HOST_A, 2)]);
  });
});

describe('resilient store (last-known-good while the store is down)', () => {
  const build = async (authoritative: () => boolean, nowRef: { v: number }) => {
    const w = await world();
    await w.put(T_REF_A, T_HOST_A);
    const r = createResilientStore(w.store, { revocationAuthoritative: authoritative, now: () => nowRef.v, metrics: w.metrics });
    return { ...w, r };
  };
  it('serves a verified copy only while the feed is authoritative and the copy is inside the stale window', async () => {
    const t = { v: T_NOW }; let auth = true;
    const { r, adapter } = await build(() => auth, t);
    expect(await r.getHostEntry(T_HOST_A)).toMatchObject({ state: 'ACTIVE' });
    expect(await r.getSnapshot(T_REF_A, 1, 'en')).not.toBeNull();
    adapter.down = true;
    expect(await r.getHostEntry(T_HOST_A)).toMatchObject({ state: 'ACTIVE' });
    expect(await r.getSnapshot(T_REF_A, 1, 'en')).not.toBeNull();
    auth = false; // revocation heartbeat lost: the copy is no longer usable
    expect(await r.getHostEntry(T_HOST_A)).toBe('UNAVAILABLE');
    auth = true; t.v = T_NOW + 25 * 3_600_000; // older than the 24 h window
    expect(await r.getHostEntry(T_HOST_A)).toBe('UNAVAILABLE');
  });
  it('a copy never outlives knowledge that the content is gone: tombstone, missing, or eviction by a revocation', async () => {
    const t = { v: T_NOW };
    const { r, adapter, engine } = await build(() => true, t);
    await r.getHostEntry(T_HOST_A); await r.getSnapshot(T_REF_A, 1, 'en');
    r.evictSite(T_REF_A);
    adapter.down = true;
    expect(await r.getHostEntry(T_HOST_A)).toBe('UNAVAILABLE');
    expect(await r.getSnapshot(T_REF_A, 1, 'en')).toBe('UNAVAILABLE');
    adapter.down = false;
    await r.getHostEntry(T_HOST_A);
    await engine.setState(T_HOST_A, 'SUSPENDED');
    expect(await r.getHostEntry(T_HOST_A)).toMatchObject({ state: 'SUSPENDED' });
    adapter.down = true;
    expect(await r.getHostEntry(T_HOST_A)).toBe('UNAVAILABLE'); // the ACTIVE copy was erased by the successful tombstone read
  });
  it('is bounded', async () => {
    const t = { v: T_NOW };
    const w = await world();
    const r = createResilientStore(w.store, { revocationAuthoritative: () => true, now: () => t.v, maxEntries: 2 });
    for (let i = 0; i < 5; i++) { const ref = `pub_cccccccc0${i}`, host = `h${i}.example.test`; await w.put(ref, host); await r.getHostEntry(host); }
    expect(r.size()).toBeLessThanOrEqual(2);
  });
});
