import { REVOCATION_PROPAGATION_MS } from '@kiorly/provider-sites-revocation';
import { SKEW_BUDGET_MS } from '../../packages/revocation/contract/revocation-doc.v1.js';
import { World, type WorldOptions } from './world.js';

export interface ReassignDrillResult {
  alternations: number;
  probes: number;
  /** 200 answers carrying the previous tenant's tag after the SEC budget, or any tenant tag other than the current owner after the new binding. Must be 0 (A6). */
  crossTenantBytes: number;
  /** 200 answers with the previous tenant's tag inside the budget window. Allowed by the design, reported for transparency. */
  previousTenantWithinBudget: number;
  /** 200 answers while the host was between bindings and past the budget (the host must be NOT_SERVED). */
  servedWhileUnbound: number;
  /** Alternations after which the new tenant was served by every node (availability sanity check). */
  newTenantServedEverywhere: number;
}

/**
 * D-REASSIGN (design 4.4): one host alternates between two synthetic tenants `alternations` times while every node is probed.
 * Binding of the next tenant waits for the SEC budget plus the skew budget, so a node can never still hold the previous object.
 */
export function runReassignDrill(alternations: number, opts: WorldOptions = {}, probeEveryMs = 1_000): ReassignDrillResult {
  const w = new World(opts);
  w.warmup();
  const a = w.addSite();
  const b = w.addSite();
  const host = a.host;
  const owner = [{ ...a, host }, { ...b, host }];
  const attachDelay = REVOCATION_PROPAGATION_MS + SKEW_BUDGET_MS;
  const cycle = attachDelay + 2_000;
  w.warmup(2_000);
  const res: ReassignDrillResult = { alternations, probes: 0, crossTenantBytes: 0, previousTenantWithinBudget: 0, servedWhileUnbound: 0, newTenantServedEverywhere: 0 };

  let cur = 0; // index of the current owner
  const windows: { t0: number; attachAt: number; prev: string; next: string; seenNext: Set<string> }[] = [];
  w.clock.every(probeEveryMs, () => {
    for (const n of w.nodes) {
      n.handle({ host, path: '/' }, (r) => {
        res.probes += 1;
        if (r.status !== 200 || !r.body) return;
        const t = w.clock.now();
        const win = [...windows].reverse().find((x) => x.t0 <= t);
        if (!win) return;
        const tag = r.body.tenantTag;
        if (t >= win.attachAt) {
          if (tag !== win.next) res.crossTenantBytes += 1; else win.seenNext.add(n.id);
        } else if (t > win.t0 + REVOCATION_PROPAGATION_MS) {
          res.servedWhileUnbound += 1;
          if (tag === win.prev) res.crossTenantBytes += 1;
        } else if (tag === win.prev) res.previousTenantWithinBudget += 1;
        else res.crossTenantBytes += 1; // a tenant that is not bound yet must never be served
      });
    }
  }, 250);

  const prevTag = (i: number): string => (owner[i] as typeof owner[number]).tenantTag;
  for (let i = 0; i < alternations; i++) {
    w.clock.after(i * cycle, () => {
      const from = owner[cur] as typeof owner[number];
      const next = 1 - cur;
      const c = w.reassign(from, (owner[next] as typeof owner[number]).siteId, attachDelay);
      windows.push({ t0: c.t0, attachAt: c.attachAtMs as number, prev: prevTag(cur), next: prevTag(next), seenNext: new Set() });
      cur = next;
    });
  }
  w.clock.runFor(alternations * cycle + 1_000);
  res.newTenantServedEverywhere = windows.filter((x) => x.seenNext.size === w.nodes.length).length;
  return res;
}
