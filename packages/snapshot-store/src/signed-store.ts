import { verifySealed } from '@kiorly/provider-sites-site-model';
import { NOOP_METRICS, type Keyring, type MetricsSink } from '@kiorly/provider-sites-signing';
import type { ObjectStoreAdapter } from './adapter.js';
import { HOST_RE, LOCALE_RE, REF_RE, hostKey, objectKey, readManifest, readPointer, toHostEntry } from './format.js';
import type { HostEntry, SnapshotRecord, SnapshotStore, Unavailable } from './types.js';

export interface SignedStoreOptions { metrics?: MetricsSink; maxTrackedHosts?: number }

/**
 * The serving-side store: read-only, verifies every object before it is believed, and answers the existing `SnapshotStore` port, so everything after the port
 * (tombstones, hash check, revocations, rendering) is unchanged.
 *  - Anything that fails verification (malformed, bad or unknown signature, revoked or expired key, wrong host or version in the signed document, hash mismatch)
 *    is `null`: the handler answers the same empty 404 as for a site that does not exist, and a counter (closed reason vocabulary) records it.
 *  - Anything the store cannot answer (network, 5xx, permission) is UNAVAILABLE: 503, never cached, never confused with "missing".
 *  - Replay of an older, correctly signed pointer is refused: a per-host high-water mark of the generation (a restart forgets it; then the revocation feed and the
 *    tombstone in the newer pointer are what protect, see docs/STORAGE.md section 6).
 */
export function createSignedSnapshotStore(adapter: ObjectStoreAdapter, ring: Keyring, opts: SignedStoreOptions = {}): SnapshotStore {
  const metrics = opts.metrics ?? NOOP_METRICS;
  const seen = new Map<string, number>();
  const maxTracked = opts.maxTrackedHosts ?? 20_000;
  const bad = (kind: string, reason: string): null => { metrics.inc('snapshot_store_integrity_failures_total', { kind, reason }); return null; };
  const absent = (kind: string): Unavailable => { metrics.inc('snapshot_store_referenced_object_absent_total', { kind }); return 'UNAVAILABLE'; };

  return {
    async getHostEntry(host: string): Promise<HostEntry | null | Unavailable> {
      if (!HOST_RE.test(host)) return null;
      const r = await readPointer(adapter, ring, hostKey(host));
      if (r.kind === 'unavailable') return 'UNAVAILABLE';
      if (r.kind === 'missing') return null;
      if (r.kind === 'invalid') return bad('pointer', r.reason);
      if (r.doc.host !== host) return bad('pointer', 'PATH_MISMATCH');
      const hw = seen.get(host) ?? 0;
      if (r.doc.generation < hw) { metrics.inc('snapshot_store_rollback_refused_total'); return null; }
      seen.delete(host); seen.set(host, r.doc.generation);
      if (seen.size > maxTracked) seen.delete(seen.keys().next().value as string);
      return toHostEntry(r.doc);
    },

    async getSnapshot(siteRef: string, publicationVersion: number, locale: string): Promise<SnapshotRecord | null | Unavailable> {
      if (!REF_RE.test(siteRef) || !Number.isInteger(publicationVersion) || publicationVersion < 1 || !LOCALE_RE.test(locale)) return null;
      const m = await readManifest(adapter, ring, siteRef, publicationVersion, locale);
      if (m.kind === 'unavailable') return 'UNAVAILABLE';
      // A pointer is written only after its objects, so a referenced object that is absent is replica lag or a store fault, never "no such site": 503 (and the verified copy while the feed is fresh), counted.
      if (m.kind === 'missing') return absent('manifest');
      if (m.kind === 'invalid') return bad('manifest', m.reason);
      if (m.doc.siteRef !== siteRef || m.doc.publicationVersion !== publicationVersion || m.doc.locale !== locale) return bad('manifest', 'PATH_MISMATCH');
      let got;
      try { got = await adapter.get(objectKey(siteRef, publicationVersion, locale)); } catch { return 'UNAVAILABLE'; }
      if (!got) return absent('object');
      let object: unknown;
      try { object = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(got.bytes)); } catch { return bad('object', 'MALFORMED'); }
      if (!verifySealed(m.doc.snapshotHash, object)) return bad('object', 'HASH_MISMATCH');
      return { object, bindingEpoch: m.doc.bindingEpoch };
    },
  };
}
