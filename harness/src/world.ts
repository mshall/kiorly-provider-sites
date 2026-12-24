import { SKEW_BUDGET_MS } from '../../packages/revocation/contract/revocation-doc.v1.js';
import { syntheticKeyPair } from '../../packages/revocation/contract/vectors.js';
import { validateRevocationEvent, type RevocationEvent } from '@kiorly/provider-sites-revocation';
import { FakeClock } from './clock.js';
import { Edge, type CdnMode } from './edge.js';
import { Origin } from './origin.js';
import { Prng } from './prng.js';
import { startOrderedPurge, type OrderedPurgeOptions } from './purge-ordering.js';
import type { PurgeOutcome } from '@kiorly/provider-sites-purge-order';
import { DEFAULT_RENDERER, Renderer, type RendererConfig } from './renderer.js';
import { DEFAULT_SOURCE, Source, type SourceConfig } from './source.js';
import type { EventKind, ServingNode } from './types.js';

export interface WorldOptions {
  seed?: number;
  cdnMode?: CdnMode;
  edges?: number;
  renderers?: number;
  source?: Partial<SourceConfig>;
  renderer?: Partial<RendererConfig>;
  /** Vendor purge: latency range, or `null` for a purge API that is down (finding F1: today only a no-op purger exists). */
  purgeLatencyMs?: [number, number] | null;
  /** Finding H2 (decided): unpublish is a SECURITY-class 10 s revocation and MUST bump `siteEpoch`. Default true; `false` is a negative control. */
  unpublishBumpsEpoch?: boolean;
  /** `ORDERED` = purge-after-revocation (AH-PS-REV R5, H1). Default `BLIND` keeps the legacy behaviour measured by the existing tests. */
  purger?: 'BLIND' | 'ORDERED';
  ordered?: OrderedPurgeOptions;
  /** Test hook: called by `runScenario` with the world once the run ends, so a test can read `purgeOutcomes`. */
  onWorld?: (w: World) => void;
}

export interface Site { siteId: string; host: string; tenantTag: string; mediaRef: string }
export interface Commit {
  kind: EventKind; siteId: string; host: string; tenantTag: string; mediaRef: string; t0: number;
  /** Contract event for this commit (validated against the read-only contract); `null` for edits, which are not revocations. */
  event: RevocationEvent | null;
  /** Set for `edit`. */
  newVersion?: number;
  /** Set for `reassign`: when the new tenant is bound (never earlier than the SEC budget). */
  attachAtMs?: number;
}

const pad = (n: number): string => n.toString().padStart(7, '0');

/** Everything in memory: fake clock, signer, origin, renderers, edges, purger. No network, no cloud, no real tenant. */
export class World {
  readonly clock = new FakeClock();
  readonly prng: Prng;
  readonly origin = new Origin();
  readonly source: Source;
  readonly renderers: Renderer[] = [];
  readonly edges: Edge[] = [];
  readonly purgeLatencyMs: [number, number] | null;
  /** Outcomes of ordered purge jobs (empty in BLIND mode). */
  readonly purgeOutcomes: PurgeOutcome[] = [];
  private n = 0;
  private evt = 0;
  private readonly bumpOnUnpublish: boolean;

  constructor(readonly opts: WorldOptions = {}) {
    this.prng = new Prng(opts.seed ?? 1);
    const { privateKey, publicKey } = syntheticKeyPair('harness signer');
    const cfg: SourceConfig = { ...DEFAULT_SOURCE, ...opts.source };
    this.source = new Source(this.clock, this.prng, privateKey, cfg);
    const keyring = new Map([[cfg.keyId, publicKey]]);
    const rcfg = { ...DEFAULT_RENDERER, cdnPolicy: (opts.cdnMode ?? 'REVALIDATE_ALWAYS') === 'REVALIDATE_ALWAYS' ? 'NO_CACHE' as const : 'TTL_BASELINE' as const, ...opts.renderer };
    for (let i = 0; i < (opts.renderers ?? 2); i++) this.renderers.push(new Renderer(`renderer-${i}`, this.clock, this.origin, this.source, keyring, rcfg));
    for (let i = 0; i < (opts.edges ?? 2); i++) this.edges.push(new Edge(`edge-${i}`, this.clock, this.renderers[i % this.renderers.length] as Renderer, opts.cdnMode ?? 'REVALIDATE_ALWAYS'));
    this.purgeLatencyMs = opts.purgeLatencyMs === undefined ? [500, 5000] : opts.purgeLatencyMs;
    this.bumpOnUnpublish = opts.unpublishBumpsEpoch ?? true;
  }

  get nodes(): ServingNode[] { return [...this.edges, ...this.renderers]; }

  /** Lets the signer chain and every renderer's state settle before any measured event. */
  warmup(ms = 6_000): void { this.clock.runFor(ms); }

  addSite(over: Partial<Site> = {}): Site {
    const i = ++this.n;
    const site: Site = { siteId: `pub_s${pad(i)}`, host: `h${pad(i)}.synthetic.test`, tenantTag: `tn_${pad(i)}`, mediaRef: `med_m${pad(i)}`, ...over };
    this.origin.sites.set(site.siteId, { siteId: site.siteId, tenantTag: site.tenantTag, version: 1, live: true, entitled: true, media: [site.mediaRef] });
    this.origin.bindings.set(site.host, site.siteId);
    this.source.commit((s) => { s.consent[site.mediaRef] = { version: 1, state: 'ACTIVE' }; });
    return site;
  }

