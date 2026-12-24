import { createHash } from 'node:crypto';

/**
 * Storage adapter contract (see docs/STORAGE.md). The engine and the serving store use ONLY these seven operations, so any object store that can
 * read, write an object atomically and refuse a create when the key exists can back it: a local directory, memory, any S3-compatible service
 * (AWS S3, Huawei OBS, MinIO), or another vendor's blob store. No adapter-specific type leaks past this file.
 */
export interface StoredObject { bytes: Uint8Array; etag: string }

export interface PutOptions {
  /** Create only: fail with {@link PreconditionFailedError} when the key already exists. REQUIRED of every adapter (it is the arbiter of concurrent publishers). */
  ifNoneMatch?: boolean;
  /** Compare and swap: fail unless the stored object still has this etag. Optional; see `capabilities.compareAndSwap`. */
  ifMatch?: string;
  contentType?: string;
}

export interface AdapterCapabilities {
  /** `put(..., { ifMatch })` is honoured atomically by the backend. When false the engine falls back to its settle step. */
  compareAndSwap: boolean;
  /** Stable name used in logs and metrics (closed vocabulary: `memory`, `filesystem`, `s3`, ...). */
  kind: string;
}

export interface ObjectStoreAdapter {
  readonly capabilities: AdapterCapabilities;
  /** `null` when the key does not exist. Throws {@link StoreUnavailableError} for anything else that went wrong (network, 5xx, permission, timeout). */
  get(key: string): Promise<StoredObject | null>;
  /** Atomic single-object write: a reader sees the previous object or the new one, never a mix. Returns the new etag. */
  put(key: string, bytes: Uint8Array, opts?: PutOptions): Promise<{ etag: string }>;
  delete(key: string): Promise<void>;
  /** Keys under a prefix in key order, with an opaque continuation cursor. Strongly consistent with prior writes on the same adapter instance. */
  list(prefix: string, opts?: { limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }>;
  /** Resolves when the store is reachable and authorised for reads; throws {@link StoreUnavailableError} otherwise. Feeds `/readyz`. */
  health(): Promise<void>;
}

export class StoreUnavailableError extends Error {
  constructor(message: string, override readonly cause?: unknown) { super(message); this.name = 'StoreUnavailableError'; }
}
export class PreconditionFailedError extends Error {
  constructor(readonly key: string) { super('precondition failed'); this.name = 'PreconditionFailedError'; }
}

/** Closed key alphabet and shape: no traversal, no empty or dot segments, no backslash, bounded length. Every adapter calls this before it touches anything. */
const SEGMENT = /^[a-z0-9_][a-z0-9._-]{0,127}$/;
export function assertSafeKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > 512) throw new Error('unsafe key: length');
  const parts = key.split('/');
  if (parts.some((p) => !SEGMENT.test(p) || p === '.' || p === '..' || p.includes('..'))) throw new Error('unsafe key: segment');
}
export function assertSafePrefix(prefix: string): void {
  if (prefix === '') return;
  assertSafeKey(prefix.endsWith('/') ? prefix.slice(0, -1) : prefix);
}

/** Content-derived etag, quoted like S3 so adapters are interchangeable in tests. */
export const etagOf = (b: Uint8Array): string => `"${createHash('sha256').update(b).digest('hex').slice(0, 32)}"`;

/** One page of a sorted key list after `cursor` (shared by the adapters that list locally). */
export function pageOf(sortedKeys: readonly string[], opts: { limit?: number; cursor?: string }): { keys: string[]; cursor?: string } {
  const rest = sortedKeys.filter((k) => opts.cursor === undefined || k > opts.cursor);
  const limit = opts.limit ?? 1000;
  const keys = rest.slice(0, limit);
  return rest.length > limit ? { keys, cursor: keys[keys.length - 1] as string } : { keys };
}
