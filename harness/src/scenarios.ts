import { NORMAL_PROPAGATION_MS, REVOCATION_PROPAGATION_MS, propagationDeadlineMs } from '@kiorly/provider-sites-revocation';
import type { CdnMode } from './edge.js';
import { BODY_BYTES, watch, type EventResult, type EventSpec } from './observer.js';
import { maxOf, percentile } from './metrics.js';
import { MIN_SAMPLES_PER_CELL, isoNoMs, withHash, type Evidence } from './evidence.js';
import { World, type Commit, type Site, type WorldOptions } from './world.js';
import type { EventClass, EventKind, Resp } from './types.js';

export const CLASS_TARGET_MS: Record<EventClass, number> = { SEC: REVOCATION_PROPAGATION_MS, ENT: NORMAL_PROPAGATION_MS, CONTENT: NORMAL_PROPAGATION_MS };
/**
 * Class of each event (finding H2, decided): suspension, takedown, consent withdrawal, reassignment, entitlement LAPSE and UNPUBLISH are
 * SECURITY-class (10 s). ENT is the grant direction (entitlement restored, 60 s) and CONTENT is an ordinary edit (60 s).
 */
export const KINDS_BY_CLASS: Record<EventClass, EventKind[]> = {
  SEC: ['suspend', 'takedown', 'consent', 'reassign', 'lapse', 'unpublish'], ENT: ['restore'], CONTENT: ['edit'],
};

export interface ScenarioConfig {
  name: string;
  cls: EventClass;
  /** Design 4.2 condition: N normal, O outage, D delayed events, P network failure, X negative control. */
  condition: 'N' | 'O' | 'D' | 'P' | 'X';
  events: number;
  /** Restrict the event kinds (default: every kind of the class, round robin). */
  kinds?: EventKind[];
  world?: WorldOptions;
  /** Spacing between events (each event gets its own synthetic site). */
  staggerMs?: number;
  /** Injects faults. `t` is the time of the first measured event. */
  faults?: (w: World, t: { firstEventMs: number; sites: Site[] }) => void;
  /** Override of the design target (for example 10 s for unpublish when the contract reading is measured). */
  targetMs?: number;
}

export interface ScenarioResult {
  config: ScenarioConfig;
  events: EventResult[];
  /** Probes of a site that is never revoked: any non-200 is a false deny (design A13). */
  control: { probes: number; falseDenies: number };
  heartbeatViolations: number;
  /** Pre-event requests: every node must have been able to serve the site before the event, or the run proves nothing. */
  primed: { total: number; ok: number; stale: number };
  evidence: Evidence;
}

const isStaleFor = (kind: EventKind, c: Commit): ((r: Resp, path: string) => boolean) => {
  switch (kind) {
    case 'consent': return (r, path) => path !== '/' || (r.body?.media.includes(c.mediaRef) ?? false);
    case 'reassign': return (r) => r.body?.tenantTag === c.tenantTag;
    case 'edit': return (r) => (r.body?.version ?? 0) < (c.newVersion ?? 0);
    case 'restore': return (r) => r.status !== 200; // before the grant lands every answer is a denial
    default: return () => true; // any 200 after a suspend, takedown, lapse or unpublish is stale
  }
};

export function specFor(id: string, cls: EventClass, c: Commit, targetOverride?: number): EventSpec {
  const content = cls === 'CONTENT';
  return {
    id, cls, commit: c, targetMs: targetOverride ?? CLASS_TARGET_MS[cls], contractMs: c.event ? propagationDeadlineMs(c.event) : null,
    paths: c.kind === 'consent' ? ['/', `/media/${c.mediaRef}`] : ['/'],
    intervalMs: content ? 5_000 : 500, convergeN: content ? 5 : 20, isStale: isStaleFor(c.kind, c), ...(c.kind === 'restore' ? { invert: true } : {}),
  };
}

function act(w: World, kind: EventKind, site: Site, other: Site | null): Commit {
  switch (kind) {
    case 'suspend': return w.suspend(site);
    case 'takedown': return w.takedown(site);
    case 'consent': return w.withdrawConsent(site);
    case 'lapse': return w.lapse(site);
    case 'unpublish': return w.unpublish(site);
    case 'edit': return w.edit(site);
    case 'restore': return w.restore(site);
    case 'reassign': return w.reassign(site, other ? other.siteId : null);
  }
}

/** Requests every node and path once so every cache holds the object the event will have to revoke. */
export function prime(w: World, site: Site, onResp: (r: Resp) => void = () => undefined, paths: string[] = ['/', `/media/${site.mediaRef}`]): void {
  for (const n of w.nodes) for (const path of paths) n.handle({ host: site.host, path }, onResp);
}

