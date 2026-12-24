import { randomBytes } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertSafeKey, assertSafePrefix, etagOf, pageOf, PreconditionFailedError, StoreUnavailableError, type ObjectStoreAdapter, type PutOptions, type StoredObject } from './adapter.js';

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

/**
 * Filesystem adapter (single host: local runs, the private TEST rehearsal, an NFS or disk-backed deployment). Writes go to a temp file in the same directory
 * and are published with `rename` (atomic replace) or `link` (atomic create-if-absent), so a reader never sees a partial object. Compare-and-swap is
 * serialised inside one process only, which is why `compareAndSwap` is false: the engine then uses its settle step.
 */
export class FilesystemAdapter implements ObjectStoreAdapter {
  readonly capabilities = { compareAndSwap: false, kind: 'filesystem' } as const;
  constructor(private readonly root: string) {}
  private path(key: string): string { assertSafeKey(key); return join(this.root, ...key.split('/')); }
  async get(key: string): Promise<StoredObject | null> {
    const p = this.path(key);
    try { const b = await readFile(p); return { bytes: new Uint8Array(b), etag: etagOf(b) }; }
    catch (e) { if (code(e) === 'ENOENT' || code(e) === 'ENOTDIR') return null; throw new StoreUnavailableError('filesystem read failed', e); }
  }
  async put(key: string, bytes: Uint8Array, opts: PutOptions = {}): Promise<{ etag: string }> {
    const target = this.path(key);
    try {
      if (opts.ifMatch !== undefined) { const cur = await this.get(key); if (!cur || cur.etag !== opts.ifMatch) throw new PreconditionFailedError(key); }
      await mkdir(dirname(target), { recursive: true });
      const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
      await writeFile(tmp, bytes, { flag: 'wx' });
      try {
        if (opts.ifNoneMatch) await link(tmp, target); else await rename(tmp, target);
      } catch (e) {
        if (code(e) === 'EEXIST') throw new PreconditionFailedError(key);
        throw e;
      } finally { await unlink(tmp).catch(() => undefined); }
      return { etag: etagOf(bytes) };
    } catch (e) {
      if (e instanceof PreconditionFailedError) throw e;
      throw new StoreUnavailableError('filesystem write failed', e);
    }
  }
  async delete(key: string): Promise<void> {
    const p = this.path(key);
    try { await unlink(p); } catch (e) { if (code(e) !== 'ENOENT') throw new StoreUnavailableError('filesystem delete failed', e); }
  }
  async list(prefix: string, opts: { limit?: number; cursor?: string } = {}): Promise<{ keys: string[]; cursor?: string }> {
    assertSafePrefix(prefix);
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      let names: string[];
      try { names = await readdir(join(this.root, ...rel.split('/').filter(Boolean))); } catch (e) { if (code(e) === 'ENOENT' || code(e) === 'ENOTDIR') return; throw e; }
      for (const n of names) {
        if (n.includes('.tmp-')) continue;
        const r = rel ? `${rel}/${n}` : n;
        const isDir = (await stat(join(this.root, ...r.split('/')))).isDirectory();
        if (isDir) { if (r.startsWith(prefix) || prefix.startsWith(`${r}/`)) await walk(r); } else if (r.startsWith(prefix)) out.push(r);
      }
    };
    try { await walk(''); } catch (e) { throw new StoreUnavailableError('filesystem list failed', e); }
    return pageOf(out.sort(), opts);
  }
  async health(): Promise<void> {
    try { await stat(this.root); } catch (e) { throw new StoreUnavailableError('filesystem root unavailable', e); }
  }
}
