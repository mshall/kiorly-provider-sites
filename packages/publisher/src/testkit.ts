import { ManualClock, MemoryAuditLog, MemoryEventSink, MemoryMetrics } from '@kiorly/provider-sites-cloud-adapters';
import { DEFAULT_CONFIG, type PublisherConfig, type PublisherDeps } from './deps.js';
import { MemoryConsent, MemoryHostDirectory, MemoryPreviewStore, MemoryProbe, MemoryPublishStore, MemoryPurger, MemoryRevocations, MemorySnapshotWriter, MemorySource } from './memory.js';
import { PublisherService } from './service.js';
import { PublishWorker } from './worker.js';
import { Reconciler } from './reconciler.js';
import type { SiteContent } from './types.js';

/** Synthetic fixtures and a wired world for tests (engine tests, and the host-registry integration). Invented clinic, reserved example domains, no real data. */
export const SITE = 'pub_abcd1234ef';
export const HOST = 'sample-clinic.sites.example.com';
export const START = Date.parse('2026-12-26T09:00:00Z');
export const FULL_CAPS = { snapshotSchemaVersions: [1], features: { theme: true, business: true }, appearanceCatalogVersion: 1 } as const;
export const OLD_CAPS = { snapshotSchemaVersions: [1], features: { theme: false, business: false }, appearanceCatalogVersion: 0 } as const;

export const content = (over: Partial<SiteContent> = {}): SiteContent => ({
  publicRef: SITE,
  entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] },
  locales: [
    {
      locale: 'en', title: 'Sample Clinic', description: 'A synthetic clinic',
      theme: { template: 'tpl-clinic-calm-v1', palette: 'pal-forest', fontPair: 'fp-humanist-v1', radius: 'MD' },
      business: { vertical: 'CLINIC', telephone: '+20 2 5555 0100', address: { street: '1 Sample Street', city: 'Cairo', region: 'Cairo Governorate', postalCode: '11511', country: 'EG' }, openingHours: [{ days: ['Sunday', 'Monday'], opens: '09:00', closes: '17:00' }] },
      pages: [{ path: '/', title: 'Home', blocks: [{ type: 'heading', level: 1, text: 'Welcome' }, { type: 'text', text: 'Hello' }] }],
    },
    { locale: 'ar', title: 'عيادة تجريبية', pages: [{ path: '/', title: 'الرئيسية', blocks: [{ type: 'heading', level: 1, text: 'مرحبا' }] }] },
  ],
  ...over,
});

export function makeWorld(cfg: Partial<PublisherConfig> = {}) {
  const clock = new ManualClock(START);
  const source = new MemorySource();
  const consent = new MemoryConsent();
  const hosts = new MemoryHostDirectory();
  const probe = new MemoryProbe();
  const writer = new MemorySnapshotWriter();
  const revocations = new MemoryRevocations(() => clock.now());
  const purger = new MemoryPurger();
  const previews = new MemoryPreviewStore(() => clock.now());
  const store = new MemoryPublishStore();
  const audit = new MemoryAuditLog(clock);
  const metrics = new MemoryMetrics();
  const events = new MemoryEventSink();
  let seed = 7;
  const rng = (): number => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const deps: PublisherDeps = { source, consent, hosts, probe, writer, revocations, purger, previews, store, audit, metrics, events, clock, rng, config: { ...DEFAULT_CONFIG, ...cfg } };
  source.sites.set(SITE, content());
  hosts.hosts.set(SITE, { host: HOST, bindingEpoch: 1 });
  probe.caps = FULL_CAPS;
  return {
    clock, source, consent, hosts, probe, writer, revocations, purger, previews, store, audit, metrics, events, deps,
    service: new PublisherService(deps),
    worker: (id = 'w1') => new PublishWorker(deps, id),
    reconciler: new Reconciler(deps),
  };
}
export type World = ReturnType<typeof makeWorld>;

/** Submit and run to completion on one worker (no failures expected). */
export async function publishNow(w: World, rev = 'r1'): Promise<void> {
  await w.service.submit({ siteRef: SITE, sourceRevision: rev, requestedBy: 'tenant:t1', correlationId: `c-${rev}` });
  await w.worker().drain();
}
