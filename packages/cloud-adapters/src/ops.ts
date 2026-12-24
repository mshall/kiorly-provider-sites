import { createHash } from 'node:crypto';

/** Cross-cutting ports used by the publisher and the host registry: clock, audit log, metrics, events. Written once here (shared-components rule). */
export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };

/** A clock a test advances by hand. */
export class ManualClock implements Clock {
  constructor(private t: number) {}
  now(): number { return this.t; }
  advance(ms: number): void { this.t += ms; }
  set(t: number): void { this.t = t; }
}

export interface AuditEntry {
  /** Who acted: `system:<component>`, `tenant:<opaque ref>` or `ops:<opaque ref>`. Never a name, email or patient identifier. */
  actor: string;
  /** Closed vocabulary per component, upper snake case. */
  action: string;
  siteRef?: string | undefined;
  host?: string | undefined;
  jobId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  version?: number | undefined;
  contentHash?: string | undefined;
  /** Short machine codes only (no free text, no tenant content). */
  detail?: Readonly<Record<string, string | number | boolean>> | undefined;
}
export interface AuditRecord extends AuditEntry { seq: number; at: string; prevHash: string; hash: string }

/** Append-only. Implementations must never update or delete a record. */
export interface AuditLog {
  append(entry: AuditEntry): Promise<AuditRecord>;
}

const GENESIS = 'sha256:genesis';
const stable = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** Hash-chained in-memory log: tampering with or dropping any record breaks `verifyChain`. */
export class MemoryAuditLog implements AuditLog {
  readonly records: AuditRecord[] = [];
  constructor(private readonly clock: Clock) {}
  async append(entry: AuditEntry): Promise<AuditRecord> {
    const prevHash = this.records.at(-1)?.hash ?? GENESIS;
    const base = { ...entry, seq: this.records.length + 1, at: new Date(this.clock.now()).toISOString(), prevHash };
    const hash = `sha256:${createHash('sha256').update(stable(base)).digest('hex')}`;
    const rec: AuditRecord = { ...base, hash };
    this.records.push(Object.freeze(rec));
    return rec;
  }
  verifyChain(): boolean {
    let prev = GENESIS;
    return this.records.every((r, i) => {
      const { hash, ...base } = r;
      const ok = r.seq === i + 1 && r.prevHash === prev && `sha256:${createHash('sha256').update(stable(base)).digest('hex')}` === hash;
      prev = hash;
      return ok;
    });
  }
  actions(): string[] { return this.records.map((r) => r.action); }
}

export type Labels = Readonly<Record<string, string>>;
export interface Metrics {
  inc(name: string, labels?: Labels, by?: number): void;
  observe(name: string, value: number, labels?: Labels): void;
  gauge(name: string, value: number, labels?: Labels): void;
}
export const noopMetrics: Metrics = { inc() {}, observe() {}, gauge() {} };

const key = (name: string, labels?: Labels): string => `${name}${labels && Object.keys(labels).length ? `{${Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(',')}}` : ''}`;
export class MemoryMetrics implements Metrics {
  readonly counters = new Map<string, number>();
  readonly gauges = new Map<string, number>();
  readonly observations = new Map<string, number[]>();
  inc(name: string, labels?: Labels, by = 1): void { const k = key(name, labels); this.counters.set(k, (this.counters.get(k) ?? 0) + by); }
  observe(name: string, value: number, labels?: Labels): void { const k = key(name, labels); this.observations.set(k, [...(this.observations.get(k) ?? []), value]); }
  gauge(name: string, value: number, labels?: Labels): void { this.gauges.set(key(name, labels), value); }
  counter(name: string, labels?: Labels): number { return this.counters.get(key(name, labels)) ?? 0; }
  gaugeValue(name: string, labels?: Labels): number | undefined { return this.gauges.get(key(name, labels)); }
}

/** Outbound domain events (design 6: `site.published`, `host.registered`, ...). Async, at-least-once; consumers must be idempotent on `eventId`. */
export interface DomainEvent { eventId: string; type: string; siteRef: string; at: string; data?: Readonly<Record<string, string | number | boolean>> }
export interface EventSink { emit(e: DomainEvent): Promise<void> }
export class MemoryEventSink implements EventSink {
  readonly events: DomainEvent[] = [];
  async emit(e: DomainEvent): Promise<void> { this.events.push(e); }
  types(): string[] { return this.events.map((e) => e.type); }
}
