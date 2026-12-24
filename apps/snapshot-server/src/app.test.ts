import { describe, expect, it } from 'vitest';
import { cachePolicyFor } from '@kiorly/provider-sites-purge-order';
import { signIngressHeaders } from '@kiorly/provider-sites-edge-signer';
import { generateSigningKey, Keyring } from '@kiorly/provider-sites-signing';
import { MemoryAdapter, SnapshotStorageEngine, hostKey, manifestKey, objectKey, type CdnPurgeHook, type PurgeRequest } from '@kiorly/provider-sites-snapshot-store';
import { T_HOST_A, T_HOST_B, T_NOW, T_REF_A, T_REF_B, testSeal } from '@kiorly/provider-sites-snapshot-store/testing';
import { FeedSigner, shardOf } from '@kiorly/provider-sites-revocation-feed';
import type { RevocationEvent } from '@kiorly/provider-sites-revocation';
import { route } from './app.js';
import type { RuntimeConfig } from './config.js';
import { buildRuntime } from './runtime.js';
import type { Req, Res } from './handler.js';

const SECRET = 'synthetic-app-test-secret';
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
let n = 0;
const ev = (e: object, at: number, site = T_REF_A): RevocationEvent => ({ schemaVersion: 1, eventRef: `evt_app${String(++n).padStart(7, '0')}`, siteRef: site, occurredAt: iso(at), ...e }) as RevocationEvent;

async function world(over: { purge?: CdnPurgeHook; maxStalenessMs?: number } = {}) {
  const adapter = new MemoryAdapter();
  const clock = { v: T_NOW };
  const snapKey = generateSigningKey('key_snap01', 'snapshot'), revKey = generateSigningKey('key_rev001', 'revocation');
  const ring = new Keyring([snapKey.entry, revKey.entry]);
  const engine = new SnapshotStorageEngine(adapter, ring, { keyId: snapKey.keyId, privateKey: snapKey.privateKey }, { now: () => clock.v });
  const signer = FeedSigner.fresh(adapter, { shard: 0, shardCount: 1, keyId: revKey.keyId, privateKey: revKey.privateKey, now: () => clock.v });
  const config: RuntimeConfig = { port: 0, kxEnv: 'test', ingressSecrets: [SECRET], mode: 'signed', fixtureDir: null, storage: { kind: 'fs', dir: '/unused' }, feedStorage: null, keyring: ring, feed: { shards: 1, maxStalenessMs: over.maxStalenessMs ?? 10_000, pollMs: 2_000 }, lkgMaxAgeMs: 24 * 3_600_000 };
  const rt = buildRuntime(config, { now: () => clock.v, adapter, ...(over.purge ? { purge: over.purge } : {}) });
  const publish = async (ref: string, host: string, version = 1, epoch = 1, extra: Parameters<typeof testSeal>[0] = {}) => {
    const s = testSeal({ ref, host, version, ...extra });
    await engine.publish(s, epoch);
    await engine.activate({ host, siteRef: ref, publicationVersion: version, locale: 'en', bindingEpoch: epoch, snapshotHash: s.hash });
    return s;
  };
  const beat = async (): Promise<void> => { await signer.publish(); await rt.pollFeed(); };
  /** Advance time and keep the feed alive like the real 2 s heartbeat does. */
  const tick = async (ms: number): Promise<void> => { const end = clock.v + ms; while (clock.v < end) { clock.v = Math.min(end, clock.v + 1_000); await beat(); } };
  const req = (host: string | null, path = '/', headers: Record<string, string | string[]> = {}, method = 'GET'): Req => ({
    method, url: path, headers: { ...(host ? signIngressHeaders({ secrets: [SECRET], host, edgeId: 'edge-1', nowMs: clock.v }) : {}), ...headers },
  });
  const get = (host: string | null, path = '/', headers: Record<string, string | string[]> = {}, method = 'GET'): Promise<Res> => route(req(host, path, headers, method), rt);
  return { adapter, clock, engine, signer, rt, publish, beat, tick, get, req, snapKey, revKey, ring };
}

