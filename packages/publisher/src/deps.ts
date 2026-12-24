import type { AuditLog, Clock, EventSink, Metrics } from '@kiorly/provider-sites-cloud-adapters';
import type { RendererProbe } from './compat.js';
import type { ConsentCheck, HostDirectory, PreviewStore, PublishStore, PurgeRequester, RevocationPort, SiteSource, SnapshotWriter } from './ports.js';
import { DEFAULT_RETRY, type RetryPolicy } from './retry.js';

export interface PublisherConfig {
  retry: RetryPolicy;
  /** A claimed job not finished within this is considered abandoned and may be claimed again (crash recovery). */
  leaseMs: number;
  /** Default validity of a sealed snapshot. */
  defaultValidForMs: number;
  /** The refresh sweep republishes an active version when less than this remains. */
  refreshBeforeMs: number;
  /** Activation conflicts (another publisher won) re-planned in the same attempt before it counts as a failed attempt. */
  maxConflictRetries: number;
  previewTtlMs: number;
  /** Automatic redrives of a dead-lettered job before it needs a human. */
  redriveLimit: number;
  /** Versions kept in `SiteRecord.history`. */
  historyLimit: number;
}

export const DEFAULT_CONFIG: PublisherConfig = {
  retry: DEFAULT_RETRY, leaseMs: 120_000, defaultValidForMs: 30 * 24 * 3_600_000, refreshBeforeMs: 7 * 24 * 3_600_000,
  maxConflictRetries: 3, previewTtlMs: 3_600_000, redriveLimit: 3, historyLimit: 20,
};

export interface PublisherDeps {
  source: SiteSource;
  consent: ConsentCheck;
  hosts: HostDirectory;
  probe: RendererProbe;
  writer: SnapshotWriter;
  revocations: RevocationPort;
  purger: PurgeRequester;
  previews: PreviewStore;
  store: PublishStore;
  audit: AuditLog;
  metrics: Metrics;
  events: EventSink;
  clock: Clock;
  /** Jitter source in [0,1). Injected so tests are deterministic. */
  rng: () => number;
  config: PublisherConfig;
}
