import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { RENDERER_CAPABILITIES, renderPage } from '@kiorly/provider-sites-renderer';
import { route } from '@kiorly/provider-sites-snapshot-server/dist/app.js';
import { buildRuntime } from '@kiorly/provider-sites-snapshot-server/dist/runtime.js';
import { handle, type Deps } from '@kiorly/provider-sites-snapshot-server/dist/handler.js';
import type { HostEntry as ServerHostEntry, RevocationSource, SnapshotStore } from '@kiorly/provider-sites-snapshot-server/dist/ports.js';
import type { RevocationEvent } from '@kiorly/provider-sites-revocation';
import { validateSnapshot } from '@kiorly/provider-sites-site-model';
import { HttpCapabilityProbe, negotiate, parseCapabilities } from './compat.js';
import { content, HOST, makeWorld, OLD_CAPS, publishNow, SITE, type World } from './testkit.js';
import type { HostEntry } from './types.js';

/** Contract tests: the publisher's output against the REAL renderer and the REAL snapshot-server request handler (same code the container runs). */

describe('renderer capabilities are honest', () => {
  const full = content();
  const snap = (): ReturnType<typeof validateSnapshot> => validateSnapshot({
    schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: SITE, publicationVersion: 1, locale: 'en', canonicalHost: HOST, publishedAt: '2026-12-26T09:00:00Z', validUntil: '2026-12-27T09:00:00Z',
    entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] }, title: 'Sample Clinic', theme: full.locales[0]!.theme, business: full.locales[0]!.business, pages: full.locales[0]!.pages,
  });

  it('every feature the renderer lists is actually painted', () => {
    const r = snap(); expect(r.ok).toBe(true);
    if (!r.ok) return;
    const html = renderPage(r.value, '/') ?? '';
    if (RENDERER_CAPABILITIES.features.theme) expect(html).toContain('data-kx-palette="pal-forest"');
    if (RENDERER_CAPABILITIES.features.business) { expect(html).toContain('application/ld+json'); expect(html).toContain('+20 2 5555 0100'); }
  });
  it('the capability document parses through the publisher\'s own contract parser', () => {
    const p = parseCapabilities(JSON.parse(JSON.stringify(RENDERER_CAPABILITIES)));
    expect(p).not.toBe('UNAVAILABLE');
    expect(negotiate(full.locales, p).degraded).toEqual([]);
  });
  it('parseCapabilities rejects anything that is not the v1 document', () => {
    for (const bad of [null, 'x', {}, { contract: 'other' }, { ...RENDERER_CAPABILITIES, features: { theme: 'yes', business: true } }, { ...RENDERER_CAPABILITIES, snapshotSchemaVersions: ['1'] }]) expect(parseCapabilities(bad)).toBe('UNAVAILABLE');
  });
  it('an older renderer would refuse the new fields: that is why they are gated (closed schema, MEASURED against the legacy key set)', () => {
    const LEGACY_TOP_KEYS = ['schemaVersion', 'kind', 'publicRef', 'publicationVersion', 'locale', 'canonicalHost', 'publishedAt', 'validUntil', 'entitlement', 'title', 'description', 'pages'];
    const r = snap(); if (!r.ok) throw new Error('fixture');
    expect(Object.keys(r.value).filter((k) => !LEGACY_TOP_KEYS.includes(k)).sort()).toEqual(['business', 'theme']);
  });
  it('with an older renderer the publisher emits ONLY keys the older schema knows', async () => {
    const LEGACY_TOP_KEYS = ['schemaVersion', 'kind', 'publicRef', 'publicationVersion', 'locale', 'canonicalHost', 'publishedAt', 'validUntil', 'entitlement', 'title', 'description', 'pages'];
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w);
    for (const o of w.writer.objects.values()) expect(Object.keys(o.snapshot).every((k) => LEGACY_TOP_KEYS.includes(k))).toBe(true);
  });
});