describe('readiness reflects the real store and revocation freshness', () => {
  it('not configured: not ready, and every site request fails closed', async () => {
    const rt = buildRuntime({ port: 0, kxEnv: 'test', ingressSecrets: [SECRET], mode: 'none', fixtureDir: null, storage: null, feedStorage: null, keyring: null, feed: { shards: 1, maxStalenessMs: 10_000, pollMs: 2_000 }, lkgMaxAgeMs: 0 });
    expect(await route({ method: 'GET', url: '/readyz', headers: {} }, rt)).toMatchObject({ status: 503, body: 'not ready: not_configured' });
    expect(await route({ method: 'GET', url: '/healthz', headers: {} }, rt)).toMatchObject({ status: 200 });
    expect((await route({ method: 'GET', url: '/', headers: signIngressHeaders({ secrets: [SECRET], host: T_HOST_A, edgeId: 'e', nowMs: Date.now() }) }, rt)).status).toBe(503);
  });
  it('503 until the first verified heartbeat, 200 while fresh, 503 again when the feed goes stale or the store is down', async () => {
    const w = await world();
    expect(await w.get(null, '/readyz')).toMatchObject({ status: 503, body: 'not ready: revocation_not_authoritative' });
    await w.beat();
    expect(await w.get(null, '/readyz')).toMatchObject({ status: 200, body: 'ready' });
    w.clock.v += 7_200; // heartbeat age beyond validity minus the reserve; the feed has not beaten
    expect(await w.get(null, '/readyz')).toMatchObject({ status: 503, body: 'not ready: revocation_not_authoritative' });
    await w.beat();
    expect(await w.get(null, '/readyz')).toMatchObject({ status: 200 });
    w.adapter.down = true; w.clock.v += 2_500; // beyond the 2 s probe cache
    expect(await w.get(null, '/readyz')).toMatchObject({ status: 503, body: 'not ready: store_unavailable' });
    expect(w.rt.metrics.value('snapshot_store_up')).toBe(0);
  });
  it('probes and metrics never answer a request that carries any ingress header (a visitor cannot reach them through the edge)', async () => {
    const w = await world(); await w.beat();
    for (const p of ['/readyz', '/healthz', '/metrics', '/__capabilities']) {
      expect((await w.get(T_HOST_A, p)).status).toBe(404); // signed edge request for a visitor path of that name
      expect((await w.get(null, p, { 'x-kiorly-edge-sig': 'x' })).status).toBe(421); // any ingress header means edge traffic, which must verify
    }
  });
});

describe('/__capabilities (internal-only capability document)', () => {
  it('answers a request without ingress headers: build-time constant, revalidated cache, 304 on a held validator, HEAD has no body', async () => {
    const w = await world();
    const r = await w.get(null, '/__capabilities');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.headers['content-type']).toContain('application/json');
    expect(JSON.parse(r.body)).toMatchObject({ contract: 'kiorly.provider-sites.renderer-capabilities.v1', snapshotSchemaMax: 1, snapshotSchemaVersions: [1], features: { theme: true, business: true } });
    expect(r.body).not.toMatch(/kiorly\.eg|kx-|secret|siteRef|host/i);
    const cond = await w.get(null, '/__capabilities', { 'if-none-match': r.headers['etag'] as string });
    expect(cond).toMatchObject({ status: 304, body: '' });
    expect(await w.get(null, '/__capabilities', { 'if-none-match': '"other"' })).toMatchObject({ status: 200 });
    expect(await w.get(null, '/__capabilities', {}, 'HEAD')).toMatchObject({ status: 200, body: '' });
    expect((await w.get(null, '/__capabilities', {}, 'POST')).status).toBe(405);
  });
  it('is not reachable through the edge: an edge-signed request is a visitor path (404), a bad edge header is 421, nothing in a query or forwarded header reopens it', async () => {
    const w = await world(); await w.beat();
    expect((await w.get(T_HOST_A, '/__capabilities')).status).toBe(404);
    expect((await w.get(T_HOST_A, '/__capabilities?x=1')).status).toBe(404);
    expect((await w.get(null, '/__capabilities', { 'x-kiorly-edge-sig': 'x' })).status).toBe(421);
    expect((await w.get(null, '/__capabilities', { 'X-Kiorly-Edge-Id': 'e' })).status).toBe(421);
    // forwarded headers do not make it internal or external: only the ingress prefix decides, as for /healthz
    expect((await w.get(T_HOST_A, '/__capabilities', { 'x-forwarded-for': '10.0.0.1' })).status).toBe(404);
    expect(w.rt.metrics.render()).not.toMatch(/__capabilities/);
  });
});

