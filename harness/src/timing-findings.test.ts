import { describe, expect, it } from 'vitest';
import { REVOCATION_PROPAGATION_MS, propagationDeadlineMs } from '@kiorly/provider-sites-revocation';
import { UNSYNC_GRACE_MS } from '../../packages/revocation/contract/revocation-doc.v1.js';
import type { RendererConfig } from './renderer.js';
import { runScenario } from './scenarios.js';
import { World } from './world.js';

const N = 200;

/** Fetches one path from one renderer after letting the world settle, and returns status and reason. */
const get = (w: World, host: string, idx = 0): { status: number; reason: string; version?: number } => {
  let out: { status: number; reason: string; version?: number } = { status: 0, reason: '' };
  w.renderers[idx]!.handle({ host, path: '/' }, (r) => { out = { status: r.status, reason: r.meta.reason, ...(r.body ? { version: r.body.version } : {}) }; });
  w.warmup(300);
  return out;
};
const world = (disable: RendererConfig['disable'] = []): World => {
  const w = new World({ seed: 3, purgeLatencyMs: null, renderer: { disable } });
  w.warmup();
  return w;
};

describe('H2: one binding reading of the budgets', () => {
  it('every event kind of the SEC class carries the 10 s contract deadline, restore (a grant) the 60 s one, an edit is not an event', () => {
    const w = world();
    const mk = (f: (w: World, s: ReturnType<World['addSite']>) => ReturnType<World['suspend']>) => f(w, w.addSite());
    const sec = [mk((x, s) => x.suspend(s)), mk((x, s) => x.takedown(s)), mk((x, s) => x.withdrawConsent(s)), mk((x, s) => x.lapse(s)), mk((x, s) => x.unpublish(s)), mk((x, s) => x.reassign(s, null))];
    for (const c of sec) expect(propagationDeadlineMs(c.event!), c.kind).toBe(REVOCATION_PROPAGATION_MS);
    const s2 = w.addSite();
    w.lapse(s2);
    expect(propagationDeadlineMs(w.restore(s2).event!)).toBe(60_000);
    expect(w.edit(w.addSite()).event).toBeNull();
  });
  it('unpublish bumps siteEpoch in the authoritative state (and the negative control leaves it alone)', () => {
    const a = world();
    const s = a.addSite();
    a.unpublish(s);
    expect(a.source.state.siteEpoch[s.siteId]).toBe(1);
    const b = new World({ unpublishBumpsEpoch: false });
    const t = b.addSite();
    b.unpublish(t);
    expect(b.source.state.siteEpoch[t.siteId] ?? 0).toBe(0);
  });
});

