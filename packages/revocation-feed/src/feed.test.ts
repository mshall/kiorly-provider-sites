import { describe, expect, it } from 'vitest';
import { generateSigningKey, Keyring, MetricsRegistry, signEnvelope, type SigningKey } from '@kiorly/provider-sites-signing';
import { MemoryAdapter } from '@kiorly/provider-sites-snapshot-store';
import type { RevocationEvent } from '@kiorly/provider-sites-revocation';
import { FeedSigner, RevocationFeedClient, storeFeedSource, docKey, stateKey, shardOf, FEED_DOC_PREFIX, docHashOf, stateRootOf, type FeedClientConfig, type FeedDoc } from './index.js';

const T0 = Date.parse('2026-12-24T12:00:00Z');
const REF = 'pub_aaaaaaaa01';
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
let n = 0;
const ev = (e: object, at = T0, site = REF): RevocationEvent => ({ schemaVersion: 1, eventRef: `evt_test${String(++n).padStart(6, '0')}`, siteRef: site, occurredAt: iso(at), ...e }) as RevocationEvent;

async function rig(over: { shardCount?: number; keys?: SigningKey[]; cfg?: Partial<FeedClientConfig>; ringEntries?: ConstructorParameters<typeof Keyring>[0] } = {}) {
  const adapter = new MemoryAdapter();
  const clock = { v: T0 };
  const key = generateSigningKey('key_rev001', 'revocation');
  const ring = new Keyring(over.ringEntries ?? [key.entry, ...(over.keys ?? []).map((k) => k.entry)]);
  const metrics = new MetricsRegistry();
  const shardCount = over.shardCount ?? 1;
  const signers = Array.from({ length: shardCount }, (_, shard) => FeedSigner.fresh(adapter, { shard, shardCount, keyId: key.keyId, privateKey: key.privateKey, now: () => clock.v, metrics }));
  const client = new RevocationFeedClient({ source: storeFeedSource(adapter), ring, shardCount, now: () => clock.v, metrics, ...over.cfg });
  const signerFor = (site: string): FeedSigner => signers[shardOf(site, shardCount)] as FeedSigner;
  const beat = async (): Promise<void> => { for (const s of signers) await s.publish(); };
  return { adapter, clock, key, ring, metrics, signers, client, beat, signerFor };
}

describe('happy path and the propagation metric', () => {
  it('a revocation committed now is denied by the node within one poll, and the SLA metric records it', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toEqual([]);
    r.clock.v += 2_000;
    r.signerFor(REF).add(ev({ type: 'site.suspended', reason: 'POLICY' }, r.clock.v)); await r.beat();
    r.clock.v += 800; // poll interval is at most 2 s; here the node polls 0.8 s after the commit
    await r.client.pollOnce();
    const out = await r.client.activeFor(REF);
    expect(out).toHaveLength(1);
    expect(r.metrics.count('revocation_propagation_security_ms')).toBe(1);
    expect(r.metrics.max('revocation_propagation_security_ms')).toBe(800);
    expect(r.metrics.value('revocation_sla_violations_total', { class: 'security' })).toBe(0);
    expect(r.metrics.render()).toContain('revocation_propagation_security_ms_max 800');
  });
  it('an event applied later than its class deadline is counted as an SLA violation (and still enforced)', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 2_000;
    r.signerFor(REF).add(ev({ type: 'site.unpublished' }, r.clock.v - 11_000)); await r.beat();
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_sla_violations_total', { class: 'security' })).toBe(1);
    expect((await r.client.activeFor(REF) as RevocationEvent[])).toHaveLength(1);
  });
  it('events already in force when a node starts are not counted as propagation samples', async () => {
    const r = await rig();
    r.signerFor(REF).add(ev({ type: 'site.suspended', reason: 'POLICY' }, T0 - 3_600_000)); await r.beat();
    await r.client.pollOnce();
    expect(r.metrics.count('revocation_propagation_security_ms')).toBe(0);
    expect(await r.client.activeFor(REF)).toHaveLength(1);
  });
  it('an entitlement returning to ACTIVE is ordinary (60 s) and removes the lapse', async () => {
    const r = await rig();
    r.signerFor(REF).add(ev({ type: 'entitlement.changed', state: 'LAPSED' })); await r.beat(); await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toHaveLength(1);
    r.clock.v += 2_000; r.signerFor(REF).add(ev({ type: 'entitlement.changed', state: 'ACTIVE' }, r.clock.v)); await r.beat(); await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toEqual([]);
  });
  it('the listener runs after the new state is already enforced (revocation first, purge second)', async () => {
    const seen: string[] = [];
    const r = await rig();
    const c2 = new RevocationFeedClient({ source: storeFeedSource(r.adapter), ring: r.ring, now: () => r.clock.v, metrics: r.metrics, onRevocation: (e) => { void c2.activeFor(e.siteRef).then((a) => seen.push(a === 'UNAVAILABLE' ? 'unavailable' : String(a.length))); } });
    r.signerFor(REF).add(ev({ type: 'site.suspended', reason: 'POLICY' })); await r.beat(); await c2.pollOnce();
    await new Promise((res) => setImmediate(res));
    expect(seen).toEqual(['1']);
  });
});

