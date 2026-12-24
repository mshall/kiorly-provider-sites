import { ManualClock, MemoryAuditLog, MemoryCdn, MemoryCertificates, MemoryDns, MemoryEventSink, MemoryMetrics, MemorySecrets, type RegionConfig } from '@kiorly/provider-sites-cloud-adapters';
import { MemoryHostRepository } from './memory-repo.js';
import { defaultNamePolicy } from './names.js';
import { DEFAULT_REGISTRY_CONFIG, HostRegistry, type HostEntryWriter, type HostRegistryConfig, type HostRegistryDeps } from './registry.js';
import { RegistrySweeper } from './sweeps.js';

/** Synthetic world for tests: reserved example zones only, in-memory adapters, no real DNS or certificates. */
export const REGION: RegionConfig = {
  region: 'test-region-a', cloud: 'memory', markets: ['EG'], includedZone: 'sites.example.com', challengeZone: 'verify.example.com', dnsTarget: 'edge.sites.example.com', originRef: 'origin-a',
};
export const SECRET = 'challenge-hmac';

export function makeRegistryWorld(over: Partial<HostRegistryConfig> = {}, hostEntries?: HostEntryWriter) {
  const clock = new ManualClock(Date.parse('2026-12-26T09:00:00Z'));
  const repo = new MemoryHostRepository();
  const dns = new MemoryDns();
  const cdn = new MemoryCdn();
  const certs = new MemoryCertificates();
  const secrets = new MemorySecrets(); secrets.set(SECRET, 'synthetic-secret-current');
  const audit = new MemoryAuditLog(clock);
  const metrics = new MemoryMetrics();
  const events = new MemoryEventSink();
  const tombstones: { hosts: readonly string[]; state: string }[] = []; const deleted: string[] = [];
  const entries: HostEntryWriter = hostEntries ?? {
    tombstone: async (_s, hosts, state) => { tombstones.push({ hosts, state }); },
    deleteHostEntry: async (h) => { deleted.push(h); },
  };
  const ent = { allowed: true, maxCustomHosts: 2 };
  const deps: HostRegistryDeps = {
    repo, dns, resolver: dns, cdn, certs, secrets, hostEntries: entries, entitlements: { check: async () => ent },
    namePolicy: defaultNamePolicy({ reserved: ['admin', 'www', 'api', 'support', 'login'], forbiddenSubstrings: ['kiorly'], protectedNames: ['kiorly-health'] }),
    audit, metrics, events, clock,
    config: { env: 'test', region: REGION, platformZones: ['sites.example.com', 'kiorly.test'], challengeSecretName: SECRET, ...DEFAULT_REGISTRY_CONFIG, ...over },
  };
  const registry = new HostRegistry(deps);
  return { clock, repo, dns, cdn, certs, secrets, audit, metrics, events, deps, registry, sweeper: new RegistrySweeper(registry, deps), tombstones, deleted, ent };
}
export type RegistryWorld = ReturnType<typeof makeRegistryWorld>;
