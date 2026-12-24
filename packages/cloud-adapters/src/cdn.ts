import { Faults } from './faults.js';

export interface CdnProbe { status: number; cacheStatus: 'HIT' | 'MISS' | 'BYPASS'; }

/**
 * Edge distribution and cache control. Hosts are attached to the one edge service that fronts the renderer; purges are by TAG
 * (`site:<publicRef>`, `host:<host>`; registry contract section 5), never by URL list.
 * AWS: CloudFront (alias + SaaS/multi-tenant distribution, CreateInvalidation or cache-tag purge via a CloudFront Function/KeyValueStore tag map).
 * Huawei Cloud: CDN (domain management API, cache refresh by directory). Where a vendor has no tag purge, the adapter expands tags to directories itself.
 * Ordering of purge after revocation is NOT here: it is `packages/purge-order` (revocation first, purge after the renderers show the commit).
 */
export interface CdnAdapter {
  /** Idempotent. The host must be a verified, certificate-backed host (the caller checks), the adapter only wires it. */
  attachHost(host: string, originRef: string): Promise<void>;
  /** Idempotent: removes the host from the edge so it can no longer be served from any cache. */
  detachHost(host: string): Promise<'DETACHED' | 'ABSENT'>;
  attachedHosts(): Promise<string[]>;
  purge(tags: readonly string[]): Promise<{ requestRef: string }>;
  probe(host: string, path: string): Promise<CdnProbe>;
}

export class MemoryCdn implements CdnAdapter {
  readonly faults = new Faults();
  private readonly hosts = new Map<string, string>();
  readonly purges: { requestRef: string; tags: string[] }[] = [];
  /** Test control for `probe`. */
  probeAnswer: CdnProbe = { status: 404, cacheStatus: 'MISS' };

  async attachHost(host: string, originRef: string): Promise<void> { await this.faults.check('cdn.attachHost'); this.hosts.set(host, originRef); }
  async detachHost(host: string): Promise<'DETACHED' | 'ABSENT'> { await this.faults.check('cdn.detachHost'); return this.hosts.delete(host) ? 'DETACHED' : 'ABSENT'; }
  async attachedHosts(): Promise<string[]> { await this.faults.check('cdn.attachedHosts'); return [...this.hosts.keys()].sort(); }
  async purge(tags: readonly string[]): Promise<{ requestRef: string }> {
    await this.faults.check('cdn.purge');
    const requestRef = `purge-${this.purges.length + 1}`;
    this.purges.push({ requestRef, tags: [...tags] });
    return { requestRef };
  }
  async probe(host: string): Promise<CdnProbe> { await this.faults.check('cdn.probe'); return this.hosts.has(host) ? this.probeAnswer : { status: 404, cacheStatus: 'MISS' }; }
}
