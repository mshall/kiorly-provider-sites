import { assertSafeKey, assertSafePrefix, etagOf, pageOf, PreconditionFailedError, StoreUnavailableError, type ObjectStoreAdapter, type PutOptions, type StoredObject } from './adapter.js';


/** In-memory adapter: tests, local rehearsal, and the reference behaviour every other adapter is compared with (see adapter.contract.ts). */
export class MemoryAdapter implements ObjectStoreAdapter {
  readonly capabilities = { compareAndSwap: true, kind: 'memory' } as const;
  private readonly data = new Map<string, Uint8Array>();
  /** Failure injection for drills: while set, every call throws StoreUnavailableError. */
  down = false;
  private up(): void { if (this.down) throw new StoreUnavailableError('memory adapter is down (injected)'); }
  async get(key: string): Promise<StoredObject | null> {
    this.up(); assertSafeKey(key);
    const b = this.data.get(key);
    return b ? { bytes: new Uint8Array(b), etag: etagOf(b) } : null;
  }
  async put(key: string, bytes: Uint8Array, opts: PutOptions = {}): Promise<{ etag: string }> {
    this.up(); assertSafeKey(key);
    const cur = this.data.get(key);
    if (opts.ifNoneMatch && cur) throw new PreconditionFailedError(key);
    if (opts.ifMatch !== undefined && (!cur || etagOf(cur) !== opts.ifMatch)) throw new PreconditionFailedError(key);
    const copy = new Uint8Array(bytes);
    this.data.set(key, copy);
    return { etag: etagOf(copy) };
  }
  async delete(key: string): Promise<void> { this.up(); assertSafeKey(key); this.data.delete(key); }
  async list(prefix: string, opts: { limit?: number; cursor?: string } = {}): Promise<{ keys: string[]; cursor?: string }> {
    this.up(); assertSafePrefix(prefix);
    return pageOf([...this.data.keys()].filter((k) => k.startsWith(prefix)).sort(), opts);
  }
  async health(): Promise<void> { this.up(); }
}