describe('serving and revocation end to end', () => {
  it('publish, activate, serve; then a suspension in the feed denies the very next request, a lift is not automatic', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    const ok = await w.get(T_HOST_A);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('Sample Clinic');
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'site.suspended', reason: 'POLICY' }, w.clock.v)); await w.beat();
    const denied = await w.get(T_HOST_A, '/', { 'if-none-match': ok.headers['etag']! });
    expect(denied.status).toBe(404); // not 304: a held validator never beats a revocation
    expect(denied).toMatchObject({ body: '', headers: expect.objectContaining({ 'cache-control': 'no-store' }) });
  });
  it('scoped suspension: suspended, resumed and republished serves again; the revoked version never serves, even if the pointer goes back to it', async () => {
    const w = await world();
    const v1 = await w.publish(T_REF_A, T_HOST_A, 1); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(200);
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 1 }, w.clock.v)); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(404);
    // the operator resumes and the provider deliberately publishes version 2: it serves, with no feed change and no manual lift
    await w.publish(T_REF_A, T_HOST_A, 2); await w.beat();
    const again = await w.get(T_HOST_A);
    expect(again.status).toBe(200);
    // the old revoked version stays dead if the pointer is ever moved back to it
    await w.engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: v1.hash }); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(404);
    // a second suspension covers version 2 and 3 is the next deliberate publish
    await w.publish(T_REF_A, T_HOST_A, 2); await w.beat();
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'site.suspended', reason: 'ABUSE', upToVersion: 2 }, w.clock.v)); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(404);
    await w.publish(T_REF_A, T_HOST_A, 3); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(200);
    // another tenant is never affected by the scope
    await w.publish(T_REF_B, T_HOST_B, 1); await w.beat();
    expect((await w.get(T_HOST_B)).status).toBe(200);
  });
  it('an unscoped suspension (filed before the field existed) still denies every version, including a newer one', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A, 1); await w.beat();
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'site.suspended', reason: 'POLICY' }, w.clock.v)); await w.beat();
    await w.publish(T_REF_A, T_HOST_A, 2); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(404);
  });
  it('withdrawn consent drops the image on the next request and the page is a new representation, never a 304 of the old one', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A, 1, 1, { media: ['med_withdraw01'] }); await w.beat();
    const before = await w.get(T_HOST_A);
    expect(before.body).toContain('<img');
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_withdraw01' }, w.clock.v)); await w.beat();
    const after = await w.get(T_HOST_A, '/', { 'if-none-match': before.headers['etag']! });
    expect(after.status).toBe(200);
    expect(after.body).not.toContain('<img');
    expect(after.headers['etag']).not.toBe(before.headers['etag']);
  });
  it('every response that carries tenant content is revalidate-always; every denial is no-store (nothing withdrawn can be served from a cache)', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    const policy = cachePolicyFor('SITE_HTML').cacheControl;
    const ok = await w.get(T_HOST_A);
    expect(ok.headers['cache-control']).toBe(policy);
    expect(policy).toMatch(/no-cache/); expect(policy).not.toMatch(/s-maxage=[1-9]|immutable|stale-while-revalidate=[1-9]|stale-if-error=[1-9]/);
    expect((await w.get(T_HOST_A, '/', { 'if-none-match': ok.headers['etag']! })).headers['cache-control']).toBe(policy);
    for (const r of [await w.get('unknown.example.test'), await w.get(T_HOST_A, '/missing'), await w.get(null), await w.get(T_HOST_A, '/', {}, 'POST')]) expect(r.headers['cache-control'] === 'no-store' || r.status === 405).toBe(true);
    expect((await w.get(T_HOST_A, '/', {}, 'POST')).headers['cache-control']).toBe('no-store');
  });
  it('the purge hook runs only after the new state is enforced, never for events already in force at start, and its failure is metered', async () => {
    const calls: { req: PurgeRequest; deniedAtCall: boolean }[] = [];
    const holder: { w?: Awaited<ReturnType<typeof world>> } = {};
    const purge: CdnPurgeHook = { purge: async (r) => { calls.push({ req: r, deniedAtCall: (await holder.w!.get(T_HOST_A)).status === 404 }); return calls.length === 1 ? { accepted: true } : { accepted: false, retryable: true, error: 'cdn down' }; } };
    const w = await world({ purge });
    holder.w = w;
    w.signer.add(ev({ type: 'site.unpublished' }, T_NOW - 3_600_000, T_REF_B)); // in force before the node starts
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    expect(calls).toHaveLength(0);
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'site.suspended', reason: 'ABUSE' }, w.clock.v)); await w.beat();
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ req: { reason: 'REVOCATION', siteRef: T_REF_A }, deniedAtCall: true });
    w.clock.v += 1_000;
    w.signer.add(ev({ type: 'domain.reassigned', host: T_HOST_B, bindingEpoch: 2 }, w.clock.v)); await w.beat();
    await new Promise((r) => setImmediate(r));
    expect(w.rt.metrics.value('purge_requested_total')).toBe(1);
    expect(w.rt.metrics.value('purge_unconfirmed_total')).toBe(1);
  });
  it('metrics expose the propagation SLA and contain no tenant data', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat(); await w.get(T_HOST_A);
    w.clock.v += 1_000; w.signer.add(ev({ type: 'site.suspended', reason: 'POLICY' }, w.clock.v - 1_000)); await w.beat();
    const m = await w.get(null, '/metrics');
    expect(m.status).toBe(200);
    expect(m.body).toContain('revocation_propagation_security_ms_max 1000');
    expect(m.body).toContain('revocation_feed_authoritative 1');
    expect(m.body).toContain('snapshot_server_requests_total{outcome="served"} 1');
    expect(m.body).not.toMatch(/example\.test|\bpub_[a-z0-9]{8}|\bevt_[a-z0-9]{8}|\bmed_[a-z0-9]{8}/);
  });
});

