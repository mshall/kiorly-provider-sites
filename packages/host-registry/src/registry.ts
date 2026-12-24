import type { AuditLog, CdnAdapter, CertificateAdapter, Clock, DnsResolverPort, EventSink, ManagedDnsAdapter, Metrics, RegionConfig, RegionRegistry, SecretsAdapter } from '@kiorly/provider-sites-cloud-adapters';
import { FRESH_PROOF_MS, CHALLENGE_TTL_MS, MAX_ROUTING_RETRIES, SERVING_STATES, SLUG_QUARANTINE_MS, SLUG_REDIRECT_MS, transition, type BindingEvent, type BindingState } from './contract.js';
import { challengeName, newNonce, proofValue, verifyProof, type ProofInput } from './challenge.js';
import { normalizeCustomHost, type NamePolicy } from './names.js';
import type { Availability, BindingRecord, Env, HostRepository, Reservation } from './types.js';

export type RegistryErrorCode =
  | 'INVALID_NAME' | 'RESERVED_NAME' | 'REVIEW_REQUIRED' | 'HOST_TAKEN' | 'NAME_HELD' | 'RESERVATION_INVALID' | 'RESERVATION_EXPIRED' | 'SITE_MISMATCH'
  | 'NOT_FOUND' | 'ILLEGAL_TRANSITION' | 'ACTIVATION_REFUSED' | 'REGION_MISMATCH' | 'CONTENTION' | 'ENTITLEMENT_REQUIRED' | 'INVALID_HOST' | 'ALREADY_REGISTERED' | 'NO_PRIMARY';
export class RegistryError extends Error {
  constructor(readonly code: RegistryErrorCode, message: string, readonly detail?: string) { super(message); this.name = 'RegistryError'; }
}

/** Subset of the snapshot store's write port the registry needs (structural; the storage lane's adapters satisfy it). */
export interface HostEntryWriter {
  tombstone(siteRef: string, hosts: readonly string[], state: 'SUSPENDED' | 'UNPUBLISHED' | 'LAPSED'): Promise<void>;
  deleteHostEntry(host: string): Promise<void>;
}
export interface CustomDomainEntitlement { check(siteRef: string): Promise<{ allowed: boolean; maxCustomHosts: number }> }

export interface HostRegistryConfig {
  env: Env;
  region: RegionConfig;
  /** Zones the platform owns; a provider may never bind a name inside them. */
  platformZones: readonly string[];
  challengeSecretName: string;
  reservationTtlMs: number;
  reservationMaxMs: number;
  maxReservationExtensions: number;
  quarantineMs: number;
  redirectMs: number;
  challengeTtlMs: number;
  freshProofMs: number;
  certRenewBeforeMs: number;
  /** DEGRADED (routing drifted away) is suspended after this long. */
  degradeTimeoutMs: number;
  retryBaseMs: number;
  retryCapMs: number;
  maxRoutingRetries: number;
}
export const DEFAULT_REGISTRY_CONFIG = {
  reservationTtlMs: 24 * 3_600_000, reservationMaxMs: 72 * 3_600_000, maxReservationExtensions: 2, quarantineMs: SLUG_QUARANTINE_MS, redirectMs: SLUG_REDIRECT_MS,
  challengeTtlMs: CHALLENGE_TTL_MS, freshProofMs: FRESH_PROOF_MS, certRenewBeforeMs: 30 * 24 * 3_600_000, degradeTimeoutMs: 7 * 24 * 3_600_000,
  retryBaseMs: 60_000, retryCapMs: 3_600_000, maxRoutingRetries: MAX_ROUTING_RETRIES,
} as const;

export interface HostRegistryDeps {
  repo: HostRepository; dns: ManagedDnsAdapter; resolver: DnsResolverPort; cdn: CdnAdapter; certs: CertificateAdapter; secrets: SecretsAdapter;
  hostEntries: HostEntryWriter; entitlements: CustomDomainEntitlement; namePolicy: NamePolicy;
  audit: AuditLog; metrics: Metrics; events: EventSink; clock: Clock;
  /** Tenant market -> region check; omit for a single-region deployment. */
  regions?: RegionRegistry;
  config: HostRegistryConfig;
}

const iso = (ms: number): string => new Date(ms).toISOString();
let idSeq = 0;
const newId = (p: string, now: number): string => `${p}_${now.toString(36)}${(++idSeq).toString(36).padStart(3, '0')}`;

export interface ConnectInstructions {
  bindingId: string; host: string;
  /** TXT record the provider adds to prove ownership. */
  txt: { name: string; value: string; expiresAt: string };
  /** Routing record the provider adds once the proof is accepted. Never touch MX, SPF, DKIM or DMARC records. */
  routing: { type: 'CNAME'; name: string; target: string };
}

export class HostRegistry {
  constructor(private readonly d: HostRegistryDeps) {}
  private get cfg(): HostRegistryConfig { return this.d.config; }
  private now(): number { return this.d.clock.now(); }
  private hostFor(slug: string): string { return `${slug}.${this.cfg.region.includedZone}`; }