export function runScenario(cfg: ScenarioConfig): ScenarioResult {
  const w = new World(cfg.world ?? {});
  w.warmup();
  const stagger = cfg.staggerMs ?? 500;
  const kinds = cfg.kinds ?? KINDS_BY_CLASS[cfg.cls];
  const startMs = w.clock.now();
  const control = w.addSite();
  const sites: { site: Site; other: Site | null; kind: EventKind }[] = [];
  for (let i = 0; i < cfg.events; i++) {
    const kind = kinds[i % kinds.length] as EventKind;
    const site = w.addSite();
    if (kind === 'restore') w.lapse(site); // the grant is measured against a site that is already lapsed everywhere
    sites.push({ site, other: kind === 'reassign' ? w.addSite() : null, kind });
  }
  w.warmup(2_000);
  const firstEventMs = w.clock.now() + 4_000;
  cfg.faults?.(w, { firstEventMs, sites: sites.map((x) => x.site) });
  const primed = { total: 0, ok: 0, stale: 0 };

  const ctl = { probes: 0, falseDenies: 0 };
  const stopControl = w.clock.every(500, () => {
    for (const n of w.nodes) n.handle({ host: control.host, path: '/' }, (r) => { ctl.probes += 1; if (r.status !== 200) ctl.falseDenies += 1; });
  }, 250);

  const results: EventResult[] = [];
  let lastEventT = firstEventMs;
  sites.forEach(({ site, other, kind }, i) => {
    const at = firstEventMs + i * stagger;
    lastEventT = at;
    w.clock.after(at - w.clock.now() - 1_500, () => prime(w, site, (r) => { primed.total += 1; if ((r.status === 200) !== (kind === 'restore')) primed.ok += 1; if (r.meta.stale) primed.stale += 1; }));
    w.clock.after(at - w.clock.now(), () => {
      const c = act(w, kind, site, other);
      watch(w, specFor(`${cfg.name}#${i}`, cfg.cls, c, cfg.targetMs), (r) => results.push(r));
    });
  });
  const tail = cfg.cls === 'CONTENT' ? 100_000 : 80_000;
  w.clock.runUntil(lastEventT + tail + (cfg.targetMs ?? 0));
  stopControl.cancel();
  const endMs = w.clock.now();
  return buildResult(cfg, results, ctl, startMs, endMs, w.opts.cdnMode ?? 'REVALIDATE_ALWAYS', primed);
}

export function buildResult(cfg: ScenarioConfig, events: EventResult[], control: { probes: number; falseDenies: number }, startMs: number, endMs: number, cdnMode: CdnMode | string, primed = { total: 0, ok: 0, stale: 0 }): ScenarioResult {
  const targetMs = cfg.targetMs ?? CLASS_TARGET_MS[cfg.cls];
  const props: number[] = [];
  const failures: Evidence['failures'] = [];
  let leakCount = 0, nonConverged = 0, maxExposure = 0, hb = 0;
  for (const e of events) {
    hb += e.heartbeatViolations;
    for (const n of e.nodes) {
      if (Number.isFinite(n.propagationMs)) props.push(n.propagationMs);
      leakCount += n.leakCount;
      maxExposure = Math.max(maxExposure, n.maxExposureMs);
      if (!n.converged) { nonConverged += 1; failures.push({ node: n.node, eventRef: e.spec.id, reason: 'did not converge' }); }
      if (n.leakCount > 0) failures.push({ node: n.node, eventRef: e.spec.id, reason: `leak: stale answers after ${targetMs} ms (max exposure ${n.maxExposureMs} ms)` });
    }
  }
  const max = maxOf(props);
  /** Evidence numbers are integers: a run with no clean answer at all (nothing converged) has no percentile; it is recorded as -1 (NO_DATA) and the verdict is FAIL. */
  const num = (n: number): number => (Number.isFinite(n) ? n : -1);
  const base = {
    schema: 'kiorly.revocation-evidence.v1' as const, runId: `sim-${cfg.name}`, commit: 'LOCAL', environment: 'SIMULATION' as const, labelCeiling: 'FIXTURE_TESTED' as const,
    cloud: 'NONE' as const, cdnMode, class: cfg.cls, condition: cfg.condition, scenario: cfg.name, samples: events.length,
    window: { start: isoNoMs(startMs), end: isoNoMs(endMs) }, clock: { source: 'FAKE_CLOCK' as const, maxOffsetMs: 0 as const, discarded: 0 as const },
    metrics: {
      p50: num(percentile(props, 50)), p95: num(percentile(props, 95)), p99: num(percentile(props, 99)), max: num(max), leakCount, leakBytes: leakCount * BODY_BYTES, maxExposureMs: maxExposure,
      failClosedRatio: null, falseDenyCount: control.falseDenies, heartbeatViolations: hb, nonConverged,
    },
    targetMs, failures: failures.slice(0, 20), artifacts: [] as string[], signature: null,
  };
  let verdict: Evidence['verdict'];
  if (events.length < MIN_SAMPLES_PER_CELL) verdict = 'INSUFFICIENT';
  else if (leakCount > 0 || nonConverged > 0 || !(max <= targetMs) || hb > 0) verdict = 'FAIL';
  else verdict = 'PASS';
  const evidence = withHash({ ...base, verdict });
  return { config: cfg, events, control, heartbeatViolations: hb, primed, evidence };
}

