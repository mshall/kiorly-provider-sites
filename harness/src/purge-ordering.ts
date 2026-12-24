import { DEFAULT_PURGE_ORDER, runOrderedPurge, type PurgeJobInput, type PurgeOrderConfig, type PurgePorts } from '@kiorly/provider-sites-purge-order';
import { isStaleFor, pathsFor } from './stale.js';
import type { Commit, World } from './world.js';

export interface OrderedPurgeOptions {
  config?: Partial<PurgeOrderConfig>;
  /**
   * MUTATION (negative test only): remove the ordering. The gate reports success immediately, so the purge is issued at commit time,
   * exactly like the legacy blind purger. A test that stays green under this mutation proves nothing about ordering.
   */
  mutation?: 'NONE' | 'NO_GATE';
  /** Fraction (0..1) of vendor purge calls that are acknowledged but do nothing (lost purge). */
  lostPurgeRate?: number;
  /** Probability that a vendor purge call fails (error) while the API is otherwise up. */
  failPurgeRate?: number;
}

let jobSeq = 0;

/** Adapter from the in-memory world to the purger ports. Everything runs on the fake clock; nothing touches a network. */
export function orderedPorts(w: World, c: Commit, o: OrderedPurgeOptions): PurgePorts {
  const stale = isStaleFor(c.kind, c);
  const paths = pathsFor(c);
  const askAll = (nodes: readonly { handle: (req: { host: string; path: string }, cb: (r: import('./types.js').Resp) => void) => void }[], cb: (x: { probed: number; stale: number }) => void): void => {
    const total = nodes.length * paths.length;
    let seen = 0, st = 0;
    for (const n of nodes) for (const path of paths) n.handle({ host: c.host, path }, (r) => { seen++; if (r.status === 200 && stale(r, path)) st++; /* only a served page can be stale; 404 and 503 fail closed */ if (seen === total) cb({ probed: total, stale: st }); });
  };
  return {
    now: () => w.clock.now(),
    after: (ms, fn) => { w.clock.after(ms, fn); },
    evictRendererCaches: () => { for (const r of w.renderers) r.evictSite(c.siteId); },
    renderersShowCommit: (_job, cb) => {
      if (o.mutation === 'NO_GATE') return cb({ ok: true });
      askAll(w.renderers, (x) => cb({ ok: x.stale === 0 }));
    },
    purgeCdn: (_job, cb) => {
      if (!w.purgeLatencyMs) { w.clock.after(1_000, () => cb({ ok: false, error: 'cdn api unreachable' })); return; }
      const failed = (o.failPurgeRate ?? 0) > 0 && w.prng.next() < (o.failPurgeRate ?? 0);
      const lost = (o.lostPurgeRate ?? 0) > 0 && w.prng.next() < (o.lostPurgeRate ?? 0);
      const latency = w.prng.range(...w.purgeLatencyMs);
      w.clock.after(latency, () => {
        if (failed) return cb({ ok: false, error: 'cdn 503' });
        if (!lost) for (const e of w.edges) e.evictSite(c.siteId);
        cb({ ok: true });
      });
    },
    probeEdges: (_job, cb) => askAll(w.edges, cb),
  };
}

export function startOrderedPurge(w: World, c: Commit): void {
  const o = w.opts.ordered ?? {};
  const job: PurgeJobInput = { jobRef: `prg_${(++jobSeq).toString().padStart(6, '0')}`, siteRef: c.siteId, commit: { committedAtMs: c.t0 }, targets: pathsFor(c) };
  runOrderedPurge(job, orderedPorts(w, c, o), (out) => { w.purgeOutcomes.push(out); }, { ...DEFAULT_PURGE_ORDER, ...o.config });
}