  private assertRegion(market: string): void {
    if (this.d.regions && this.d.regions.regionOf(market) !== this.cfg.region.region) throw new RegistryError('REGION_MISMATCH', 'tenant data belongs to another region');
  }

  /** CAS read-modify-write on one binding. */
  private async update(id: string, fn: (b: BindingRecord) => BindingRecord): Promise<BindingRecord> {
    for (let i = 0; i < 6; i++) {
      const cur = await this.d.repo.getBinding(id);
      if (!cur) throw new RegistryError('NOT_FOUND', 'unknown binding');
      const next = { ...fn(cur), updatedAt: iso(this.now()) };
      if ((await this.d.repo.updateBinding(next, cur.version)) === 'OK') return { ...next, version: cur.version + 1 };
    }
    throw new RegistryError('CONTENTION', 'binding contention');
  }
  private async fire(id: string, event: BindingEvent, actor: string, patch: Partial<BindingRecord> = {}): Promise<BindingRecord> {
    let from: BindingState = 'REQUESTED';
    const out = await this.update(id, (b) => {
      from = b.state;
      const t = transition(b.state, event);
      if (!t.ok) throw new RegistryError('ILLEGAL_TRANSITION', `${event} is not allowed from ${b.state}`);
      return { ...b, ...patch, state: t.to };
    });
    await this.d.audit.append({ actor, action: event, siteRef: out.siteRef, host: out.host, from, to: out.state, detail: { epoch: out.epoch } });
    return out;
  }
  private audit(actor: string, action: string, b: { siteRef: string; host?: string }, detail?: Record<string, string | number | boolean>): Promise<unknown> {
    return this.d.audit.append({ actor, action, siteRef: b.siteRef, host: b.host, detail });
  }
  private emit(type: string, b: { siteRef: string; host: string }, data: Record<string, string | number | boolean> = {}): Promise<void> {
    return this.d.events.emit({ eventId: `${b.host}:${type}:${this.now()}`, type, siteRef: b.siteRef, at: iso(this.now()), data: { host: b.host, ...data } }).catch(() => this.d.metrics.inc('registry_event_failed_total'));
  }

  // ───────────── availability and reservations ─────────────

  async checkAvailability(siteRef: string, slug: string): Promise<Availability> {
    const v = this.d.namePolicy.check(slug);
    if (!v.ok) return { state: v.state, slug, suggestions: [] };
    const now = this.now();
    const host = this.hostFor(slug);
    const held = await this.d.repo.holdingByHost(host);
    let state: Availability['state'] = 'AVAILABLE';
    if (held) state = held.siteRef === siteRef ? 'YOURS' : 'TAKEN'; // a taken name never reveals the holder
    else {
      const q = await this.d.repo.getQuarantine(slug);
      const r = await this.d.repo.activeReservationForSlug(slug, now);
      if (q && Date.parse(q.until) > now) state = q.previousSiteRef === siteRef ? 'HELD_BY_YOU' : 'TEMPORARILY_HELD';
      else if (r) state = r.siteRef === siteRef ? 'HELD_BY_YOU' : 'TEMPORARILY_HELD';
    }
    const suggestions: string[] = [];
    if (state === 'TAKEN' || state === 'TEMPORARILY_HELD') {
      for (let n = 2; suggestions.length < 3 && n < 12; n++) {
        const cand = `${slug}-${n}`;
        if (cand.length <= 40 && (await this.d.namePolicy.check(cand)).ok && !(await this.d.repo.holdingByHost(this.hostFor(cand))) && !(await this.d.repo.activeReservationForSlug(cand, now)) && !(await this.d.repo.getQuarantine(cand))) suggestions.push(cand);
      }
    }
    return { state, slug, suggestions };
  }

