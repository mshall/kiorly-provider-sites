import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateSigningKey } from '@kiorly/provider-sites-signing';
import { loadConfig, secretReader } from './config.js';

const snap = generateSigningKey('key_snap01', 'snapshot'), rev = generateSigningKey('key_rev001', 'revocation');
const ring = JSON.stringify({ keys: [snap.entry, rev.entry] });
const base = { SNAPSHOT_FS_DIR: '/data', SNAPSHOT_KEYRING: ring, PROVIDER_SITE_INGRESS_SECRETS: 'a,b' };
const s3 = { SNAPSHOT_S3_BUCKET: 'kx-snapshots', SNAPSHOT_S3_ENDPOINT: 'https://s3.example.test', SNAPSHOT_S3_REGION: 'eu-test-1', SNAPSHOT_S3_ACCESS_KEY_ID: 'AKTEST', SNAPSHOT_S3_SECRET_ACCESS_KEY: 'sk', SNAPSHOT_KEYRING: ring };

describe('runtime configuration', () => {
  it('no store configured is mode none (serves nothing)', () => expect(loadConfig({}).mode).toBe('none'));
  it('a filesystem store with a keyring is signed mode with the documented defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ mode: 'signed', port: 4320, ingressSecrets: ['a', 'b'], feed: { shards: 1, maxStalenessMs: 10_000, pollMs: 2_000 }, lkgMaxAgeMs: 86_400_000 });
    expect(c.storage).toEqual({ kind: 'fs', dir: '/data' });
  });
  it('an S3-compatible store (AWS S3, Huawei OBS, MinIO) is configured by endpoint, region and bucket; credentials are read lazily', async () => {
    const c = loadConfig({ ...s3, SNAPSHOT_S3_PATH_STYLE: 'false', SNAPSHOT_S3_COMPARE_AND_SWAP: 'true' });
    expect(c.storage).toMatchObject({ kind: 's3', bucket: 'kx-snapshots', pathStyle: false, compareAndSwap: true });
    expect(await (c.storage as { credentials: () => Promise<unknown> }).credentials()).toEqual({ accessKeyId: 'AKTEST', secretAccessKey: 'sk' });
  });
  it('credentials can come from mounted files and are re-read, so rotation needs no restart', async () => {
    const d = mkdtempSync(join(tmpdir(), 'kx-cfg-'));
    try {
      const f = join(d, 'secret'); writeFileSync(f, 'one\n');
      const r = secretReader({ X_FILE: f }, 'X');
      expect(r()).toBe('one');
      writeFileSync(f, 'two\n');
      expect(r()).toBe('two');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  it('the feed may live in its own store (separate failure domain)', () => {
    const c = loadConfig({ ...base, REVOCATION_S3_BUCKET: 'kx-revocation', REVOCATION_S3_ENDPOINT: 'https://s3.example.test', REVOCATION_S3_REGION: 'eu-test-1', REVOCATION_S3_ACCESS_KEY_ID: 'a', REVOCATION_S3_SECRET_ACCESS_KEY: 'b' });
    expect(c.feedStorage).toMatchObject({ kind: 's3', bucket: 'kx-revocation' });
  });
  it('tunables are bounded: a staleness or poll outside the safe range stops the process', () => {
    expect(loadConfig({ ...base, REVOCATION_MAX_STALENESS_MS: '3000', REVOCATION_POLL_MS: '1000', REVOCATION_FEED_SHARDS: '8' }).feed).toEqual({ shards: 8, maxStalenessMs: 3_000, pollMs: 1_000 });
    for (const bad of [{ REVOCATION_MAX_STALENESS_MS: '500' }, { REVOCATION_MAX_STALENESS_MS: '90000' }, { REVOCATION_POLL_MS: '10' }, { REVOCATION_POLL_MS: '9000' }, { REVOCATION_FEED_SHARDS: '0' }, { PORT: '70000' }, { REVOCATION_MAX_STALENESS_MS: 'ten' }]) {
      expect(() => loadConfig({ ...base, ...bad })).toThrow(/configuration/);
    }
  });
  it('refuses a doubtful trust anchor: no keyring, no usable revocation key, malformed keys, both store kinds at once', () => {
    expect(() => loadConfig({ SNAPSHOT_FS_DIR: '/data' })).toThrow(/KEYRING/);
    expect(() => loadConfig({ ...base, SNAPSHOT_KEYRING: JSON.stringify({ keys: [snap.entry] }) })).toThrow(/revocation key/);
    expect(() => loadConfig({ ...base, SNAPSHOT_KEYRING: JSON.stringify({ keys: [rev.entry] }) })).toThrow(/snapshot key/);
    expect(() => loadConfig({ ...base, SNAPSHOT_KEYRING: JSON.stringify({ keys: [{ ...snap.entry, publicKey: 'x' }, rev.entry] }) })).toThrow(/publicKey/);
    expect(() => loadConfig({ ...base, ...s3 })).toThrow(/both set/);
    expect(() => loadConfig({ ...s3, SNAPSHOT_S3_SECRET_ACCESS_KEY: '' })).toThrow(/ACCESS_KEY/);
    expect(() => loadConfig({ ...s3, SNAPSHOT_S3_ENDPOINT: '' })).toThrow(/ENDPOINT/);
  });
  it('the unsigned fixture store is refused in pilot and production and cannot be mixed with a signed store', () => {
    expect(loadConfig({ SNAPSHOT_FIXTURE_DIR: '/f', KX_ENV: 'test' }).mode).toBe('fixture');
    for (const env of ['prod', 'pilot']) expect(() => loadConfig({ SNAPSHOT_FIXTURE_DIR: '/f', KX_ENV: env })).toThrow(/refused/);
    expect(() => loadConfig({ SNAPSHOT_FIXTURE_DIR: '/f', ...base })).toThrow(/cannot be combined/);
  });
});
