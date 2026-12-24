import { describe, expect, it } from 'vitest';
import { PreconditionFailedError, StoreUnavailableError, type ObjectStoreAdapter } from './adapter.js';

/**
 * The adapter contract as an executable suite (docs/STORAGE.md section 2). A new adapter (another vendor, another store) is acceptable exactly when this passes against
 * the real service. In particular `ifNoneMatch` MUST be honoured atomically: an endpoint that ignores it would let two publishers both "create" the same key.
 */
export function adapterContract(name: string, make: () => Promise<{ adapter: ObjectStoreAdapter; cleanup?: () => Promise<void> }>, opts: { cas?: boolean } = {}): void {
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
  const text = (b: Uint8Array): string => new TextDecoder().decode(b);
  describe(`adapter contract: ${name}`, () => {
    it('get on a missing key is null, put then get round-trips', async () => {
      const { adapter, cleanup } = await make();
      expect(await adapter.get('a/b.json')).toBeNull();
      const { etag } = await adapter.put('a/b.json', bytes('one'));
      const got = await adapter.get('a/b.json');
      expect(text(got!.bytes)).toBe('one');
      expect(got!.etag).toBe(etag);
      await cleanup?.();
    });
    it('create-only put refuses an existing key and leaves it untouched', async () => {
      const { adapter, cleanup } = await make();
      await adapter.put('k/1.json', bytes('first'), { ifNoneMatch: true });
      await expect(adapter.put('k/1.json', bytes('second'), { ifNoneMatch: true })).rejects.toBeInstanceOf(PreconditionFailedError);
      expect(text((await adapter.get('k/1.json'))!.bytes)).toBe('first');
      await cleanup?.();
    });
    it('exactly one of many concurrent create-only writers wins', async () => {
      const { adapter, cleanup } = await make();
      const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => adapter.put('race/x.json', bytes(`w${i}`), { ifNoneMatch: true })));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof PreconditionFailedError)).toHaveLength(7);
      await cleanup?.();
    });
    it('plain put replaces atomically', async () => {
      const { adapter, cleanup } = await make();
      await adapter.put('p/1.json', bytes('v1')); await adapter.put('p/1.json', bytes('v2'));
      expect(text((await adapter.get('p/1.json'))!.bytes)).toBe('v2');
      await cleanup?.();
    });
    if (opts.cas) {
      it('compare-and-swap with the current etag succeeds, with a stale etag fails', async () => {
        const { adapter, cleanup } = await make();
        const { etag } = await adapter.put('c/1.json', bytes('a'));
        await adapter.put('c/1.json', bytes('b'), { ifMatch: etag });
        await expect(adapter.put('c/1.json', bytes('c'), { ifMatch: etag })).rejects.toBeInstanceOf(PreconditionFailedError);
        expect(text((await adapter.get('c/1.json'))!.bytes)).toBe('b');
        await cleanup?.();
      });
    }
    it('delete is idempotent; list returns keys under a prefix in order with paging', async () => {
      const { adapter, cleanup } = await make();
      for (const k of ['l/a.json', 'l/b.json', 'l/c.json', 'm/z.json']) await adapter.put(k, bytes(k));
      expect((await adapter.list('l/')).keys).toEqual(['l/a.json', 'l/b.json', 'l/c.json']);
      const p1 = await adapter.list('l/', { limit: 2 });
      expect(p1.keys).toEqual(['l/a.json', 'l/b.json']);
      expect((await adapter.list('l/', { limit: 2, cursor: p1.cursor! })).keys).toEqual(['l/c.json']);
      await adapter.delete('l/a.json'); await adapter.delete('l/a.json');
      expect(await adapter.get('l/a.json')).toBeNull();
      await cleanup?.();
    });
    it('refuses unsafe keys (traversal, absolute, empty segment, backslash, upper case)', async () => {
      const { adapter, cleanup } = await make();
      for (const k of ['../x', 'a/../b', '/abs', 'a//b', 'a\\b', 'A/B', '', 'a/./b', 'a/..b']) {
        await expect(adapter.get(k)).rejects.toThrow(/unsafe key/);
        await expect(adapter.put(k, bytes('x'))).rejects.toThrow(/unsafe key/);
      }
      await cleanup?.();
    });
    it('health resolves on a reachable store', async () => {
      const { adapter, cleanup } = await make();
      await expect(adapter.health()).resolves.toBeUndefined();
      await cleanup?.();
    });
  });
}
export { StoreUnavailableError };
