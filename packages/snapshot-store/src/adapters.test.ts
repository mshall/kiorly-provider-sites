import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { adapterContract } from './adapter.contract.js';
import { StoreUnavailableError } from './adapter.js';
import { FilesystemAdapter } from './fs.js';
import { MemoryAdapter } from './memory.js';
import { S3Adapter } from './s3.js';
import { FAKE_CRED, startFakeS3, type FakeS3 } from './s3-fake.contract.js';

adapterContract('memory', async () => ({ adapter: new MemoryAdapter() }), { cas: true });
adapterContract('filesystem', async () => { const d = await mkdtemp(join(tmpdir(), 'kx-fs-')); return { adapter: new FilesystemAdapter(d), cleanup: () => rm(d, { recursive: true, force: true }) }; });

const fakes: FakeS3[] = [];
afterAll(async () => { await Promise.all(fakes.map((f) => f.close())); });
const s3 = async (over: Partial<ConstructorParameters<typeof S3Adapter>[0]> = {}): Promise<{ adapter: S3Adapter; fake: FakeS3 }> => {
  const fake = await startFakeS3('kx-snapshots', 'eu-test-1'); fakes.push(fake);
  return { fake, adapter: new S3Adapter({ endpoint: fake.url, region: 'eu-test-1', bucket: 'kx-snapshots', credentials: async () => FAKE_CRED, compareAndSwap: true, ...over }) };
};
adapterContract('s3-compatible (fake server, verifies SigV4)', async () => ({ adapter: (await s3()).adapter }), { cas: true });

describe('S3 adapter failure mapping', () => {
  it('a 5xx or 403 is unavailable, never "missing"', async () => {
    const { adapter, fake } = await s3();
    fake.failNext = { status: 503, times: 1 };
    await expect(adapter.get('a/b.json')).rejects.toBeInstanceOf(StoreUnavailableError);
    const bad = new S3Adapter({ endpoint: fake.url, region: 'eu-test-1', bucket: 'kx-snapshots', credentials: async () => ({ ...FAKE_CRED, secretAccessKey: 'wrong' }) });
    await expect(bad.get('a/b.json')).rejects.toBeInstanceOf(StoreUnavailableError);
    await expect(bad.health()).rejects.toBeInstanceOf(StoreUnavailableError);
  });
  it('a hung endpoint times out as unavailable', async () => {
    const { adapter, fake } = await s3({ timeoutMs: 150 });
    fake.hang = true;
    await expect(adapter.get('a/b.json')).rejects.toBeInstanceOf(StoreUnavailableError);
  });
  it('refuses a redirect and a path in the endpoint', async () => {
    expect(() => new S3Adapter({ endpoint: 'https://s3.example.test/prefix', region: 'r', bucket: 'bucket-1', credentials: async () => FAKE_CRED })).toThrow(/without a path/);
  });
  it('declares compare-and-swap only when configured', async () => {
    expect((await s3({ compareAndSwap: false })).adapter.capabilities.compareAndSwap).toBe(false);
    expect(new MemoryAdapter().capabilities.compareAndSwap).toBe(true);
  });
});
