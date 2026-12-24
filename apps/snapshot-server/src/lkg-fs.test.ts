import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { signIngressHeaders } from '@kiorly/provider-sites-edge-signer';
import { generateSigningKey, Keyring } from '@kiorly/provider-sites-signing';
import { FilesystemAdapter, SnapshotStorageEngine, manifestKey } from '@kiorly/provider-sites-snapshot-store';
import { T_HOST_A, T_NOW, T_REF_A, testSeal } from '@kiorly/provider-sites-snapshot-store/testing';
import { FeedSigner } from '@kiorly/provider-sites-revocation-feed';
import { route } from './app.js';
import { buildRuntime } from './runtime.js';

const dir = mkdtempSync(join(tmpdir(), 'kx-lkg-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('last-known-good on a real directory', () => {
  it('a manifest that becomes unreadable (I/O error, not missing) keeps serving the verified copy while the feed is fresh', async () => {
    const sk = generateSigningKey('key_snap01', 'snapshot'), rk = generateSigningKey('key_rev001', 'revocation');
    const ring = new Keyring([sk.entry, rk.entry]);
    const ad = new FilesystemAdapter(dir);
    const now = (): number => T_NOW;
    const eng = new SnapshotStorageEngine(ad, ring, { keyId: sk.keyId, privateKey: sk.privateKey }, { now });
    const s = testSeal(); await eng.publish(s, 1);
    await eng.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: s.hash });
    await FeedSigner.fresh(ad, { shard: 0, shardCount: 1, keyId: rk.keyId, privateKey: rk.privateKey, now }).publish();
    const rt = buildRuntime({ port: 0, kxEnv: 'test', ingressSecrets: ['s'], mode: 'signed', fixtureDir: null, storage: { kind: 'fs', dir }, feedStorage: null, keyring: ring, feed: { shards: 1, maxStalenessMs: 10_000, pollMs: 2_000 }, lkgMaxAgeMs: 86_400_000 }, { now });
    await rt.pollFeed();
    const get = () => route({ method: 'GET', url: '/', headers: signIngressHeaders({ secrets: ['s'], host: T_HOST_A, edgeId: 'e', nowMs: now() }) }, rt);
    expect((await get()).status).toBe(200);
    const meta = join(dir, manifestKey(T_REF_A, 1, 'en'));
    rmSync(meta); mkdirSync(meta); // a directory where the file was: EISDIR
    expect((await get()).status).toBe(200);
    expect(rt.metrics.value('snapshot_store_lkg_served_total', { kind: 'snapshot' })).toBe(1);
  });
});