  /** Temporary hold (default 24 h, extendable twice, never beyond 72 h from creation). Idempotent per key; choosing another name releases the previous hold of the same purpose. */
  async reserve(i: { siteRef: string; slug: string; purpose: 'INITIAL' | 'RENAME'; idempotencyKey: string }): Promise<Reservation> {
    const a = await this.checkAvailability(i.siteRef, i.slug);
    if (a.state === 'INVALID') throw new RegistryError('INVALID_NAME', 'name is not allowed');
    if (a.state === 'RESERVED_NAME') throw new RegistryError('RESERVED_NAME', 'name is not available');
    if (a.state === 'REVIEW_REQUIRED') throw new RegistryError('REVIEW_REQUIRED', 'name needs a platform decision');
    if (a.state === 'TAKEN' || a.state === 'YOURS') throw new RegistryError('HOST_TAKEN', 'name is taken');
    if (a.state === 'TEMPORARILY_HELD') throw new RegistryError('NAME_HELD', 'name is temporarily held');
    const now = this.now();
    const existing = await this.d.repo.activeReservationForSlug(i.slug, now);
    if (existing && existing.siteRef === i.siteRef && existing.idempotencyKey === i.idempotencyKey) return existing;
    if (existing && existing.siteRef === i.siteRef) return existing; // same name again: same hold
    const r: Reservation = { reservationId: newId('rsv', now), siteRef: i.siteRef, slug: i.slug, purpose: i.purpose, state: 'ACTIVE', idempotencyKey: i.idempotencyKey, createdAt: iso(now), expiresAt: iso(now + this.cfg.reservationTtlMs), extensions: 0, version: 0 };
    let res = await this.d.repo.createReservation(r, now);
    if (res === 'SITE_HAS_RESERVATION') {
      // The site picked another name: end its previous hold of this purpose, then create the new one.
      await this.releaseSiteReservations(i.siteRef, i.purpose);
      res = await this.d.repo.createReservation(r, now);
    }
    if (res === 'SLUG_RESERVED') throw new RegistryError('NAME_HELD', 'name is temporarily held');
    if (res !== 'OK') throw new RegistryError('CONTENTION', 'reservation contention');
    this.d.metrics.inc('registry_reservations_total');
    await this.audit(`tenant:${i.siteRef}`, 'RESERVATION_CREATED', { siteRef: i.siteRef }, { purpose: i.purpose });
    return r;
  }
  private async releaseSiteReservations(siteRef: string, purpose: 'INITIAL' | 'RENAME'): Promise<void> {
    const prev = await this.d.repo.activeReservationForSite(siteRef, purpose, this.now());
    if (prev) await this.d.repo.updateReservation({ ...prev, state: 'RELEASED' }, prev.version);
  }
  async extendReservation(reservationId: string): Promise<Reservation> {
    const now = this.now();
    const r = await this.d.repo.getReservation(reservationId);
    if (!r || r.state !== 'ACTIVE' || Date.parse(r.expiresAt) <= now) throw new RegistryError('RESERVATION_EXPIRED', 'reservation is not active');
    if (r.extensions >= this.cfg.maxReservationExtensions) throw new RegistryError('RESERVATION_INVALID', 'reservation cannot be extended again');
    const hardEnd = Date.parse(r.createdAt) + this.cfg.reservationMaxMs;
    const next: Reservation = { ...r, extensions: r.extensions + 1, expiresAt: iso(Math.min(hardEnd, Date.parse(r.expiresAt) + this.cfg.reservationTtlMs)) };
    if ((await this.d.repo.updateReservation(next, r.version)) !== 'OK') throw new RegistryError('CONTENTION', 'reservation contention');
    return { ...next, version: r.version + 1 };
  }
  async releaseReservation(reservationId: string): Promise<void> {
    const r = await this.d.repo.getReservation(reservationId);
    if (!r || r.state !== 'ACTIVE') return; // idempotent
    await this.d.repo.updateReservation({ ...r, state: 'RELEASED' }, r.version);
  }

  private async takeReservation(reservationId: string, siteRef: string, purpose: 'INITIAL' | 'RENAME'): Promise<Reservation> {
    const r = await this.d.repo.getReservation(reservationId);
    if (!r || r.state !== 'ACTIVE') throw new RegistryError('RESERVATION_INVALID', 'reservation is not active');
    if (r.siteRef !== siteRef || r.purpose !== purpose) throw new RegistryError('SITE_MISMATCH', 'reservation belongs to another site or purpose');
    if (Date.parse(r.expiresAt) <= this.now()) { await this.d.repo.updateReservation({ ...r, state: 'EXPIRED' }, r.version); throw new RegistryError('RESERVATION_EXPIRED', 'reservation expired'); }
    return r;
  }
  private async commitReservation(r: Reservation): Promise<void> {
    const cur = await this.d.repo.getReservation(r.reservationId);
    if (cur) await this.d.repo.updateReservation({ ...cur, state: 'COMMITTED' }, cur.version);
  }

  // ───────────── Kiorly-hosted subdomain: register, rename, release, unpublish ─────────────

