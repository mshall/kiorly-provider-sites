import { SKEW_BUDGET_MS } from '../../packages/revocation/contract/revocation-doc.v1.js';
import type { Commit, World } from './world.js';
import type { EventClass, Resp, ServingNode } from './types.js';

/**
 * Observer of design 4.1: probes every node on every path, records `{t, status, stale}` and derives per node
 * propagation = first clean answer after the last stale answer minus `t0`. A node counts as converged only after `convergeN` consecutive clean answers.
 * A leak is any stale answer later than `t0 + target`.
 */
export interface EventSpec {
  id: string;
  cls: EventClass;
  commit: Commit;
  targetMs: number;
  /** Deadline the contract assigns to the matching event type, when there is one. Reported next to the design target. */
  contractMs: number | null;
  paths: string[];
  intervalMs: number;
  convergeN: number;
  isStale: (r: Resp, path: string) => boolean;
  /** Grant events (an entitlement restore): the pre-event answer is a denial, so `isStale` is also evaluated for non-200 answers. */
  invert?: boolean;
}

export interface Sample { t: number; status: number; stale: boolean; reason: string; tenantTag?: string }
export interface NodeResult {
  node: string; nodeKind: ServingNode['kind']; path: string; samples: Sample[];
  lastStaleT: number | null; propagationMs: number; converged: boolean; leakCount: number; maxExposureMs: number;
}
export interface EventResult { spec: EventSpec; nodes: NodeResult[]; heartbeatViolations: number }

/** Size of one synthetic body, used to turn leak counts into `leak_bytes`. */
export const BODY_BYTES = 256;

export function watch(world: World, spec: EventSpec, onDone: (r: EventResult) => void): void {
  const { clock } = world;
  const t0 = spec.commit.t0;
  const horizonEnd = t0 + spec.targetMs + spec.convergeN * spec.intervalMs + spec.intervalMs;
  const acc = new Map<string, { node: ServingNode; path: string; samples: Sample[] }>();
  let violations = 0;
  let open = 0;
  for (const node of world.nodes) {
    for (const path of spec.paths) {
      const rec = { node, path, samples: [] as Sample[] };
      acc.set(`${node.id}|${path}`, rec);
      open += 1;
      const loop = clock.every(spec.intervalMs, () => {
        if (clock.now() > horizonEnd) { loop.cancel(); if (--open === 0) onDone(finish(spec, [...acc.values()], violations)); return; }
        const sentAt = clock.now();
        node.handle({ host: spec.commit.host, path }, (r) => {
          const t = clock.now();
          const stale = (r.status === 200 || spec.invert === true) && spec.isStale(r, path);
          rec.samples.push({ t: sentAt, status: r.status, stale, reason: r.meta.reason, ...(r.body ? { tenantTag: r.body.tenantTag } : {}) });
          // Heartbeat dead-man bound (A3, T5): a renderer must never answer 200 later than validUntil + skew of the newest doc it accepted.
          if (node.kind === 'renderer' && r.status === 200 && r.meta.authUntilMs !== undefined && t > r.meta.authUntilMs + SKEW_BUDGET_MS) violations += 1;
        });
      }, spec.intervalMs / 2 + (world.prng.next() * spec.intervalMs) / 2);
    }
  }
}

function finish(spec: EventSpec, recs: { node: ServingNode; path: string; samples: Sample[] }[], heartbeatViolations: number): EventResult {
  const t0 = spec.commit.t0;
  const nodes: NodeResult[] = recs.map(({ node, path, samples }) => {
    const sorted = [...samples].sort((a, b) => a.t - b.t);
    let lastStaleIdx = -1;
    sorted.forEach((s, i) => { if (s.stale) lastStaleIdx = i; });
    const lastStaleT = lastStaleIdx >= 0 ? (sorted[lastStaleIdx] as Sample).t : null;
    const after = sorted.slice(lastStaleIdx + 1);
    const converged = after.length >= spec.convergeN;
    const first = after[0];
    const propagationMs = first ? first.t - t0 : Number.POSITIVE_INFINITY;
    const leaks = sorted.filter((s) => s.stale && s.t > t0 + spec.targetMs);
    return {
      node: node.id, nodeKind: node.kind, path, samples: sorted, lastStaleT, propagationMs, converged,
      leakCount: leaks.length, maxExposureMs: lastStaleT === null ? 0 : Math.max(0, lastStaleT - t0),
    };
  });
  return { spec, nodes, heartbeatViolations };
}