describe('FAILURE INJECTION: store down, feed stale, bad signature', () => {
  it('feed stale: the node answers 503 (never content), even with the page cached, and recovers when heartbeats resume', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(200);
    w.clock.v += 7_200; // no heartbeat for 7.2 s of an 8 s validity (1 s reserve)
    const r = await w.get(T_HOST_A);
    expect(r).toMatchObject({ status: 503, body: '', headers: expect.objectContaining({ 'cache-control': 'no-store' }) });
    await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(200);
  });
  it('the configured maximum staleness tightens the window', async () => {
    const w = await world({ maxStalenessMs: 3_000 });
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    w.clock.v += 3_500; await w.rt.pollFeed(); // the same heartbeat again does not renew it
    expect((await w.get(T_HOST_A)).status).toBe(503);
  });
  it('store down with a fresh feed: a verified copy seen earlier keeps serving (last-known-good); a cold node answers 503', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(200); // warms the copy
    // the heartbeat has to reach the node while the store is down, so the feed comes from a second, healthy adapter in a real deployment (separate failure domain)
    const feedAdapter = new MemoryAdapter();
    const split: RuntimeConfig = { port: 0, kxEnv: 'test', ingressSecrets: [SECRET], mode: 'signed', fixtureDir: null, storage: { kind: 'fs', dir: '/x' }, feedStorage: { kind: 'fs', dir: '/y' }, keyring: w.ring, feed: { shards: 1, maxStalenessMs: 10_000, pollMs: 2_000 }, lkgMaxAgeMs: 86_400_000 };
    const rt2 = buildRuntime(split, { now: () => w.clock.v, adapter: w.adapter, feedAdapter });
    const fs = FeedSigner.fresh(feedAdapter, { shard: 0, shardCount: 1, keyId: w.revKey.keyId, privateKey: w.revKey.privateKey, now: () => w.clock.v });
    const get2 = (host: string) => route({ method: 'GET', url: '/', headers: signIngressHeaders({ secrets: [SECRET], host, edgeId: 'e', nowMs: w.clock.v }) }, rt2);
    await fs.publish(); await rt2.pollFeed();
    expect((await get2(T_HOST_A)).status).toBe(200); // warm
    w.adapter.down = true;
    expect((await get2(T_HOST_A)).status).toBe(200); // store down, feed fresh: last-known-good
    fs.add(ev({ type: 'site.suspended', reason: 'POLICY' }, w.clock.v)); await fs.publish(); await rt2.pollFeed();
    expect(await get2(T_HOST_A)).toMatchObject({ status: 503, body: '' }); // the revocation evicts the copy: with the store down nothing is served, the withdrawn page is never restored
    const cold = buildRuntime(split, { now: () => w.clock.v, adapter: w.adapter, feedAdapter });
    await cold.pollFeed();
    expect((await route({ method: 'GET', url: '/', headers: signIngressHeaders({ secrets: [SECRET], host: T_HOST_B, edgeId: 'e', nowMs: w.clock.v }) }, cold)).status).toBe(503);
  });
  it('store down and feed down: 503, never a cached page', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat(); await w.get(T_HOST_A);
    w.adapter.down = true; w.clock.v += 8_000;
    expect((await w.get(T_HOST_A)).status).toBe(503);
  });
  it('a bad signature anywhere in the store path is the same uniform denial as an unknown host, and is counted', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.beat();
    const unknown = await w.get('nobody.example.test');
    // corrupt the signature of the pointer
    const raw = JSON.parse(new TextDecoder().decode((await w.adapter.get(hostKey(T_HOST_A)))!.bytes)) as { doc: unknown; sig: string };
    await w.adapter.put(hostKey(T_HOST_A), new TextEncoder().encode(JSON.stringify({ ...raw, sig: raw.sig.replace(/^./, raw.sig[0] === 'A' ? 'B' : 'A') })));
    const bad = await w.get(T_HOST_A);
    expect(bad).toEqual(unknown);
    expect(w.rt.metrics.value('snapshot_store_integrity_failures_total', { kind: 'pointer', reason: 'BAD_SIGNATURE' })).toBe(1);
  });
});

