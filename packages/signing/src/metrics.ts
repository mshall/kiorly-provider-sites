/**
 * Minimal metrics registry with Prometheus text output. No labels carry hosts, site refs or any tenant data: only closed vocabularies
 * (reason codes, event classes), so a scrape can never leak a tenant. Dependency-free on purpose (the serving image holds no third-party code).
 */
export interface MetricsSink {
  inc(name: string, labels?: Readonly<Record<string, string>>, by?: number): void;
  set(name: string, value: number, labels?: Readonly<Record<string, string>>): void;
  /** Histogram observation (milliseconds). */
  observe(name: string, valueMs: number): void;
}

export const NOOP_METRICS: MetricsSink = { inc: () => undefined, set: () => undefined, observe: () => undefined };
const BUCKETS_MS = [100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000];
const NAME = /^[a-z][a-z0-9_]{0,80}$/;
const LABEL = /^[a-z][a-z0-9_]{0,30}$/;

interface Hist { buckets: number[]; sum: number; count: number; max: number }
const key = (name: string, labels: Readonly<Record<string, string>> | undefined): string =>
  name + (labels && Object.keys(labels).length ? `{${Object.keys(labels).sort().map((k) => `${k}="${String(labels[k]).replace(/[\\"\n]/g, '_')}"`).join(',')}}` : '');

export class MetricsRegistry implements MetricsSink {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly hists = new Map<string, Hist>();
  private check(name: string, labels?: Readonly<Record<string, string>>): void {
    if (!NAME.test(name)) throw new Error(`metrics: bad name ${name}`);
    for (const l of Object.keys(labels ?? {})) if (!LABEL.test(l)) throw new Error(`metrics: bad label ${l}`);
  }
  inc(name: string, labels?: Readonly<Record<string, string>>, by = 1): void {
    this.check(name, labels); const k = key(name, labels); this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }
  set(name: string, value: number, labels?: Readonly<Record<string, string>>): void {
    this.check(name, labels); this.gauges.set(key(name, labels), value);
  }
  observe(name: string, valueMs: number): void {
    this.check(name);
    const h = this.hists.get(name) ?? { buckets: BUCKETS_MS.map(() => 0), sum: 0, count: 0, max: 0 };
    BUCKETS_MS.forEach((b, i) => { if (valueMs <= b) h.buckets[i] = (h.buckets[i] ?? 0) + 1; });
    h.sum += valueMs; h.count += 1; h.max = Math.max(h.max, valueMs);
    this.hists.set(name, h);
  }
  /** Current value of a counter or gauge (tests and readiness checks). */
  value(name: string, labels?: Readonly<Record<string, string>>): number { const k = key(name, labels); return this.counters.get(k) ?? this.gauges.get(k) ?? 0; }
  max(name: string): number { return this.hists.get(name)?.max ?? 0; }
  count(name: string): number { return this.hists.get(name)?.count ?? 0; }
  render(): string {
    const out: string[] = [];
    for (const [k, v] of [...this.counters].sort()) out.push(`${k} ${v}`);
    for (const [k, v] of [...this.gauges].sort()) out.push(`${k} ${v}`);
    for (const [n, h] of [...this.hists].sort()) {
      BUCKETS_MS.forEach((b, i) => out.push(`${n}_bucket{le="${b}"} ${h.buckets[i] ?? 0}`));
      out.push(`${n}_bucket{le="+Inf"} ${h.count}`, `${n}_sum ${h.sum}`, `${n}_count ${h.count}`, `${n}_max ${h.max}`);
    }
    return `${out.join('\n')}\n`;
  }
}