describe('fail closed', () => {
  it('no heartbeat, unreachable source and a missing object all answer UNAVAILABLE', async () => {
    const r = await rig();
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
    await r.client.pollOnce(); // nothing published
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
    expect(r.client.health().shards[0]?.reason).toBe('NO_HEARTBEAT');
    await r.beat(); await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toEqual([]);
    r.adapter.down = true; await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_fetch_errors_total', { what: 'doc' })).toBe(1);
  });
  it('FAILURE INJECTION (feed stale): authority ends 1 s before validUntil even though the source is unreachable', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.adapter.down = true;
    r.clock.v += 6_900; await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toEqual([]); // still inside 8 s - 1 s reserve
    r.clock.v += 200; // 7.1 s after issue
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
    expect(r.client.health()).toMatchObject({ ready: false });
    expect(r.client.shardHealth(0).reason).toBe('HEARTBEAT_EXPIRED');
    expect(r.metrics.value('revocation_fail_closed_total')).toBeGreaterThan(0);
  });
  it('the configurable maximum staleness can only tighten the window; a feed that re-serves the same heartbeat does not look alive', async () => {
    const r = await rig({ cfg: { maxStalenessMs: 3_000 } });
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 2_500; await r.client.pollOnce(); // same heartbeat again
    expect(await r.client.activeFor(REF)).toEqual([]);
    r.clock.v += 600; await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
    expect(r.client.shardHealth(0).reason).toBe('TOO_STALE');
    await r.beat(); await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toEqual([]); // a fresh heartbeat restores service
  });
  it('rejects a bad configuration instead of running with it', async () => {
    const r = await rig();
    for (const bad of [{ maxStalenessMs: 500 }, { maxStalenessMs: 120_000 }, { pollMs: 50 }, { pollMs: 9_000 }, { shardCount: 0 }]) {
      expect(() => new RevocationFeedClient({ source: storeFeedSource(r.adapter), ring: r.ring, ...bad })).toThrow();
    }
  });
});

