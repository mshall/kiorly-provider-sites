import { NOOP_METRICS, type MetricsSink } from '@kiorly/provider-sites-signing';
import type { HostEntry, SnapshotRecord, SnapshotStore } from './types.js';

export interface ResilientOptions {
  /** True only while the signed revocation feed is fresh and verified. The cache is never used without it (design 2.5: stale content only under a fresh heartbeat). */
  revocationAuthoritative: () => boolean;
  now?: () => number;
  /** How long a verified copy may stand in for an unreachable store (default 24 h, the founder-approved stale window). */
  maxAgeMs?: number;
  maxEntries?: number;
  metrics?: MetricsSink;
}
export interface ResilientStore extends SnapshotStore {
  /** Drop every cached copy of a site (called when a revocation for it is applied, so a copy can never outlive the event that withdrew it). */
  evictSite(siteRef: string): void;
  evictHost(host: string): void;
  size(): number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
type Slot<T> = { value: T; at: number };

/**
 * Last-known-good for the serving path: remembers verified answers and serves one only when the store is UNAVAILABLE, the revocation feed is authoritative,
 * the copy is younger than the stale window, and (for a host entry) it was ACTIVE. A successful read that says "missing" or "tombstoned" erases the copy,
 * so a copy never survives knowledge that the content is gone. It never writes to the store and never restores anything a revocation event has withdrawn
 * (the handler still applies the events to whatever this returns).
 */
export function createResilientStore(primary: SnapshotStore, opts: ResilientOptions): ResilientStore {
  const now = opts.now ?? (() => Date.now());
  const maxAge = opts.maxAgeMs ?? DAY_MS;
  const maxEntries = opts.maxEntries ?? 512;
  const metrics = opts.metrics ?? NOOP_METRICS;
  const hosts = new Map<string, Slot<HostEntry>>();
  const snaps = new Map<string, Slot<SnapshotRecord>>();
  const remember = <T>(m: Map<string, Slot<T>>, k: string, value: T): void => { m.delete(k); m.set(k, { value, at: now() }); if (m.size > maxEntries) m.delete(m.keys().next().value as string); };
  const usable = <T>(s: Slot<T> | undefined): s is Slot<T> => s !== undefined && opts.revocationAuthoritative() && now() - s.at <= maxAge && now() >= s.at;
  const snapKey = (r: string, v: number, l: string): string => `${r}|${v}|${l}`;

  return {
    async getHostEntry(host) {
      const r = await primary.getHostEntry(host);
      if (r === 'UNAVAILABLE') {
        const s = hosts.get(host);
        if (usable(s) && s.value.state === 'ACTIVE') { metrics.inc('snapshot_store_lkg_served_total', { kind: 'host' }); return s.value; }
        return 'UNAVAILABLE';
      }
      if (r === null || r.state !== 'ACTIVE') hosts.delete(host); else remember(hosts, host, r);
      return r;
    },
    async getSnapshot(siteRef, publicationVersion, locale) {
      const k = snapKey(siteRef, publicationVersion, locale);
      const r = await primary.getSnapshot(siteRef, publicationVersion, locale);
      if (r === 'UNAVAILABLE') {
        const s = snaps.get(k);
        if (usable(s)) { metrics.inc('snapshot_store_lkg_served_total', { kind: 'snapshot' }); return s.value; }
        return 'UNAVAILABLE';
      }
      if (r === null) snaps.delete(k); else remember(snaps, k, r);
      return r;
    },
    evictSite(siteRef) {
      for (const [h, s] of hosts) if (s.value.siteRef === siteRef) hosts.delete(h);
      for (const k of snaps.keys()) if (k.startsWith(`${siteRef}|`)) snaps.delete(k);
    },
    evictHost(host) { hosts.delete(host); },
    size: () => hosts.size + snaps.size,
  };
}
