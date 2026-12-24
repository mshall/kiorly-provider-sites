import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sealSnapshot, type PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import { handle } from './handler.js';
import { createHostVerifier, signIngress } from './ingress.js';
import { createFixtureStore, fixtureModeAllowed } from './fixture-store.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const SECRET = 'synthetic-fixture-secret';
const HOST = 'fixture-clinic.example.test';
const snap = (): PublishedSnapshot => ({
  schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: 'pub_f1x7ur3st0', publicationVersion: 2, locale: 'en', canonicalHost: 'fixture-clinic.example.test',
  publishedAt: '2026-12-25T10:00:00Z', validUntil: '2026-12-26T10:00:00Z', entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] }, title: 'Fixture Clinic',
  pages: [{ path: '/', title: 'Home', blocks: [{ type: 'heading', level: 1, text: 'Welcome' }] }],
});
const put = (dir: string, rel: string, v: unknown): void => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), typeof v === 'string' ? v : JSON.stringify(v)); };
const signed = (host: string): Record<string, string> => ({ 'x-kiorly-edge-host': host, 'x-kiorly-edge-id': 'e1', 'x-kiorly-edge-ts': String(NOW / 1000), 'x-kiorly-edge-sig': signIngress(SECRET, host, 'e1', NOW / 1000) });

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kx-fixture-'));
  const sealed = sealSnapshot(snap());
  put(dir, sealed.objectKey, sealed.snapshot);
  put(dir, sealed.objectKey.replace(/\.json$/, '.meta.json'), { bindingEpoch: 3 });
  put(dir, `hosts/${HOST}.json`, { host: HOST, siteRef: 'pub_f1x7ur3st0', publicationVersion: 2, locale: 'en', bindingEpoch: 3, state: 'ACTIVE', snapshotHash: sealed.hash });
  put(dir, 'hosts/broken.example.test.json', '{not json');
  put(dir, 'sites/pub_br0kenm3ta/v1/en.json', snap());
  put(dir, 'sites/pub_br0kenm3ta/v1/en.meta.json', { bindingEpoch: 'x' });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('fixture directory store', () => {
  it('reads a host entry, a snapshot with its binding epoch, and no revocations when none are filed', async () => {
    const s = createFixtureStore(dir);
    expect(await s.getHostEntry(HOST)).toMatchObject({ siteRef: 'pub_f1x7ur3st0', state: 'ACTIVE' });
    expect(await s.getSnapshot('pub_f1x7ur3st0', 2, 'en')).toMatchObject({ bindingEpoch: 3 });
    expect(await s.activeFor('pub_f1x7ur3st0')).toEqual([]);
  });
  it('unknown host or snapshot is null (not an error)', async () => {
    const s = createFixtureStore(dir);
    expect(await s.getHostEntry('nobody.example.test')).toBeNull();
    expect(await s.getSnapshot('pub_f1x7ur3st0', 9, 'en')).toBeNull();
  });
  it('a broken or malformed file is UNAVAILABLE, never served and never null', async () => {
    const s = createFixtureStore(dir);
    expect(await s.getHostEntry('broken.example.test')).toBe('UNAVAILABLE');
    expect(await s.getSnapshot('pub_br0kenm3ta', 1, 'en')).toBe('UNAVAILABLE');
  });
  it('no path part can leave the directory', async () => {
    const s = createFixtureStore(dir);
    for (const h of ['../hosts/x', 'a/b.example.test', '..%2f..', 'UPPER.example.test', '']) expect(await s.getHostEntry(h)).toBeNull();
    for (const r of ['../x', 'pub_a/../b', 'PUB_X']) { expect(await s.getSnapshot(r, 1, 'en')).toBeNull(); expect(await s.activeFor(r)).toBe('UNAVAILABLE'); }
    expect(await s.getSnapshot('pub_f1x7ur3st0', 2, '../en')).toBeNull();
  });
  it('is refused in pilot and prod, allowed in test and when unset', () => {
    expect(fixtureModeAllowed('prod')).toBe(false);
    expect(fixtureModeAllowed('pilot')).toBe(false);
    expect(fixtureModeAllowed('test')).toBe(true);
    expect(fixtureModeAllowed(undefined)).toBe(true);
  });
  it('drives the real handler: published page renders, a tampered object is refused, a filed suspension denies', async () => {
    const s = createFixtureStore(dir);
    const deps = { store: s, revocations: s, verifyHost: createHostVerifier([SECRET], () => NOW), now: () => NOW };
    const ok = await handle({ method: 'GET', url: '/', headers: signed(HOST) }, deps);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('<h1>Welcome</h1>');
    put(dir, 'sites/pub_f1x7ur3st0/v2/en.json', { ...snap(), title: 'Tampered' });
    expect((await handle({ method: 'GET', url: '/', headers: signed(HOST) }, deps)).status).toBe(404);
    const sealed = sealSnapshot(snap());
    put(dir, sealed.objectKey, sealed.snapshot);
    put(dir, 'revocations/pub_f1x7ur3st0.json', [{ schemaVersion: 1, eventRef: 'evt_fixture0001', type: 'site.suspended', siteRef: 'pub_f1x7ur3st0', occurredAt: '2026-12-25T11:59:00Z', reason: 'POLICY' }]);
    expect((await handle({ method: 'GET', url: '/', headers: signed(HOST) }, deps)).status).toBe(404);
  });
});