describe('signature, key, replay and chain rules', () => {
  const tamper = async (r: Awaited<ReturnType<typeof rig>>, f: (env: { doc: FeedDoc; sig: string }) => unknown): Promise<void> => {
    const raw = JSON.parse(new TextDecoder().decode((await r.adapter.get(docKey(0)))!.bytes)) as { doc: FeedDoc; sig: string };
    await r.adapter.put(docKey(0), new TextEncoder().encode(JSON.stringify(f(raw))));
  };
  it('a forged signature, a changed field, an unknown key and a malformed object are all refused and counted', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 2_000; await r.signers[0]!.publish();
    await tamper(r, (e) => ({ ...e, doc: { ...e.doc, validUntil: e.doc.validUntil + 1 } }));
    await r.client.pollOnce();
    const stranger = generateSigningKey('key_evil01', 'revocation');
    await tamper(r, (e) => signEnvelope(FEED_DOC_PREFIX, { ...e.doc, keyId: 'key_evil01' }, stranger.privateKey));
    await r.client.pollOnce();
    await tamper(r, () => ({ nope: true }));
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'BAD_SIGNATURE' })).toBe(1);
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'UNKNOWN_KEY' })).toBe(1);
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'MALFORMED' })).toBe(1);
  });
  it('replay: an older heartbeat served again is refused (seq regression), an equal seq with different bytes is refused', async () => {
    const r = await rig();
    await r.beat(); r.clock.v += 1_000; await r.client.pollOnce();
    const old = (await r.adapter.get(docKey(0)))!.bytes;
    r.clock.v += 1_000; await r.signers[0]!.publish(); await r.client.pollOnce();
    await r.adapter.put(docKey(0), old);
    r.clock.v += 500; await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'SEQ_REGRESSION' })).toBe(1);
    // same seq, other content, signed with the right key
    const cur = JSON.parse(new TextDecoder().decode(old)) as { doc: FeedDoc };
    await r.adapter.put(docKey(0), new TextEncoder().encode(JSON.stringify(signEnvelope(FEED_DOC_PREFIX, { ...cur.doc, seq: 2, issuedAt: cur.doc.issuedAt + 1, validUntil: cur.doc.validUntil + 1 }, r.key.privateKey))));
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'SEQ_REPLAY_MISMATCH' })).toBe(1);
  });
  it('a broken chain (next seq with the wrong prevHash) is refused; a jump forward is a GAP that needs a verified state', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 1_000;
    const cur = JSON.parse(new TextDecoder().decode((await r.adapter.get(docKey(0)))!.bytes)) as { doc: FeedDoc };
    const next = (over: Partial<FeedDoc>) => signEnvelope(FEED_DOC_PREFIX, { ...cur.doc, seq: 2, issuedAt: r.clock.v, validUntil: r.clock.v + 8_000, ...over }, r.key.privateKey);
    await r.adapter.put(docKey(0), new TextEncoder().encode(JSON.stringify(next({ prevHash: `sha256:${'1'.repeat(64)}` }))));
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'CHAIN_BREAK' })).toBe(1);
    await r.adapter.put(docKey(0), new TextEncoder().encode(JSON.stringify(next({ seq: 9 }))));
    await r.client.pollOnce();
    expect(r.client.shardHealth(0)).toMatchObject({ authoritative: true, seq: 9 });
  });
  it('a heartbeat naming a state that was altered or is missing leaves the node unsynced, then denying after the 2 s grace', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 1_000;
    r.signers[0]!.add(ev({ type: 'site.suspended', reason: 'POLICY' }, r.clock.v));
    const { stateRoot } = await r.signers[0]!.publish();
    await r.adapter.put(stateKey(0, stateRoot), new TextEncoder().encode(JSON.stringify({ v: 1, shard: 0, shardCount: 1, events: [] }))); // altered
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'STATE_ROOT_MISMATCH' })).toBe(1);
    expect(await r.client.activeFor(REF)).toEqual([]); // inside the 2 s grace the previous state is used
    r.clock.v += 2_100;
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
    expect(r.client.shardHealth(0).reason).toBe('STATE_NOT_SYNCED');
  });
  it('a slow node clock (heartbeat issued in its future) denies until a sane heartbeat arrives', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v -= 2_000; // node clock jumps back
    await r.client.pollOnce();
    expect(r.client.shardHealth(0).reason).toBe('CLOCK_SKEW');
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
    r.clock.v += 2_000; await r.signers[0]!.publish(); await r.client.pollOnce();
    expect(await r.client.activeFor(REF)).toEqual([]);
  });
  it('a heartbeat that expired in transit is refused on arrival', async () => {
    const r = await rig();
    await r.beat(); r.clock.v += 7_500; await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'EXPIRED_ON_ARRIVAL' })).toBe(1);
  });
});