describe('HttpCapabilityProbe reads the DEPLOYED renderer', () => {
  const serve = async (status: number, body: string): Promise<{ url: string; close: () => void }> => {
    const s = createServer((_q, r) => { r.statusCode = status; r.setHeader('content-type', 'application/json'); r.end(body); });
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/__capabilities`, close: () => s.close() };
  };
  it('parses a healthy answer', async () => {
    const s = await serve(200, JSON.stringify(RENDERER_CAPABILITIES));
    try { expect(await new HttpCapabilityProbe({ url: s.url }).probe()).toMatchObject({ features: { theme: true, business: true } }); } finally { s.close(); }
  });
  it('anything else is UNAVAILABLE, never a guess', async () => {
    for (const [st, body] of [[500, '{}'], [200, 'not json'], [200, '{"contract":"x"}']] as const) {
      const s = await serve(st, body);
      try { expect(await new HttpCapabilityProbe({ url: s.url }).probe()).toBe('UNAVAILABLE'); } finally { s.close(); }
    }
    expect(await new HttpCapabilityProbe({ url: 'http://127.0.0.1:9/', timeoutMs: 200 }).probe()).toBe('UNAVAILABLE');
  });
});

describe('HttpCapabilityProbe against the REAL snapshot-server `/__capabilities` route (probe/endpoint contract)', () => {
  const rt = buildRuntime({ port: 0, kxEnv: 'test', ingressSecrets: ['synthetic-contract-secret'], mode: 'none', fixtureDir: null, storage: null, feedStorage: null, keyring: null, feed: { shards: 1, maxStalenessMs: 10_000, pollMs: 2_000 }, lkgMaxAgeMs: 0 });
  const host = async (): Promise<{ url: string; close: () => void }> => {
    const s = createServer((q, r) => { void route({ method: q.method ?? 'GET', url: q.url ?? '/', headers: q.headers }, rt).then((o) => { r.writeHead(o.status, o.headers); r.end(o.body); }); });
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/__capabilities`, close: () => s.close() };
  };
  it('the probe reads the endpoint and gets exactly what the renderer lists (no tenant data in the body)', async () => {
    const s = await host();
    try {
      const caps = await new HttpCapabilityProbe({ url: s.url }).probe();
      expect(caps).toEqual(parseCapabilities(JSON.parse(JSON.stringify(RENDERER_CAPABILITIES))));
      expect(caps).toMatchObject({ snapshotSchemaMax: 1, snapshotSchemaVersions: [1], features: { theme: true, business: true }, rendererVersion: RENDERER_CAPABILITIES.rendererVersion });
      const raw = await (await fetch(s.url)).text();
      expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['appearanceCatalogVersion', 'contract', 'features', 'rendererVersion', 'snapshotSchemaMax', 'snapshotSchemaVersions']);
      expect(negotiate(content().locales, caps).degraded).toEqual([]);
    } finally { s.close(); }
  });
  it('a probe that carries edge headers is edge traffic: the endpoint is not reachable that way (UNAVAILABLE, never a guess)', async () => {
    const s = await host();
    try { expect(await new HttpCapabilityProbe({ url: s.url, headers: () => ({ 'x-kiorly-edge-sig': 'x' }) }).probe()).toBe('UNAVAILABLE'); } finally { s.close(); }
  });
});

describe('capability document additive fields', () => {
  it('older documents without them still parse; inconsistent or mistyped ones are not trusted', () => {
    const old: Record<string, unknown> = { ...RENDERER_CAPABILITIES }; delete old['snapshotSchemaMax']; delete old['rendererVersion'];
    expect(parseCapabilities(old)).toMatchObject({ features: { theme: true, business: true } });
    expect(parseCapabilities({ ...RENDERER_CAPABILITIES, snapshotSchemaMax: 2 })).toBe('UNAVAILABLE');
    expect(parseCapabilities({ ...RENDERER_CAPABILITIES, snapshotSchemaMax: '1' })).toBe('UNAVAILABLE');
    expect(parseCapabilities({ ...RENDERER_CAPABILITIES, rendererVersion: 1 })).toBe('UNAVAILABLE');
  });
});

