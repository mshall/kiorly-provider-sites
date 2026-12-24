import { MetricsRegistry } from '@kiorly/provider-sites-signing';
import { FilesystemAdapter, S3Adapter, createResilientStore, createSignedSnapshotStore, NO_CDN_PURGE, type CdnPurgeHook, type ObjectStoreAdapter } from '@kiorly/provider-sites-snapshot-store';
import { RevocationFeedClient, storeFeedSource } from '@kiorly/provider-sites-revocation-feed';
import type { StorageConfig, RuntimeConfig } from './config.js';
import { createFixtureStore } from './fixture-store.js';
import type { Deps } from './handler.js';
import { createHostVerifier } from './ingress.js';
import type { RevocationSource, SnapshotStore } from './ports.js';

export interface Runtime {
  deps: Deps;
  metrics: MetricsRegistry;
  configured: boolean;
  source: 'none' | 'fixture-dir' | 'signed-store';
  /** Store reachability (cached for 2 s so a probe storm cannot hammer the store) and feed freshness, as `/readyz` reports them. */
  ready(): Promise<{ ready: boolean; reason: string }>;
  start(): void;
  stop(): void;
  /** One feed poll now (tests and the e2e); the running server polls on its own timer. */
  pollFeed(): Promise<void>;
}

export function adapterFor(c: StorageConfig): ObjectStoreAdapter {
  return c.kind === 'fs' ? new FilesystemAdapter(c.dir)
    : new S3Adapter({ endpoint: c.endpoint, region: c.region, bucket: c.bucket, pathStyle: c.pathStyle, compareAndSwap: c.compareAndSwap, credentials: c.credentials });
}

const unavailableStore: SnapshotStore = { getHostEntry: async () => 'UNAVAILABLE', getSnapshot: async () => 'UNAVAILABLE' };
const unavailableRevocations: RevocationSource = { activeFor: async () => 'UNAVAILABLE' };

/** Builds the data plane from a validated configuration. `purge` is the CDN adapter (another lane); until it is wired the metric `purge_unconfirmed_total` says so. */
export function buildRuntime(c: RuntimeConfig, opts: { now?: () => number; purge?: CdnPurgeHook; adapter?: ObjectStoreAdapter; feedAdapter?: ObjectStoreAdapter } = {}): Runtime {
  const now = opts.now ?? (() => Date.now());
  const metrics = new MetricsRegistry();
  const verifyHost = createHostVerifier(c.ingressSecrets, now);
  const purge = opts.purge ?? NO_CDN_PURGE;

  if (c.mode === 'fixture') {
    const fx = createFixtureStore(c.fixtureDir as string);
    return { deps: { store: fx, revocations: fx, verifyHost, now }, metrics, configured: true, source: 'fixture-dir', ready: async () => ({ ready: true, reason: 'fixture' }), start: () => undefined, stop: () => undefined, pollFeed: async () => undefined };
  }
  if (c.mode === 'none' || !c.storage || !c.keyring) {
    return { deps: { store: unavailableStore, revocations: unavailableRevocations, verifyHost, now }, metrics, configured: false, source: 'none', ready: async () => ({ ready: false, reason: 'not_configured' }), start: () => undefined, stop: () => undefined, pollFeed: async () => undefined };
  }

  const adapter = opts.adapter ?? adapterFor(c.storage);
  const feedAdapter = opts.feedAdapter ?? (c.feedStorage ? adapterFor(c.feedStorage) : adapter);
  const feed = new RevocationFeedClient({
    source: storeFeedSource(feedAdapter), ring: c.keyring, shardCount: c.feed.shards, pollMs: c.feed.pollMs, maxStalenessMs: c.feed.maxStalenessMs, now, metrics,
    onRevocation: (e, info) => {
      resilient.evictSite(e.siteRef); // a cached copy never outlives the event that withdrew it
      if (info.initial) return;
      void purge.purge({ reason: 'REVOCATION', siteRef: e.siteRef, hosts: e.type === 'domain.reassigned' ? [e.host] : [], ...(e.type === 'media.consent.withdrawn' ? { mediaHandles: [e.mediaHandle] } : {}), eventRef: e.eventRef, commitAtMs: Date.parse(e.occurredAt) })
        .then((o) => metrics.inc(o.accepted ? 'purge_requested_total' : 'purge_unconfirmed_total'), () => metrics.inc('purge_unconfirmed_total'));
    },
  });
  const resilient = createResilientStore(createSignedSnapshotStore(adapter, c.keyring, { metrics }), { revocationAuthoritative: () => feed.isAuthoritative(), now, maxAgeMs: c.lkgMaxAgeMs, metrics });

  let probe: { at: number; value: Promise<boolean> } | null = null;
  const storeUp = (): Promise<boolean> => {
    if (probe && now() - probe.at < 2_000) return probe.value;
    probe = { at: now(), value: Promise.all([adapter.health(), feedAdapter === adapter ? Promise.resolve() : feedAdapter.health()]).then(() => true, () => false) };
    return probe.value;
  };
  return {
    deps: { store: resilient, revocations: feed, verifyHost, now }, metrics, configured: true, source: 'signed-store',
    ready: async () => {
      const up = await storeUp();
      metrics.set('snapshot_store_up', up ? 1 : 0);
      if (!up) return { ready: false, reason: 'store_unavailable' };
      const h = feed.health();
      return h.ready ? { ready: true, reason: 'ready' } : { ready: false, reason: 'revocation_not_authoritative' };
    },
    start: () => feed.start(),
    stop: () => feed.stop(),
    pollFeed: () => feed.pollOnce(),
  };
}