describe('key rotation with overlapping keys', () => {
  it('the signer switches keys with no gap in authority; a leaked old key is revoked on nodes without a denial spike for the new one', async () => {
    const adapter = new MemoryAdapter();
    const clock = { v: T0 };
    const a = generateSigningKey('key_revaaa', 'revocation'), b = generateSigningKey('key_revbbb', 'revocation');
    const ringBoth = new Keyring([{ ...a.entry, status: 'retiring' }, b.entry]);
    const sA = FeedSigner.fresh(adapter, { shard: 0, shardCount: 1, keyId: a.keyId, privateKey: a.privateKey, now: () => clock.v });
    const metrics = new MetricsRegistry();
    const client = new RevocationFeedClient({ source: storeFeedSource(adapter), ring: ringBoth, now: () => clock.v, metrics });
    await sA.publish(); await client.pollOnce();
    expect(client.isAuthoritative()).toBe(true);
    clock.v += 2_000;
    const sB = await FeedSigner.resume(adapter, { shard: 0, shardCount: 1, keyId: b.keyId, privateKey: b.privateKey, now: () => clock.v }, ringBoth);
    await sB.publish(); await client.pollOnce(); // chain continues across the key change
    expect(client.shardHealth(0)).toMatchObject({ authoritative: true, seq: 2 });
    // the old key leaks: nodes revoke it. Its heartbeats are refused; the new key's are not.
    const ringRevoked = new Keyring([{ ...a.entry, status: 'revoked' }, b.entry]);
    const strict = new RevocationFeedClient({ source: storeFeedSource(adapter), ring: ringRevoked, now: () => clock.v, metrics });
    await strict.pollOnce();
    expect(strict.isAuthoritative()).toBe(true); // the current heartbeat is signed by b
    await adapter.put(docKey(0), new TextEncoder().encode(JSON.stringify(signEnvelope(FEED_DOC_PREFIX, { v: 1, seq: 3, prevHash: `sha256:${'0'.repeat(64)}`, issuedAt: clock.v, validUntil: clock.v + 8_000, stateRoot: `sha256:${'a'.repeat(64)}`, shard: 0, keyId: a.keyId }, a.privateKey))));
    await strict.pollOnce();
    expect(metrics.value('revocation_feed_rejected_total', { reason: 'KEY_REVOKED' })).toBe(1);
  });
  it('a key past its notAfter cannot extend authority even with a valid signature', async () => {
    const adapter = new MemoryAdapter();
    const clock = { v: T0 };
    const k = generateSigningKey('key_exp001', 'revocation', { notAfter: T0 + 1_000 });
    const s = FeedSigner.fresh(adapter, { shard: 0, shardCount: 1, keyId: k.keyId, privateKey: k.privateKey, now: () => clock.v });
    const metrics = new MetricsRegistry();
    const client = new RevocationFeedClient({ source: storeFeedSource(adapter), ring: new Keyring([k.entry]), now: () => clock.v, metrics });
    await s.publish(); await client.pollOnce();
    expect(client.isAuthoritative()).toBe(true);
    clock.v += 2_000; await s.publish(); await client.pollOnce();
    expect(metrics.value('revocation_feed_rejected_total', { reason: 'KEY_EXPIRED' })).toBe(1);
  });
  it('the signer refuses to start a second chain over a heartbeat it cannot verify', async () => {
    const adapter = new MemoryAdapter();
    const a = generateSigningKey('key_revaaa', 'revocation'), b = generateSigningKey('key_revbbb', 'revocation');
    await FeedSigner.fresh(adapter, { shard: 0, shardCount: 1, keyId: a.keyId, privateKey: a.privateKey, now: () => T0 }).publish();
    await expect(FeedSigner.resume(adapter, { shard: 0, shardCount: 1, keyId: b.keyId, privateKey: b.privateKey }, new Keyring([b.entry]))).rejects.toThrow(/does not verify/);
  });
});

describe('shards', () => {
  it('events route to their shard; one stale shard denies its own sites and makes the node not ready, not the others', async () => {
    const r = await rig({ shardCount: 4 });
    const sites = Array.from({ length: 40 }, (_, i) => `pub_site${String(i).padStart(6, '0')}`);
    const a = sites.find((s) => shardOf(s, 4) === 0) as string, b = sites.find((s) => shardOf(s, 4) === 1) as string;
    r.signerFor(a).add(ev({ type: 'site.suspended', reason: 'ABUSE' }, T0, a));
    await r.beat(); await r.client.pollOnce();
    expect(await r.client.activeFor(a)).toHaveLength(1);
    expect(await r.client.activeFor(b)).toEqual([]);
    // shard 0 stops beating, the rest continue
    for (let i = 0; i < 4; i++) { r.clock.v += 2_000; for (const s of r.signers.slice(1)) await s.publish(); await r.client.pollOnce(); }
    expect(await r.client.activeFor(a)).toBe('UNAVAILABLE');
    expect(await r.client.activeFor(b)).toEqual([]);
    expect(r.client.health().ready).toBe(false);
  });
  it('a node configured with a different shard count refuses the state instead of mis-routing', async () => {
    const r = await rig({ shardCount: 1 });
    await r.beat();
    const wrong = new RevocationFeedClient({ source: storeFeedSource(r.adapter), ring: r.ring, shardCount: 2, now: () => r.clock.v, metrics: r.metrics });
    await wrong.pollOnce();
    expect(wrong.isAuthoritative()).toBe(false);
  });
});