/** Adapter from the publisher's memory store to the snapshot server's read ports (the shape W275's production adapters implement). */
function dataPlane(w: World): Deps {
  const store: SnapshotStore = {
    getHostEntry: async (host) => (w.writer.hostEntries.get(host) as ServerHostEntry | undefined) ?? null,
    getSnapshot: async (siteRef, version, locale) => {
      const key = `sites/${siteRef}/v${version}/${locale}.json`;
      const o = w.writer.objects.get(key);
      const m = w.writer.metas.get(key);
      return o && m ? { object: o.snapshot, bindingEpoch: m.bindingEpoch } : null;
    },
  };
  /** Contract for the feed adapter: a revocation applies to versions up to `upToVersion`; a deliberate later publication is not covered. */
  const revocations: RevocationSource = {
    activeFor: async (siteRef) => {
      const entry = [...w.writer.hostEntries.values()].find((e) => e.siteRef === siteRef);
      return w.revocations.events.filter((e) => e.siteRef === siteRef && (entry?.publicationVersion ?? 0) <= e.upToVersion)
        .map((e, i): RevocationEvent => ({ schemaVersion: 1, eventRef: `evt_test${i}aaaaaa`, type: e.reason === 'UNPUBLISHED' ? 'site.unpublished' : 'site.suspended', siteRef, occurredAt: '2026-12-26T09:00:00Z', ...(e.reason === 'UNPUBLISHED' ? {} : { reason: 'POLICY' as const }) }) as RevocationEvent);
    },
  };
  return { store, revocations, verifyHost: () => HOST, now: () => w.clock.now() };
}
const get = (host = HOST): Parameters<typeof handle>[0] => ({ method: 'GET', url: '/', headers: { host } });

describe('publish to serve through the real request handler', () => {
  it('a publisher host entry satisfies the server host-entry type (compile-time pin)', () => {
    const e: HostEntry = { host: HOST, siteRef: SITE, publicationVersion: 1, locale: 'en', bindingEpoch: 1, state: 'ACTIVE', snapshotHash: 'sha256:x' };
    const server: ServerHostEntry = e; const back: HostEntry = server;
    expect(back.host).toBe(HOST);
  });

  it('serves the published site: theme, structured data, canonical host', async () => {
    const w = makeWorld(); await publishNow(w);
    const r = await handle(get(), dataPlane(w));
    expect(r.status).toBe(200);
    expect(r.body).toContain('Sample Clinic');
    expect(r.body).toContain('data-kx-palette="pal-forest"');
    expect(r.body).toContain('application/ld+json');
  });

  it('an older renderer still serves the degraded (plain) snapshot', async () => {
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w);
    const r = await handle(get(), dataPlane(w));
    expect(r.status).toBe(200);
    expect(r.body).not.toContain('data-kx-palette');
  });

  it('a failed publish never changes what is served', async () => {
    const w = makeWorld(); await publishNow(w, 'r1');
    const before = (await handle(get(), dataPlane(w))).body;
    const c = content(); c.locales[0]!.title = 'Changed'; w.source.sites.set(SITE, c);
    w.writer.faults.failAlways('store.activate');
    await publishNow(w, 'r2');
    expect((await handle(get(), dataPlane(w))).body).toBe(before);
  });

  it('suspend: the next request is denied, and a stale ACTIVE host entry cannot bring it back (revocation wins)', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.suspend(SITE, 'ops:o1');
    expect((await handle(get(), dataPlane(w))).status).toBe(404);
    const e = w.writer.hostEntries.get(HOST)!; w.writer.hostEntries.set(HOST, { ...e, state: 'ACTIVE' }); // a lagging replica still says ACTIVE
    expect((await handle(get(), dataPlane(w))).status).toBe(404);
  });

  it('resume then a deliberate new publication serves again; the revoked version stays dead', async () => {
    const w = makeWorld(); await publishNow(w);
    await w.service.suspend(SITE, 'ops:o1'); await w.service.resume(SITE, 'ops:o1');
    expect((await handle(get(), dataPlane(w))).status).toBe(404);
    await publishNow(w, 'r2');
    const r = await handle(get(), dataPlane(w));
    expect(r.status).toBe(200);
  });

  it('a host reassigned to a new epoch never shows the previous tenant\'s snapshot', async () => {
    const w = makeWorld(); await publishNow(w);
    const e = w.writer.hostEntries.get(HOST)!; w.writer.hostEntries.set(HOST, { ...e, bindingEpoch: e.bindingEpoch + 1 });
    expect((await handle(get(), dataPlane(w))).status).toBe(404);
  });

  it('an unknown or spoofed host is not served (no default tenant)', async () => {
    const w = makeWorld(); await publishNow(w);
    const d = dataPlane(w); d.verifyHost = () => 'other.sites.example.com';
    expect((await handle(get('other.sites.example.com'), d)).status).toBe(404);
    d.verifyHost = () => null;
    expect((await handle(get(), d)).status).toBe(421);
  });
});