describe('H4: suspension, entitlement and siteEpoch are checked by the renderer on state, with purge down', () => {
  it('SUSPENSION: a suspended site is denied from state; NEGATIVE: with the check removed the origin still serves it (leak)', () => {
    const on = runScenario({ name: 'h4-susp', cls: 'SEC', condition: 'O', events: N, kinds: ['suspend'], world: { purgeLatencyMs: null } });
    expect(on.evidence.verdict).toBe('PASS');
    const off = runScenario({ name: 'h4-susp-off', cls: 'SEC', condition: 'X', events: N, kinds: ['suspend'], world: { purgeLatencyMs: null, renderer: { disable: ['SUSPENSION', 'SITE_EPOCH'] } } });
    expect(off.evidence.verdict).toBe('FAIL');
    expect(off.evidence.metrics.leakCount).toBeGreaterThan(0);
  });

  it('ENTITLEMENT: state LAPSED denies a cached object and survives an origin that still says entitled (replica lag); NEGATIVE: without the check it serves', () => {
    for (const [disable, expected] of [[[], 404], [['ENTITLEMENT'], 200]] as const) {
      const w = world(disable);
      const s = w.addSite();
      expect(get(w, s.host).status).toBe(200); // cached now
      w.source.commit((st) => { (st.entitlement ??= {})[s.siteId] = 'LAPSED'; }); // no epoch bump, origin untouched: only the state entitlement entry speaks
      w.warmup(4_000);
      const r = get(w, s.host);
      expect(r.status, JSON.stringify(disable)).toBe(expected);
      if (expected === 404) expect(r.reason).toBe('ENTITLEMENT_LAPSED');
    }
  });

  it('ENTITLEMENT restore: the site is served again only after the state says ACTIVE, even when the origin is entitled earlier (A5)', () => {
    const w = world();
    const s = w.addSite();
    w.lapse(s);
    w.warmup(4_000);
    expect(get(w, s.host).status).toBe(404);
    w.origin.sites.get(s.siteId)!.entitled = true; // origin ahead of the state
    expect(get(w, s.host)).toMatchObject({ status: 404, reason: 'ENTITLEMENT_LAPSED' });
    w.restore(s);
    w.warmup(4_000);
    expect(get(w, s.host).status).toBe(200);
  });

  it('SITE_EPOCH direction: a bump invalidates the older cached object and forces a re-render; NEGATIVE: without the check the old version is served until the TTL', () => {
    for (const [disable, expectedVersion] of [[[], 2], [['SITE_EPOCH'], 1]] as const) {
      const w = world(disable);
      const s = w.addSite();
      expect(get(w, s.host).version).toBe(1);
      w.origin.sites.get(s.siteId)!.version = 2; // content changed, no purge (purge is down)
      w.source.commit((st) => { st.siteEpoch[s.siteId] = (st.siteEpoch[s.siteId] ?? 0) + 1; });
      w.warmup(5_000);
      expect(get(w, s.host).version, JSON.stringify(disable)).toBe(expectedVersion);
    }
  });

  it('a v1.0 state (no suspension, no entitlement fields) is still served and still revocable: the change is additive', () => {
    const w = new World({ seed: 4, purgeLatencyMs: null });
    delete w.source.state.suspension;
    delete w.source.state.entitlement;
    w.warmup();
    const s = w.addSite();
    w.warmup(4_000);
    expect(get(w, s.host).status).toBe(200);
    w.takedown(s);
    w.warmup(5_000);
    expect(get(w, s.host).status).toBe(404);
  });
});

describe('H5: unsynced state is a 2 s grace, then deny', () => {
  const fetchDown = (disable: RendererConfig['disable'] = []) => runScenario({
    name: 'h5-fetch-down', cls: 'SEC', condition: 'P', events: N, kinds: ['suspend', 'takedown', 'lapse'], world: { renderer: { disable } },
    faults: (w, t) => { w.clock.after(t.firstEventMs - w.clock.now() + 10_000, () => { w.source.stateFetchDown = true; }); },
  });
  it('with the full-state endpoint down, no leak and every event inside 10 s (grace 2 s, then STATE_UNSYNCED)', () => {
    const r = fetchDown();
    expect(UNSYNC_GRACE_MS).toBe(2_000);
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.metrics.max).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
    expect(r.evidence.metrics.falseDenyCount).toBeGreaterThan(0); // the cost of failing closed is visible, not hidden
  });
  it('NEGATIVE (named): without the unsynced grace-then-deny rule the old state is served for as long as the endpoint is down (leak)', () => {
    const r = fetchDown(['UNSYNC_GRACE']);
    expect(r.evidence.verdict).toBe('FAIL');
    expect(r.evidence.metrics.leakCount).toBeGreaterThan(0);
  });
  it('a slow but working state fetch well inside the grace (0.3 s round trip) denies nobody', () => {
    const r = runScenario({ name: 'h5-slow-fetch', cls: 'SEC', condition: 'D', events: N, world: { source: { fetchLatencyMs: 150 } } });
    expect(r.evidence.verdict).toBe('PASS');
    expect(r.evidence.metrics.falseDenyCount).toBe(0);
  });
  it('MEASURED cost: when the state-fetch round trip (0.6 s) is longer than the change interval (0.5 s) the renderer cannot catch up and fails closed: false denies, never a leak', () => {
    const r = runScenario({ name: 'h5-chase', cls: 'SEC', condition: 'D', events: N, world: { source: { fetchLatencyMs: 300 } } });
    expect(r.evidence.metrics.leakCount).toBe(0);
    expect(r.evidence.metrics.falseDenyCount).toBeGreaterThan(0);
  });
});