describe('scoped suspension (upToVersion) travels in the signed state', () => {
  it('the node receives the scope exactly as signed; an unscoped legacy event still arrives unscoped', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 1_000;
    r.signers[0]!.add(ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 4 }, r.clock.v));
    r.signers[0]!.add(ev({ type: 'site.unpublished' }, r.clock.v, REF));
    await r.beat(); await r.client.pollOnce();
    const out = await r.client.activeFor(REF);
    expect(out).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'site.suspended', upToVersion: 4 }), expect.not.objectContaining({ upToVersion: expect.anything() })]));
  });
  it('the signer refuses a malformed or misplaced scope (it never signs one)', async () => {
    const r = await rig();
    for (const bad of [{ type: 'site.suspended', reason: 'POLICY', upToVersion: 0 }, { type: 'site.suspended', reason: 'POLICY', upToVersion: '2' }, { type: 'site.deleted', upToVersion: 2 }]) {
      expect(() => r.signers[0]!.add(ev(bad))).toThrow(/invalid revocation event/);
    }
  });
  it('widening or narrowing the scope in the stored state breaks the state root: the node denies after the grace, never serves on an altered scope', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 1_000;
    const e = ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 2 }, r.clock.v);
    r.signers[0]!.add(e);
    const { stateRoot } = await r.signers[0]!.publish();
    await r.adapter.put(stateKey(0, stateRoot), new TextEncoder().encode(JSON.stringify({ v: 1, shard: 0, shardCount: 1, events: [{ ...e, upToVersion: 1 }] })));
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'STATE_ROOT_MISMATCH' })).toBe(1);
    r.clock.v += 2_100;
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
  });
  it('a correctly signed state that carries a malformed scope is refused as an invalid event (fail closed)', async () => {
    const r = await rig();
    await r.beat(); await r.client.pollOnce();
    r.clock.v += 1_000;
    const bad = { v: 1, shard: 0, shardCount: 1, events: [ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 0 }, r.clock.v)] };
    const root = stateRootOf(bad as never);
    await r.adapter.put(stateKey(0, root), new TextEncoder().encode(JSON.stringify(bad)));
    const prev = JSON.parse(new TextDecoder().decode((await r.adapter.get(docKey(0)))!.bytes)) as { doc: FeedDoc };
    const doc: FeedDoc = { v: 1, seq: prev.doc.seq + 1, prevHash: docHashOf(prev.doc), issuedAt: r.clock.v, validUntil: r.clock.v + 8_000, stateRoot: root, shard: 0, keyId: r.key.keyId };
    await r.adapter.put(docKey(0), new TextEncoder().encode(JSON.stringify(signEnvelope(FEED_DOC_PREFIX, doc, r.key.privateKey))));
    await r.client.pollOnce();
    expect(r.metrics.value('revocation_feed_rejected_total', { reason: 'STATE_EVENT_INVALID' })).toBe(1);
    r.clock.v += 2_100;
    expect(await r.client.activeFor(REF)).toBe('UNAVAILABLE');
  });
  it('key rotation does not change what a scoped event means: the chain continues and the scope is intact', async () => {
    const adapter = new MemoryAdapter();
    const clock = { v: T0 };
    const a = generateSigningKey('key_revaaa', 'revocation'), b = generateSigningKey('key_revbbb', 'revocation');
    const ring = new Keyring([{ ...a.entry, status: 'retiring' }, b.entry]);
    const sA = FeedSigner.fresh(adapter, { shard: 0, shardCount: 1, keyId: a.keyId, privateKey: a.privateKey, now: () => clock.v });
    const client = new RevocationFeedClient({ source: storeFeedSource(adapter), ring, now: () => clock.v, metrics: new MetricsRegistry() });
    sA.add(ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 3 }, clock.v));
    await sA.publish(); await client.pollOnce();
    clock.v += 2_000;
    const sB = await FeedSigner.resume(adapter, { shard: 0, shardCount: 1, keyId: b.keyId, privateKey: b.privateKey, now: () => clock.v }, ring);
    await sB.publish(); await client.pollOnce();
    expect(client.shardHealth(0)).toMatchObject({ authoritative: true, seq: 2, events: 1 });
    expect(await client.activeFor(REF)).toEqual([expect.objectContaining({ type: 'site.suspended', upToVersion: 3 })]);
  });
});