describe('tenant isolation: every cross-tenant attempt returns the uniform denial', () => {
  it('two tenants serve their own content; spoofed pointers, swapped manifests and edited objects all deny identically', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A, 1, 1, { title: 'Tenant A Clinic' }); await w.publish(T_REF_B, T_HOST_B, 1, 1, { title: 'Tenant B Clinic' }); await w.beat();
    const a = await w.get(T_HOST_A), b = await w.get(T_HOST_B);
    expect(a.body).toContain('Tenant A Clinic'); expect(a.body).not.toContain('Tenant B');
    expect(b.body).toContain('Tenant B Clinic'); expect(b.body).not.toContain('Tenant A');
    const unknown = await w.get('nobody.example.test');
    expect(unknown.status).toBe(404);
    const copy = async (from: string, to: string): Promise<void> => { await w.adapter.put(to, (await w.adapter.get(from))!.bytes); };
    // 1. B's pointer replaced by A's (signed, valid) pointer
    await copy(hostKey(T_HOST_A), hostKey(T_HOST_B));
    expect(await w.get(T_HOST_B)).toEqual(unknown);
    // 2. restore B, then replace B's manifest with A's, then B's object with A's
    await w.publish(T_REF_B, T_HOST_B, 2, 1, { title: 'Tenant B v2' });
    await copy(manifestKey(T_REF_A, 1, 'en'), manifestKey(T_REF_B, 2, 'en'));
    expect(await w.get(T_HOST_B)).toEqual(unknown);
    // 3. object of A under B's path with B's own (valid) manifest
    await w.publish(T_REF_B, T_HOST_B, 3, 1, { title: 'Tenant B v3' });
    await copy(objectKey(T_REF_A, 1, 'en'), objectKey(T_REF_B, 3, 'en'));
    expect(await w.get(T_HOST_B)).toEqual(unknown);
    // A is untouched throughout
    expect((await w.get(T_HOST_A)).body).toContain('Tenant A Clinic');
  });
  it('a revocation for one tenant never affects another, even in the same shard', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.publish(T_REF_B, T_HOST_B); await w.beat();
    w.clock.v += 1_000; w.signer.add(ev({ type: 'site.suspended', reason: 'POLICY' }, w.clock.v)); await w.beat();
    expect((await w.get(T_HOST_A)).status).toBe(404);
    expect((await w.get(T_HOST_B)).status).toBe(200);
    expect(shardOf(T_REF_A, 1)).toBe(shardOf(T_REF_B, 1));
  });
  it('the denial for a suspended tombstone, an unpublished host and an unknown host are byte-identical', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A); await w.publish(T_REF_B, T_HOST_B); await w.beat();
    await w.engine.setState(T_HOST_A, 'SUSPENDED'); await w.engine.setState(T_HOST_B, 'UNPUBLISHED');
    const unknown = await w.get('nobody.example.test');
    expect(await w.get(T_HOST_A)).toEqual(unknown);
    expect(await w.get(T_HOST_B)).toEqual(unknown);
  });
});

