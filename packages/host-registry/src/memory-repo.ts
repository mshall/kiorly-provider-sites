import { HOLDING_STATES } from './contract.js';
import type { BindingRecord, HostRepository, Reservation, SlugQuarantine } from './types.js';

/** In-memory repository with the atomicity a database provides (unique holding host, unique active reservation per slug and per site+purpose, version CAS). */
export class MemoryHostRepository implements HostRepository {
  private readonly bindings = new Map<string, BindingRecord>();
  private readonly epochs = new Map<string, number>();
  private readonly reservations = new Map<string, Reservation>();
  private readonly quarantine = new Map<string, SlugQuarantine>();

  async claimBinding(b: BindingRecord): Promise<'OK' | 'HOST_TAKEN'> {
    if ([...this.bindings.values()].some((x) => x.host === b.host && HOLDING_STATES.includes(x.state))) return 'HOST_TAKEN';
    this.bindings.set(b.bindingId, structuredClone(b));
    return 'OK';
  }
  async updateBinding(b: BindingRecord, expectedVersion: number): Promise<'OK' | 'CONFLICT'> {
    const cur = this.bindings.get(b.bindingId);
    if (!cur || cur.version !== expectedVersion) return 'CONFLICT';
    this.bindings.set(b.bindingId, structuredClone({ ...b, version: expectedVersion + 1 }));
    return 'OK';
  }
  async getBinding(id: string): Promise<BindingRecord | null> { const b = this.bindings.get(id); return b ? structuredClone(b) : null; }
  async holdingByHost(host: string): Promise<BindingRecord | null> {
    const b = [...this.bindings.values()].find((x) => x.host === host && HOLDING_STATES.includes(x.state));
    return b ? structuredClone(b) : null;
  }
  async listBySite(siteRef: string): Promise<BindingRecord[]> { return [...this.bindings.values()].filter((b) => b.siteRef === siteRef).map((b) => structuredClone(b)); }
  async listHolding(): Promise<BindingRecord[]> { return [...this.bindings.values()].filter((b) => HOLDING_STATES.includes(b.state)).map((b) => structuredClone(b)); }
  async listDetached(): Promise<BindingRecord[]> { return [...this.bindings.values()].filter((b) => b.state === 'DETACHED').map((b) => structuredClone(b)); }
  async activeReservationForSite(siteRef: string, purpose: 'INITIAL' | 'RENAME', now: number): Promise<Reservation | null> {
    const r = [...this.reservations.values()].find((x) => x.siteRef === siteRef && x.purpose === purpose && x.state === 'ACTIVE' && Date.parse(x.expiresAt) > now);
    return r ? structuredClone(r) : null;
  }
  async nextEpoch(host: string): Promise<number> { const n = (this.epochs.get(host) ?? 0) + 1; this.epochs.set(host, n); return n; }

  async createReservation(r: Reservation, now: number): Promise<'OK' | 'SLUG_RESERVED' | 'SITE_HAS_RESERVATION'> {
    const live = (x: Reservation): boolean => x.state === 'ACTIVE' && Date.parse(x.expiresAt) > now;
    if ([...this.reservations.values()].some((x) => live(x) && x.slug === r.slug)) return 'SLUG_RESERVED';
    if ([...this.reservations.values()].some((x) => live(x) && x.siteRef === r.siteRef && x.purpose === r.purpose)) return 'SITE_HAS_RESERVATION';
    this.reservations.set(r.reservationId, structuredClone(r));
    return 'OK';
  }
  async getReservation(id: string): Promise<Reservation | null> { const r = this.reservations.get(id); return r ? structuredClone(r) : null; }
  async updateReservation(r: Reservation, expectedVersion: number): Promise<'OK' | 'CONFLICT'> {
    const cur = this.reservations.get(r.reservationId);
    if (!cur || cur.version !== expectedVersion) return 'CONFLICT';
    this.reservations.set(r.reservationId, structuredClone({ ...r, version: expectedVersion + 1 }));
    return 'OK';
  }
  async activeReservationForSlug(slug: string, now: number): Promise<Reservation | null> {
    const r = [...this.reservations.values()].find((x) => x.slug === slug && x.state === 'ACTIVE' && Date.parse(x.expiresAt) > now);
    return r ? structuredClone(r) : null;
  }
  async getQuarantine(slug: string): Promise<SlugQuarantine | null> { const q = this.quarantine.get(slug); return q ? { ...q } : null; }
  async putQuarantine(q: SlugQuarantine): Promise<void> { this.quarantine.set(q.slug, { ...q }); }
}
