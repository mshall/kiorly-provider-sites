import type { ObjectStoreAdapter } from '@kiorly/provider-sites-snapshot-store';

/**
 * Where a node reads the feed from. Both calls throw when the source cannot be reached (the client counts it and keeps its previous, aging, state) and answer `null` when
 * the object does not exist. Content is untrusted until the client verifies it. The default source reads an object store through the same adapter contract as snapshots;
 * a dedicated HTTP or push source can implement the same two calls (docs/REVOCATION_FEED.md).
 */
export interface FeedSource {
  fetchDoc(shard: number): Promise<unknown>;
  fetchState(shard: number, stateRoot: string): Promise<unknown>;
}
export const docKey = (shard: number): string => `revocation/s${shard}/doc.json`;
export const stateKey = (shard: number, stateRoot: string): string => `revocation/s${shard}/state-${stateRoot.slice('sha256:'.length)}.json`;

async function readJson(adapter: ObjectStoreAdapter, key: string): Promise<unknown> {
  const got = await adapter.get(key);
  if (!got) return null;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(got.bytes)) as unknown; } catch { return 'MALFORMED_JSON'; }
}
export function storeFeedSource(adapter: ObjectStoreAdapter): FeedSource {
  return { fetchDoc: (shard) => readJson(adapter, docKey(shard)), fetchState: (shard, root) => readJson(adapter, stateKey(shard, root)) };
}