describe('strict origin authentication', () => {
  const spoof = { host: 'victim.example.test', 'x-forwarded-host': 'victim.example.test', forwarded: 'host=victim.example.test', 'x-original-host': 'victim.example.test', 'x-host': 'victim.example.test', 'x-kiorly-service': 'snapshot', 'x-kiorly-tenant': T_REF_B };
  it('without the signed ingress headers every spoofed service or host header is refused with an empty 421', async () => {
    const w = await world(); await w.publish(T_REF_A, T_HOST_A); await w.beat();
    for (const [k, v] of Object.entries(spoof)) { const r = await w.get(null, '/', { [k]: v }); expect(r).toMatchObject({ status: 421, body: '' }); }
    expect(await w.get(null, '/', spoof)).toMatchObject({ status: 421 });
  });
  it('with a valid signature the SIGNED host decides, whatever the spoofed headers say', async () => {
    const w = await world();
    await w.publish(T_REF_A, T_HOST_A, 1, 1, { title: 'Tenant A Clinic' }); await w.publish(T_REF_B, T_HOST_B, 1, 1, { title: 'Tenant B Clinic' }); await w.beat();
    const r = await w.get(T_HOST_A, '/', { ...spoof, host: T_HOST_B, 'x-forwarded-host': T_HOST_B, forwarded: `host=${T_HOST_B}` });
    expect(r.body).toContain('Tenant A Clinic'); expect(r.body).not.toContain('Tenant B');
  });
  it('a header signed for one host cannot be moved to another; a duplicated, joined, stale or foreign-secret header is refused', async () => {
    const w = await world(); await w.publish(T_REF_A, T_HOST_A); await w.publish(T_REF_B, T_HOST_B); await w.beat();
    const signedA = signIngressHeaders({ secrets: [SECRET], host: T_HOST_A, edgeId: 'e', nowMs: w.clock.v });
    expect((await route({ method: 'GET', url: '/', headers: { ...signedA, 'x-kiorly-edge-host': T_HOST_B } }, w.rt)).status).toBe(421);
    expect((await route({ method: 'GET', url: '/', headers: { ...signedA, 'x-kiorly-edge-host': [T_HOST_A, T_HOST_B] } }, w.rt)).status).toBe(421);
    expect((await route({ method: 'GET', url: '/', headers: { ...signedA, 'x-kiorly-edge-host': `${T_HOST_A}, ${T_HOST_B}` } }, w.rt)).status).toBe(421);
    const stale = signIngressHeaders({ secrets: [SECRET], host: T_HOST_A, edgeId: 'e', nowMs: w.clock.v - 300_000 });
    expect((await route({ method: 'GET', url: '/', headers: stale }, w.rt)).status).toBe(421);
    const foreign = signIngressHeaders({ secrets: ['another-secret'], host: T_HOST_A, edgeId: 'e', nowMs: w.clock.v });
    expect((await route({ method: 'GET', url: '/', headers: foreign }, w.rt)).status).toBe(421);
    expect((await route({ method: 'GET', url: '/', headers: signedA }, w.rt)).status).toBe(200);
  });
});
