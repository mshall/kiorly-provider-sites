import type { CdnAdapter } from './cdn.js';
import type { CertificateAdapter } from './certs.js';
import type { DnsResolverPort, ManagedDnsAdapter } from './dns.js';
import type { SecretsAdapter } from './secrets.js';

export type CloudKind = 'aws' | 'huawei' | 'memory';

/** One region's deployment: independent, with its own zones, edge, adapters and data residency. Nothing here names a vendor service. */
export interface RegionConfig {
  region: string;
  cloud: CloudKind;
  /** Markets whose tenant data may live and be served in this region (data residency). A market belongs to exactly one region. */
  markets: readonly string[];
  /** Zone for included Kiorly subdomains, e.g. an environment's sites zone. */
  includedZone: string;
  /** Zone the control plane writes ownership challenges into; custom domains CNAME or TXT-delegate to it, never the reverse. */
  challengeZone: string;
  /** Stable routing target a custom domain points at (hostname). */
  dnsTarget: string;
  /** Opaque origin handle the edge attaches hosts to. */
  originRef: string;
}

export interface RegionAdapters {
  dns: ManagedDnsAdapter;
  resolver: DnsResolverPort;
  cdn: CdnAdapter;
  certificates: CertificateAdapter;
  secrets: SecretsAdapter;
}

export class RegionError extends Error {
  constructor(readonly code: 'UNKNOWN_MARKET' | 'UNKNOWN_REGION' | 'CROSS_REGION' | 'MARKET_CLAIMED_TWICE', message: string) { super(message); this.name = 'RegionError'; }
}

/**
 * Region-aware routing of a tenant to its region's adapters. A tenant's data is read and written only through its region's adapters
 * (`forMarket`); an operation that would mix regions is refused (`assertSameRegion`). Regions deploy independently: removing one never touches another.
 */
export class RegionRegistry {
  private readonly byRegion = new Map<string, { config: RegionConfig; adapters: RegionAdapters }>();
  private readonly marketRegion = new Map<string, string>();

  register(config: RegionConfig, adapters: RegionAdapters): this {
    for (const m of config.markets) {
      const other = this.marketRegion.get(m);
      if (other !== undefined && other !== config.region) throw new RegionError('MARKET_CLAIMED_TWICE', `market ${m} already belongs to region ${other}`);
    }
    this.byRegion.set(config.region, { config, adapters });
    for (const m of config.markets) this.marketRegion.set(m, config.region);
    return this;
  }
  regionOf(market: string): string {
    const r = this.marketRegion.get(market);
    if (!r) throw new RegionError('UNKNOWN_MARKET', `no region serves market ${market}`);
    return r;
  }
  forRegion(region: string): { config: RegionConfig; adapters: RegionAdapters } {
    const r = this.byRegion.get(region);
    if (!r) throw new RegionError('UNKNOWN_REGION', `unknown region ${region}`);
    return r;
  }
  forMarket(market: string): { config: RegionConfig; adapters: RegionAdapters } { return this.forRegion(this.regionOf(market)); }
  assertSameRegion(a: string, b: string): void {
    if (this.regionOf(a) !== this.regionOf(b)) throw new RegionError('CROSS_REGION', `markets ${a} and ${b} are in different regions`);
  }
  regions(): string[] { return [...this.byRegion.keys()].sort(); }
}
