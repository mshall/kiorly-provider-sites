import { Faults } from './faults.js';

export type DnsType = 'A' | 'AAAA' | 'CNAME' | 'TXT';
export interface DnsRecord {
  /** Fully qualified, lower case, no trailing dot. */
  name: string;
  type: DnsType;
  value: string;
  ttl: number;
}

/**
 * Writes to a zone KIORLY operates (included subdomains, the challenge zone). Never used to write a provider's own zone.
 * AWS: Route 53 (ChangeResourceRecordSets, UPSERT/DELETE). Huawei Cloud: DNS (Record Set API). Records are created with an ownership tag
 * where the cloud supports it, so a dangling scan can tell managed records from foreign ones.
 */
export interface ManagedDnsAdapter {
  /** Idempotent: same name+type+value is a no-op. */
  upsert(record: DnsRecord): Promise<void>;
  /** Idempotent: an absent record returns `ABSENT`. */
  remove(name: string, type: DnsType): Promise<'REMOVED' | 'ABSENT'>;
  list(zone: string): Promise<DnsRecord[]>;
}

/**
 * Reads PUBLIC DNS, the way a visitor or the edge would see it (ownership proof, routing check, drift check). Read only.
 * A resolver failure (SERVFAIL, timeout) throws a TRANSIENT AdapterError: callers must not treat it as "record absent".
 * AWS and Huawei: a recursive resolver reachable from the control plane; the adapter must NOT be a provider-managed zone API.
 */
export interface DnsResolverPort {
  txt(name: string): Promise<string[] | 'NXDOMAIN'>;
  cname(name: string): Promise<string[] | 'NXDOMAIN'>;
  address(name: string): Promise<string[] | 'NXDOMAIN'>;
}

const norm = (n: string): string => n.toLowerCase().replace(/\.$/, '');
const recKey = (n: string, t: DnsType): string => `${norm(n)}|${t}`;

/** In-memory double for both ports. `external` simulates a provider's own zone (not writable through the managed port). */
export class MemoryDns implements ManagedDnsAdapter, DnsResolverPort {
  readonly faults = new Faults();
  private readonly managed = new Map<string, DnsRecord>();
  private readonly external = new Map<string, DnsRecord[]>();

  async upsert(record: DnsRecord): Promise<void> {
    await this.faults.check('dns.upsert');
    this.managed.set(recKey(record.name, record.type), { ...record, name: norm(record.name) });
  }
  async remove(name: string, type: DnsType): Promise<'REMOVED' | 'ABSENT'> {
    await this.faults.check('dns.remove');
    return this.managed.delete(recKey(name, type)) ? 'REMOVED' : 'ABSENT';
  }
  async list(zone: string): Promise<DnsRecord[]> {
    await this.faults.check('dns.list');
    const z = norm(zone);
    return [...this.managed.values()].filter((r) => r.name === z || r.name.endsWith(`.${z}`)).map((r) => ({ ...r }));
  }

  /** Test control: set the provider-side zone content for a name (replaces records of that name and type). */
  setExternal(name: string, type: DnsType, values: string[]): void {
    const k = recKey(name, type);
    const rest = (this.external.get(norm(name)) ?? []).filter((r) => recKey(r.name, r.type) !== k);
    this.external.set(norm(name), [...rest, ...values.map((value) => ({ name: norm(name), type, value, ttl: 300 }))]);
  }
  clearExternal(name: string): void { this.external.delete(norm(name)); }

  private answers(name: string, type: DnsType): string[] | 'NXDOMAIN' {
    const n = norm(name);
    const all = [...(this.external.get(n) ?? []), ...[...this.managed.values()].filter((r) => r.name === n)];
    if (all.length === 0) return 'NXDOMAIN';
    return all.filter((r) => r.type === type).map((r) => r.value);
  }
  async txt(name: string): Promise<string[] | 'NXDOMAIN'> { await this.faults.check('dns.txt'); return this.answers(name, 'TXT'); }
  async cname(name: string): Promise<string[] | 'NXDOMAIN'> { await this.faults.check('dns.cname'); return this.answers(name, 'CNAME'); }
  async address(name: string): Promise<string[] | 'NXDOMAIN'> {
    await this.faults.check('dns.address');
    const a = this.answers(name, 'A');
    const aaaa = this.answers(name, 'AAAA');
    return a === 'NXDOMAIN' && aaaa === 'NXDOMAIN' ? 'NXDOMAIN' : [...(a === 'NXDOMAIN' ? [] : a), ...(aaaa === 'NXDOMAIN' ? [] : aaaa)];
  }
  managedRecords(): DnsRecord[] { return [...this.managed.values()].map((r) => ({ ...r })); }
}