  /** Creates an included binding. Order: claim (atomic uniqueness) -> DNS -> edge -> ACTIVE. Any failure leaves it REQUESTED (not served, host held) for `repairIncluded`. */
  private async createIncluded(siteRef: string, tenantRef: string, slug: string, isPrimary: boolean, actor: string): Promise<BindingRecord> {
    const host = this.hostFor(slug);
    const now = this.now();
    const q = await this.d.repo.getQuarantine(slug);
    if (q && Date.parse(q.until) > now && q.previousSiteRef !== siteRef) throw new RegistryError('NAME_HELD', 'name is temporarily held');
    const epoch = await this.d.repo.nextEpoch(host);
    const b: BindingRecord = {
      bindingId: newId('bnd', now), siteRef, tenantRef, host, origin: 'INCLUDED', isPrimary, aliasUntil: null, state: 'REQUESTED', epoch, challenge: null, proofVerifiedAt: null,
      cert: { state: 'NONE', certRef: null, notAfter: null, failure: null, alarmedAtDays: null }, managedRecords: [], lastCheckAt: null, nextRetryAt: null, retryCount: 0, lastError: null,
      degradedSince: null, releaseRequestedAt: null, activatedAt: null, detachedAt: null, version: 0, createdAt: iso(now), updatedAt: iso(now),
    };
    if ((await this.d.repo.claimBinding(b)) === 'HOST_TAKEN') throw new RegistryError('HOST_TAKEN', 'name is taken');
    await this.audit(actor, 'HOST_CLAIMED', b, { epoch, origin: 'INCLUDED' });
    return this.bringUpIncluded(b.bindingId, actor);
  }
  private async bringUpIncluded(bindingId: string, actor: string): Promise<BindingRecord> {
    const b0 = await this.d.repo.getBinding(bindingId);
    if (!b0) throw new RegistryError('NOT_FOUND', 'unknown binding');
    await this.d.dns.upsert({ name: b0.host, type: 'CNAME', value: this.cfg.region.dnsTarget, ttl: 300 });
    await this.d.cdn.attachHost(b0.host, this.cfg.region.originRef);
    // Included hosts are covered by the zone's wildcard certificate and are created ACTIVE (contract section 2).
    const up = await this.update(bindingId, (b) => ({ ...b, state: 'ACTIVE', activatedAt: iso(this.now()), managedRecords: [{ name: b.host, type: 'CNAME' }] }));
    await this.audit(actor, 'HOST_ACTIVATED', up, { origin: 'INCLUDED' });
    return up;
  }
  /** Finishes an included binding that stopped between claim and ACTIVE (a failed DNS or edge call). Idempotent. */
  async repairIncluded(bindingId: string): Promise<BindingRecord> {
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || b.origin !== 'INCLUDED') throw new RegistryError('NOT_FOUND', 'unknown included binding');
    return b.state === 'REQUESTED' ? this.bringUpIncluded(bindingId, 'system:registry') : b;
  }

  async register(i: { siteRef: string; tenantRef: string; market: string; reservationId: string }): Promise<{ host: string; bindingId: string }> {
    this.assertRegion(i.market);
    const actor = `tenant:${i.tenantRef}`;
    const rsv = await this.takeReservation(i.reservationId, i.siteRef, 'INITIAL');
    if ((await this.d.repo.listBySite(i.siteRef)).some((b) => b.origin === 'INCLUDED' && b.isPrimary && b.state !== 'DETACHED')) throw new RegistryError('ALREADY_REGISTERED', 'site already has a Kiorly address; rename it instead');
    const b = await this.createIncluded(i.siteRef, i.tenantRef, rsv.slug, true, actor);
    await this.commitReservation(rsv);
    this.d.metrics.inc('registry_registered_total');
    await this.emit('host.registered', b);
    return { host: b.host, bindingId: b.bindingId };
  }

  /** Rename without downtime: the NEW host is brought up first, the primary switches, the old host keeps answering as an alias for the redirect period, then is released. */
  async rename(i: { siteRef: string; tenantRef: string; market: string; reservationId: string }): Promise<{ host: string; oldHost: string; aliasUntil: string }> {
    this.assertRegion(i.market);
    const actor = `tenant:${i.tenantRef}`;
    const rsv = await this.takeReservation(i.reservationId, i.siteRef, 'RENAME');
    const old = (await this.d.repo.listBySite(i.siteRef)).find((b) => b.origin === 'INCLUDED' && b.isPrimary && SERVING_STATES.includes(b.state));
    if (!old) throw new RegistryError('NO_PRIMARY', 'site has no active Kiorly address');
    if (old.host === this.hostFor(rsv.slug)) throw new RegistryError('HOST_TAKEN', 'that is already the current name');
    const fresh = await this.createIncluded(i.siteRef, i.tenantRef, rsv.slug, false, actor);
    try {
      const aliasUntil = iso(this.now() + this.cfg.redirectMs);
      await this.update(fresh.bindingId, (b) => ({ ...b, isPrimary: true }));
      await this.update(old.bindingId, (b) => ({ ...b, isPrimary: false, aliasUntil }));
      await this.d.repo.putQuarantine({ slug: old.host.slice(0, old.host.length - this.cfg.region.includedZone.length - 1), previousSiteRef: i.siteRef, until: iso(this.now() + this.cfg.quarantineMs) });
      await this.commitReservation(rsv);
      await this.audit(actor, 'HOST_RENAMED', fresh, { aliasUntil });
      await this.emit('host.renamed', fresh, { oldHost: old.host });
      return { host: fresh.host, oldHost: old.host, aliasUntil };
    } catch (e) {
      // Nothing visible changed for the old host before the switch: take the new one down again (best effort; the sweep finishes it).
      await this.releaseBinding(fresh.bindingId, actor).catch(() => undefined);
      throw e;
    }
  }

  /** Keeps the name and the binding but stops serving the site: host entries are tombstoned UNPUBLISHED and the edge cache is purged. Idempotent. */
  async unpublish(siteRef: string, actor: string): Promise<void> {
    const bs = (await this.d.repo.listBySite(siteRef)).filter((b) => SERVING_STATES.includes(b.state));
    if (bs.length === 0) return;
    await this.d.hostEntries.tombstone(siteRef, bs.map((b) => b.host), 'UNPUBLISHED');
    await this.d.cdn.purge([`site:${siteRef}`, ...bs.map((b) => `host:${b.host}`)]).catch(() => this.d.metrics.inc('registry_purge_failed_total'));
    await this.d.audit.append({ actor, action: 'HOST_UNPUBLISHED', siteRef, detail: { hosts: bs.length } });
    await this.d.events.emit({ eventId: `${siteRef}:unpublished:${this.now()}`, type: 'host.unpublished', siteRef, at: iso(this.now()) }).catch(() => undefined);
  }

  // ───────────── release (takeover prevention) ─────────────

  /**
   * Release is the dangerous moment: a name that is freed while a DNS record, an edge mapping, a certificate or a host entry still points at it can
   * be taken over by the next claimant and serve the old tenant's traffic (or the old tenant's content). So: stop serving first, remove every residue,
   * VERIFY none is left, and only then free the host (state DETACHED). If any step fails the binding stays held and unserved and the sweep retries.
   */
  async releaseBinding(bindingId: string, actor: string): Promise<{ complete: boolean; pending: string[] }> {
    const b0 = await this.d.repo.getBinding(bindingId);
    if (!b0) throw new RegistryError('NOT_FOUND', 'unknown binding');
    if (b0.state === 'DETACHED') return { complete: true, pending: [] };
    let b = await this.update(bindingId, (x) => ({ ...x, releaseRequestedAt: x.releaseRequestedAt ?? iso(this.now()), isPrimary: false }));
    if (transition(b.state, 'SUSPEND').ok) b = await this.fire(bindingId, 'SUSPEND', actor);
    const pending: string[] = [];
    const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => { try { await fn(); } catch { pending.push(name); } };
    await step('host-entry', async () => { await this.d.hostEntries.tombstone(b.siteRef, [b.host], 'UNPUBLISHED'); await this.d.hostEntries.deleteHostEntry(b.host); });
    await step('edge', async () => { await this.d.cdn.detachHost(b.host); });
    await step('purge', async () => { await this.d.cdn.purge([`host:${b.host}`, `site:${b.siteRef}`]); });
    await step('dns', async () => { for (const r of b.managedRecords) await this.d.dns.remove(r.name, r.type); });
    if (b.cert.certRef) await step('certificate', async () => { await this.d.certs.delete(b.cert.certRef as string); });
    if (pending.length === 0) {
      // Verify, do not assume: nothing may remain before the host is freed.
      const zone = b.origin === 'INCLUDED' ? this.cfg.region.includedZone : this.cfg.region.challengeZone;
      const leftover = (await this.d.dns.list(zone)).filter((r) => r.name === b.host || r.name === challengeName(b.host));
      if (leftover.length > 0) pending.push('dns-verify');
      if ((await this.d.cdn.attachedHosts()).includes(b.host)) pending.push('edge-verify');
    }
    if (pending.length > 0) { this.d.metrics.inc('registry_release_incomplete_total'); await this.audit(actor, 'HOST_RELEASE_INCOMPLETE', b, { pending: pending.join(',') }); return { complete: false, pending }; }
    const done = await this.fire(bindingId, 'DETACH', actor, { detachedAt: iso(this.now()), cert: { ...b.cert, state: 'NONE', certRef: null }, managedRecords: [] });
    if (done.origin === 'INCLUDED') {
      const slug = done.host.slice(0, done.host.length - this.cfg.region.includedZone.length - 1);
      const q = await this.d.repo.getQuarantine(slug);
      if (!q || Date.parse(q.until) <= this.now()) await this.d.repo.putQuarantine({ slug, previousSiteRef: done.siteRef, until: iso(this.now() + this.cfg.quarantineMs) });
    }
    this.d.metrics.inc('registry_released_total');
    await this.emit('host.released', done);
    return { complete: true, pending: [] };
  }

  async releaseSite(siteRef: string, actor: string): Promise<{ complete: boolean; pending: string[] }> {
    const pending: string[] = [];
    for (const b of await this.d.repo.listBySite(siteRef)) {
      if (b.state === 'DETACHED') continue;
      const r = await this.releaseBinding(b.bindingId, actor);
      pending.push(...r.pending.map((p) => `${b.host}:${p}`));
    }
    return { complete: pending.length === 0, pending };
  }

  // ───────────── provider-owned custom domain ─────────────

  async connectCustomHost(i: { siteRef: string; tenantRef: string; market: string; host: string }): Promise<ConnectInstructions> {
    this.assertRegion(i.market);
    const actor = `tenant:${i.tenantRef}`;
    const ent = await this.d.entitlements.check(i.siteRef);
    if (!ent.allowed) throw new RegistryError('ENTITLEMENT_REQUIRED', 'custom domains are not part of this plan');
    const active = (await this.d.repo.listBySite(i.siteRef)).filter((b) => b.origin === 'CUSTOM' && b.state !== 'DETACHED').length;
    if (active >= ent.maxCustomHosts) throw new RegistryError('ENTITLEMENT_REQUIRED', 'custom domain limit reached');
    const n = normalizeCustomHost(i.host, this.cfg.platformZones, this.cfg.env === 'local' || this.cfg.env === 'test');
    if (!n.ok) throw new RegistryError('INVALID_HOST', 'host is not allowed', n.reason);
    const now = this.now();
    const epoch = await this.d.repo.nextEpoch(n.host);
    const b: BindingRecord = {
      bindingId: newId('bnd', now), siteRef: i.siteRef, tenantRef: i.tenantRef, host: n.host, origin: 'CUSTOM', isPrimary: false, aliasUntil: null, state: 'REQUESTED', epoch, challenge: null, proofVerifiedAt: null,
      cert: { state: 'NONE', certRef: null, notAfter: null, failure: null, alarmedAtDays: null }, managedRecords: [], lastCheckAt: null, nextRetryAt: null, retryCount: 0, lastError: null,
      degradedSince: null, releaseRequestedAt: null, activatedAt: null, detachedAt: null, version: 0, createdAt: iso(now), updatedAt: iso(now),
    };
    // The claim is the uniqueness guarantee: a host held by anyone (this or another tenant) refuses, in every state but DETACHED.
    if ((await this.d.repo.claimBinding(b)) === 'HOST_TAKEN') throw new RegistryError('HOST_TAKEN', 'host is already connected');
    return this.issueChallenge(b.bindingId, 'CONNECT', actor);
  }

  private async issueChallenge(bindingId: string, operation: 'CONNECT' | 'REACTIVATE', actor: string): Promise<ConnectInstructions> {
    const b0 = await this.d.repo.getBinding(bindingId);
    if (!b0) throw new RegistryError('NOT_FOUND', 'unknown binding');
    const nonce = newNonce();
    const expiresAt = iso(this.now() + this.cfg.challengeTtlMs);
    const p: ProofInput = { operation, env: this.cfg.env, siteRef: b0.siteRef, host: b0.host, epoch: b0.epoch, nonce, expiresAt };
    const value = await proofValue(this.d.secrets, this.cfg.challengeSecretName, p);
    await this.fire(bindingId, 'ISSUE_CHALLENGE', actor, { challenge: { operation, env: this.cfg.env, nonce, issuedAt: iso(this.now()), expiresAt }, retryCount: 0, nextRetryAt: null, lastError: null });
    return { bindingId, host: b0.host, txt: { name: challengeName(b0.host), value, expiresAt }, routing: { type: 'CNAME', name: b0.host, target: this.cfg.region.dnsTarget } };
  }

  /** Instructions again (the TXT value is recomputed from stored facts, so it is stable until it expires). */
  async instructionsFor(bindingId: string): Promise<ConnectInstructions> {
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || !b.challenge) throw new RegistryError('NOT_FOUND', 'no open challenge');
    const value = await proofValue(this.d.secrets, this.cfg.challengeSecretName, { operation: b.challenge.operation, env: b.challenge.env, siteRef: b.siteRef, host: b.host, epoch: b.epoch, nonce: b.challenge.nonce, expiresAt: b.challenge.expiresAt });
    return { bindingId, host: b.host, txt: { name: challengeName(b.host), value, expiresAt: b.challenge.expiresAt }, routing: { type: 'CNAME', name: b.host, target: this.cfg.region.dnsTarget } };
  }

  private backoff(retryCount: number): number { return Math.min(this.cfg.retryCapMs, this.cfg.retryBaseMs * 2 ** retryCount); }

  async checkProof(bindingId: string): Promise<{ status: 'VERIFIED' | 'NOT_FOUND' | 'WAIT' | 'EXPIRED' | 'UNAVAILABLE'; retryAt?: string }> {
    const now = this.now();
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || b.state !== 'PENDING_PROOF' || !b.challenge) throw new RegistryError('ILLEGAL_TRANSITION', 'no open challenge');
    if (Date.parse(b.challenge.expiresAt) <= now) { await this.fire(bindingId, 'PROOF_EXPIRED', 'system:registry', { challenge: null }); return { status: 'EXPIRED' }; }
    if (b.nextRetryAt && Date.parse(b.nextRetryAt) > now) return { status: 'WAIT', retryAt: b.nextRetryAt };
    let txt: string[] | 'NXDOMAIN';
    try { txt = await this.d.resolver.txt(challengeName(b.host)); } catch {
      // A resolver failure is not evidence of absence and never counts against the provider.
      await this.update(bindingId, (x) => ({ ...x, lastCheckAt: iso(now), lastError: 'RESOLVER_UNAVAILABLE' }));
      return { status: 'UNAVAILABLE' };
    }
    const ch = b.challenge;
    const ok = txt !== 'NXDOMAIN' && (await verifyProof(this.d.secrets, this.cfg.challengeSecretName, { operation: ch.operation, env: ch.env, siteRef: b.siteRef, host: b.host, epoch: b.epoch, nonce: ch.nonce, expiresAt: ch.expiresAt }, txt));
    if (!ok) {
      const retryAt = iso(now + this.backoff(b.retryCount));
      await this.update(bindingId, (x) => ({ ...x, lastCheckAt: iso(now), retryCount: x.retryCount + 1, nextRetryAt: retryAt, lastError: 'PROOF_NOT_FOUND' }));
      return { status: 'NOT_FOUND', retryAt };
    }
    await this.fire(bindingId, 'PROOF_VERIFIED', 'system:registry', { proofVerifiedAt: iso(now), lastCheckAt: iso(now), retryCount: 0, nextRetryAt: null, lastError: null });
    await this.emit('host.proof_verified', b);
    return { status: 'VERIFIED' };
  }

  /** Routing alone never proves ownership; it only says traffic reaches us. On success the certificate is requested (idempotent per binding and epoch). */
  async checkRouting(bindingId: string): Promise<{ status: 'OK' | 'WRONG' | 'WAIT' | 'UNAVAILABLE' | 'GAVE_UP'; observed?: string[]; retryAt?: string }> {
    const now = this.now();
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || b.state !== 'PENDING_ROUTING') throw new RegistryError('ILLEGAL_TRANSITION', 'host is not waiting for routing');
    if (b.nextRetryAt && Date.parse(b.nextRetryAt) > now) return { status: 'WAIT', retryAt: b.nextRetryAt };
    let cname: string[] | 'NXDOMAIN';
    try { cname = await this.d.resolver.cname(b.host); } catch { await this.update(bindingId, (x) => ({ ...x, lastCheckAt: iso(now), lastError: 'RESOLVER_UNAVAILABLE' })); return { status: 'UNAVAILABLE' }; }
    const target = this.cfg.region.dnsTarget;
    if (cname !== 'NXDOMAIN' && cname.map((c) => c.toLowerCase().replace(/\.$/, '')).includes(target)) {
      const cert = await this.d.certs.request(b.host, `cert:${b.bindingId}:${b.epoch}`);
      await this.fire(bindingId, 'ROUTING_OK', 'system:registry', { lastCheckAt: iso(now), retryCount: 0, nextRetryAt: null, lastError: null, cert: { state: 'PENDING', certRef: cert.certRef, notAfter: null, failure: null, alarmedAtDays: null } });
      return { status: 'OK' };
    }
    const retryAt = iso(now + this.backoff(b.retryCount));
    const gaveUp = b.retryCount + 1 >= this.cfg.maxRoutingRetries;
    await this.update(bindingId, (x) => ({ ...x, lastCheckAt: iso(now), retryCount: x.retryCount + 1, nextRetryAt: retryAt, lastError: 'ROUTING_WRONG' }));
    return { status: gaveUp ? 'GAVE_UP' : 'WRONG', observed: cname === 'NXDOMAIN' ? [] : cname, retryAt };
  }

  async pollCertificate(bindingId: string): Promise<{ status: 'ISSUED' | 'PENDING' | 'FAILED' | 'UNAVAILABLE'; failure?: string }> {
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || b.state !== 'TLS_PENDING' || !b.cert.certRef) throw new RegistryError('ILLEGAL_TRANSITION', 'host is not waiting for a certificate');
    let s;
    try { s = await this.d.certs.status(b.cert.certRef); } catch { return { status: 'UNAVAILABLE' }; }
    if (s.state === 'ISSUED') {
      await this.fire(bindingId, 'TLS_ISSUED', 'system:registry', { cert: { ...b.cert, state: 'ISSUED', notAfter: s.notAfter ?? null, failure: null } });
      return { status: 'ISSUED' };
    }
    if (s.state === 'FAILED') { await this.update(bindingId, (x) => ({ ...x, lastError: s.failure ?? 'CERT_FAILED', cert: { ...x.cert, state: 'FAILED', failure: s.failure ?? 'CERT_FAILED' } })); this.d.metrics.inc('registry_cert_failed_total'); return { status: 'FAILED', failure: s.failure ?? 'CERT_FAILED' }; }
    return { status: 'PENDING' };
  }

  /** The only way to ACTIVE. Every guard is re-checked now: proof fresh, certificate issued and unexpired, entitlement, edge answers over TLS for the host. */
  async activate(bindingId: string, actor: string): Promise<BindingRecord> {
    const now = this.now();
    const b = await this.d.repo.getBinding(bindingId);
    if (!b) throw new RegistryError('NOT_FOUND', 'unknown binding');
    const refuse = (why: string): never => { this.d.metrics.inc('registry_activation_refused_total', { reason: why }); throw new RegistryError('ACTIVATION_REFUSED', 'activation refused', why); };
    if (b.state !== 'READY') return refuse('NOT_READY');
    if (b.origin === 'CUSTOM') {
      if (!b.proofVerifiedAt || now - Date.parse(b.proofVerifiedAt) > this.cfg.freshProofMs) return refuse('PROOF_STALE');
      const ent = await this.d.entitlements.check(b.siteRef);
      if (!ent.allowed) return refuse('ENTITLEMENT_REQUIRED');
    }
    if (b.cert.state !== 'ISSUED' || !b.cert.certRef) return refuse('TLS_NOT_ISSUED');
    if (b.cert.notAfter && Date.parse(b.cert.notAfter) <= now) return refuse('TLS_EXPIRED');
    await this.d.cdn.attachHost(b.host, this.cfg.region.originRef);
    const probe = await this.d.cdn.probe(b.host, '/');
    if (probe.status >= 500 || probe.status === 0) { await this.d.cdn.detachHost(b.host); return refuse('TLS_PROBE_FAILED'); }
    const out = await this.fire(bindingId, 'ACTIVATE', actor, { activatedAt: iso(now), degradedSince: null });
    await this.emit('host.activated', out);
    return out;
  }

  /** Suspended or stale custom hosts restart from fresh proof; nothing is re-pointed without it. */
  async resume(bindingId: string, actor: string): Promise<ConnectInstructions> {
    await this.fire(bindingId, 'RESUME', actor, { proofVerifiedAt: null, challenge: null });
    return this.issueChallenge(bindingId, 'REACTIVATE', actor);
  }

  /** Routing drift: ACTIVE -> DEGRADED (still served, flagged); recovery -> ACTIVE; past the timeout -> SUSPENDED and the host entry is tombstoned. */
  async recheckActive(bindingId: string): Promise<'OK' | 'DEGRADED' | 'RECOVERED' | 'SUSPENDED' | 'SKIPPED'> {
    const now = this.now();
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || b.origin !== 'CUSTOM' || !SERVING_STATES.includes(b.state)) return 'SKIPPED';
    let cname: string[] | 'NXDOMAIN';
    try { cname = await this.d.resolver.cname(b.host); } catch { return 'SKIPPED'; } // cannot tell: change nothing
    const points = cname !== 'NXDOMAIN' && cname.map((c) => c.toLowerCase().replace(/\.$/, '')).includes(this.cfg.region.dnsTarget);
    if (b.state === 'ACTIVE') {
      if (points) { await this.update(bindingId, (x) => ({ ...x, lastCheckAt: iso(now) })); return 'OK'; }
      await this.fire(bindingId, 'DRIFT_DETECTED', 'system:registry', { degradedSince: iso(now), lastCheckAt: iso(now), lastError: 'ROUTING_DRIFT' });
      await this.emit('host.degraded', b);
      return 'DEGRADED';
    }
    if (points) { await this.fire(bindingId, 'RECOVERED', 'system:registry', { degradedSince: null, lastCheckAt: iso(now), lastError: null }); return 'RECOVERED'; }
    if (b.degradedSince && now - Date.parse(b.degradedSince) > this.cfg.degradeTimeoutMs) {
      await this.fire(bindingId, 'DEGRADE_TIMEOUT', 'system:registry', { lastCheckAt: iso(now) });
      await this.d.hostEntries.tombstone(b.siteRef, [b.host], 'SUSPENDED');
      await this.emit('host.suspended', b, { reason: 'ROUTING_DRIFT' });
      return 'SUSPENDED';
    }
    return 'DEGRADED';
  }

  /** Takes a serving host out of service (expired certificate, ops decision): state SUSPENDED and its host entry tombstoned. */
  async suspend(bindingId: string, actor: string): Promise<void> {
    const b = await this.fire(bindingId, 'SUSPEND', actor);
    await this.d.hostEntries.tombstone(b.siteRef, [b.host], 'SUSPENDED');
    await this.emit('host.suspended', b);
  }
  async recordRenewal(bindingId: string, notAfter: string): Promise<void> { await this.update(bindingId, (x) => ({ ...x, cert: { ...x.cert, notAfter, alarmedAtDays: null } })); }
  async recordAlarm(bindingId: string, days: number): Promise<void> { await this.update(bindingId, (x) => ({ ...x, cert: { ...x.cert, alarmedAtDays: days } })); }

  async setPrimary(bindingId: string, actor: string): Promise<void> {
    const b = await this.d.repo.getBinding(bindingId);
    if (!b || b.state !== 'ACTIVE') throw new RegistryError('ILLEGAL_TRANSITION', 'only an ACTIVE host can become primary');
    await this.update(bindingId, (x) => ({ ...x, isPrimary: true }));
    for (const o of await this.d.repo.listBySite(b.siteRef)) if (o.bindingId !== bindingId && o.isPrimary) await this.update(o.bindingId, (x) => ({ ...x, isPrimary: false }));
    await this.audit(actor, 'PRIMARY_SET', b);
  }

  // ───────────── directory for the publisher ─────────────

  /** Primary serving host of a site and its epoch (the publisher's `HostDirectory`). The newest activated primary wins during a rename switch. */
  async primary(siteRef: string): Promise<{ host: string; bindingEpoch: number } | null> {
    const c = (await this.d.repo.listBySite(siteRef)).filter((b) => b.isPrimary && b.state === 'ACTIVE').sort((a, b) => Date.parse(b.activatedAt ?? '') - Date.parse(a.activatedAt ?? ''))[0];
    return c ? { host: c.host, bindingEpoch: c.epoch } : null;
  }
  /** Every host that currently holds the site (so a take-down tombstones aliases too). */
  async allHosts(siteRef: string): Promise<string[]> { return (await this.d.repo.listBySite(siteRef)).filter((b) => b.state !== 'DETACHED').map((b) => b.host); }
}