  /** Vendor purge of one site: BLIND (legacy: fire at commit time, finding H1) or ORDERED (purge-after-revocation, `purge-ordering.ts`). Returns the commit unchanged. */
  private purge(c: Commit): Commit {
    if (this.opts.purger === 'ORDERED') { startOrderedPurge(this, c); return c; }
    if (!this.purgeLatencyMs) return c;
    this.clock.after(this.prng.range(...this.purgeLatencyMs), () => {
      for (const e of this.edges) e.evictSite(c.siteId);
      for (const r of this.renderers) r.evictSite(c.siteId);
    });
    return c;
  }

  private event(e: Record<string, unknown>): RevocationEvent {
    const v = validateRevocationEvent({ schemaVersion: 1, eventRef: `evt_e${pad(++this.evt)}`, occurredAt: new Date(this.clock.now()).toISOString().replace(/\.\d{3}Z$/, 'Z'), ...e });
    if (!v.ok) throw new Error(`harness built an event the contract rejects: ${v.errors.join('; ')}`);
    return v.value;
  }

  private base(kind: EventKind, s: Site, t0: number): Commit { return { kind, siteId: s.siteId, host: s.host, tenantTag: s.tenantTag, mediaRef: s.mediaRef, t0, event: null }; }

  /** Operator and owner actions. Each one is a single authoritative commit and returns its `t0`. */
  suspend(s: Site): Commit {
    const t0 = this.source.commit((st) => { (st.suspension ??= {})[s.siteId] = { reason: 'POLICY' }; st.siteEpoch[s.siteId] = (st.siteEpoch[s.siteId] ?? 0) + 1; });
    return this.purge({ ...this.base('suspend', s, t0), event: this.event({ type: 'site.suspended', siteRef: s.siteId, reason: 'POLICY' }) });
  }
  takedown(s: Site): Commit {
    const t0 = this.source.commit((st) => { st.takedown[`site:${s.siteId}`] = { class: 'SITE', reason: 'SECURITY' }; st.siteEpoch[s.siteId] = (st.siteEpoch[s.siteId] ?? 0) + 1; });
    return this.purge({ ...this.base('takedown', s, t0), event: this.event({ type: 'site.emergency_takedown', siteRef: s.siteId, reason: 'SECURITY' }) });
  }
  withdrawConsent(s: Site): Commit {
    const t0 = this.source.commit((st) => { const c = st.consent[s.mediaRef]; st.consent[s.mediaRef] = { version: (c?.version ?? 0) + 1, state: 'WITHDRAWN' }; });
    return this.purge({ ...this.base('consent', s, t0), event: this.event({ type: 'media.consent.withdrawn', siteRef: s.siteId, mediaHandle: s.mediaRef }) });
  }
  lapse(s: Site): Commit {
    const rec = this.origin.sites.get(s.siteId);
    if (rec) rec.entitled = false;
    const t0 = this.source.commit((st) => { (st.entitlement ??= {})[s.siteId] = 'LAPSED'; st.siteEpoch[s.siteId] = (st.siteEpoch[s.siteId] ?? 0) + 1; });
    return this.purge({ ...this.base('lapse', s, t0), event: this.event({ type: 'entitlement.changed', siteRef: s.siteId, state: 'LAPSED' }) });
  }
  /** Entitlement back to ACTIVE: a grant, ordinary 60 s class (ENT). The state commit comes first; the origin is entitled in the same instant. */
  restore(s: Site): Commit {
    const rec = this.origin.sites.get(s.siteId);
    const t0 = this.source.commit((st) => { if (st.entitlement) delete st.entitlement[s.siteId]; st.siteEpoch[s.siteId] = (st.siteEpoch[s.siteId] ?? 0) + 1; });
    if (rec) rec.entitled = true;
    return { ...this.base('restore', s, t0), event: this.event({ type: 'entitlement.changed', siteRef: s.siteId, state: 'ACTIVE' }) };
  }
  unpublish(s: Site): Commit {
    const rec = this.origin.sites.get(s.siteId);
    if (rec) rec.live = false;
    const t0 = this.source.commit((st) => { if (this.bumpOnUnpublish) st.siteEpoch[s.siteId] = (st.siteEpoch[s.siteId] ?? 0) + 1; });
    return this.purge({ ...this.base('unpublish', s, t0), event: this.event({ type: 'site.unpublished', siteRef: s.siteId }) });
  }
  edit(s: Site): Commit {
    const rec = this.origin.sites.get(s.siteId);
    if (rec) rec.version += 1;
    const t0 = this.clock.now();
    return this.purge({ ...this.base('edit', s, t0), newVersion: rec?.version ?? 0 });
  }
  /**
   * Domain reassignment (design 2.8): the epoch bump and the unbinding are one commit, the host is NOT_SERVED until the new tenant is bound,
   * and binding waits for the SEC budget plus the skew budget so no node can still hold the previous tenant's object.
   */
  reassign(from: Site, toSiteId: string | null, attachDelayMs = 10_000 + SKEW_BUDGET_MS): Commit {
    let epoch = 0;
    const t0 = this.source.commit((st) => { epoch = (st.domainEpoch[from.host] ?? 0) + 1; st.domainEpoch[from.host] = epoch; });
    this.origin.bindings.set(from.host, null);
    this.clock.after(attachDelayMs, () => { this.origin.bindings.set(from.host, toSiteId); });
    return this.purge({ ...this.base('reassign', from, t0), attachAtMs: t0 + attachDelayMs, event: this.event({ type: 'domain.reassigned', siteRef: from.siteId, host: from.host, bindingEpoch: epoch }) });
  }
}
