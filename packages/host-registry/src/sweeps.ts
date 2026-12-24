import { SERVING_STATES } from './contract.js';
import type { HostRegistry, HostRegistryDeps } from './registry.js';
import type { BindingRecord } from './types.js';

export interface SweepReport {
  releasesFinished: string[];
  releasesPending: string[];
  aliasesReleased: string[];
  proofsExpired: string[];
  drift: Record<string, string>;
  certRenewals: string[];
  certAlarms: { host: string; daysLeft: number }[];
  certExpired: string[];
  includedRepaired: string[];
  /** DNS records in OUR zones that point at the edge but belong to no live binding: deleted. */
  danglingRecordsRemoved: string[];
  /** Edge mappings for hosts nobody holds: detached. */
  danglingEdgeHostsRemoved: string[];
  /** A provider's own zone still points at our edge after the host was released. We cannot edit it: the edge no longer serves the host, and the owner is notified. */
  danglingExternal: string[];
  anomalies: string[];
}

const DAY = 24 * 3_600_000;
const ALARMS = [30, 14, 7];

/**
 * Periodic lifecycle jobs. Safe to run from several processes (every step is a CAS or idempotent). They are what makes release and expiry safe even
 * when a request failed half way: the sweep, not the caller, is the safety net.
 */
export class RegistrySweeper {
  constructor(private readonly reg: HostRegistry, private readonly d: HostRegistryDeps) {}

  async run(): Promise<SweepReport> {
    const now = this.d.clock.now();
    const rep: SweepReport = { releasesFinished: [], releasesPending: [], aliasesReleased: [], proofsExpired: [], drift: {}, certRenewals: [], certAlarms: [], certExpired: [], includedRepaired: [], danglingRecordsRemoved: [], danglingEdgeHostsRemoved: [], danglingExternal: [], anomalies: [] };
    const guard = async (host: string, fn: () => Promise<void>): Promise<void> => { try { await fn(); } catch (e) { rep.anomalies.push(`${host}: ${e instanceof Error ? e.message.slice(0, 100) : 'error'}`); } };

    for (const b of await this.d.repo.listHolding()) {
      await guard(b.host, async () => {
        if (b.releaseRequestedAt) {
          const r = await this.reg.releaseBinding(b.bindingId, 'system:sweeper');
          (r.complete ? rep.releasesFinished : rep.releasesPending).push(b.host);
          return;
        }
        if (b.origin === 'INCLUDED' && b.state === 'REQUESTED') { await this.reg.repairIncluded(b.bindingId); rep.includedRepaired.push(b.host); return; }
        if (b.aliasUntil && Date.parse(b.aliasUntil) <= now) { await this.reg.releaseBinding(b.bindingId, 'system:sweeper'); rep.aliasesReleased.push(b.host); return; }
        if (b.state === 'PENDING_PROOF' && b.challenge && Date.parse(b.challenge.expiresAt) <= now) { await this.reg.checkProof(b.bindingId); rep.proofsExpired.push(b.host); return; }
        if (b.origin === 'CUSTOM' && SERVING_STATES.includes(b.state)) {
          const r = await this.reg.recheckActive(b.bindingId);
          if (r !== 'OK' && r !== 'SKIPPED') rep.drift[b.host] = r;
          await this.certificate(b, now, rep);
        }
      });
    }
    await guard('dangling', () => this.dangling(rep));
    this.d.metrics.gauge('registry_custom_hosts_degraded', Object.values(rep.drift).filter((v) => v === 'DEGRADED').length);
    if (rep.anomalies.length > 0) this.d.metrics.inc('registry_sweep_anomalies_total', {}, rep.anomalies.length);
    await this.d.audit.append({ actor: 'system:sweeper', action: 'SWEPT', detail: { released: rep.releasesFinished.length, pending: rep.releasesPending.length, dangling: rep.danglingRecordsRemoved.length + rep.danglingEdgeHostsRemoved.length, anomalies: rep.anomalies.length } });
    return rep;
  }

  /** Renew at 30 days, alarm at 30/14/7 (each once), and take an EXPIRED certificate out of service rather than serve a broken one. */
  private async certificate(b: BindingRecord, now: number, rep: SweepReport): Promise<void> {
    const { certRef, notAfter } = b.cert;
    if (!certRef || !notAfter) return;
    const left = Date.parse(notAfter) - now;
    if (left <= 0) {
      await this.reg.suspend(b.bindingId, 'system:sweeper');
      rep.certExpired.push(b.host);
      return;
    }
    if (left < this.d.config.certRenewBeforeMs) {
      await this.d.certs.renew(certRef, `renew:${b.bindingId}:${notAfter}`);
      rep.certRenewals.push(b.host);
      const s = await this.d.certs.status(certRef).catch(() => null);
      if (s?.state === 'ISSUED' && s.notAfter && Date.parse(s.notAfter) > Date.parse(notAfter)) await this.reg.recordRenewal(b.bindingId, s.notAfter);
    }
    const days = Math.ceil(left / DAY);
    const threshold = ALARMS.filter((t) => days <= t).at(-1);
    if (threshold !== undefined && (b.cert.alarmedAtDays === null || threshold < b.cert.alarmedAtDays)) {
      await this.reg.recordAlarm(b.bindingId, threshold);
      rep.certAlarms.push({ host: b.host, daysLeft: days });
      this.d.metrics.inc('registry_cert_expiring_total', { days: String(threshold) });
      await this.d.events.emit({ eventId: `${b.host}:cert-expiring:${threshold}`, type: 'certificate.expiring', siteRef: b.siteRef, at: new Date(now).toISOString(), data: { host: b.host, daysLeft: days } }).catch(() => undefined);
    }
  }

  /**
   * Dangling checks. (a) Records in the zones WE operate that point at the edge for a host no live binding owns are removed. (b) Edge mappings for
   * hosts nobody holds are detached. (c) For released custom hosts, the provider's own zone may still point at us: we cannot edit it, but we verify the
   * edge no longer serves the host and report it so the owner is told to remove the record.
   */
  private async dangling(rep: SweepReport): Promise<void> {
    const holding = await this.d.repo.listHolding();
    const held = new Set(holding.map((b) => b.host));
    const zone = this.d.config.region.includedZone;
    const target = this.d.config.region.dnsTarget;
    for (const r of await this.d.dns.list(zone)) {
      const ours = r.type === 'CNAME' && r.value.toLowerCase() === target && r.name.endsWith(`.${zone}`) && r.name.slice(0, -zone.length - 1).split('.').length === 1;
      if (ours && !held.has(r.name)) { await this.d.dns.remove(r.name, r.type); rep.danglingRecordsRemoved.push(r.name); this.d.metrics.inc('registry_dangling_removed_total'); }
    }
    for (const h of await this.d.cdn.attachedHosts()) {
      if (!held.has(h)) { await this.d.cdn.detachHost(h); rep.danglingEdgeHostsRemoved.push(h); this.d.metrics.inc('registry_dangling_removed_total'); }
    }
    const released = new Map<string, BindingRecord>();
    for (const b of await this.releasedCustom()) if (!held.has(b.host)) released.set(b.host, b);
    for (const [host, b] of released) {
      let cname: string[] | 'NXDOMAIN';
      try { cname = await this.d.resolver.cname(host); } catch { continue; }
      if (cname !== 'NXDOMAIN' && cname.map((c) => c.toLowerCase().replace(/\.$/, '')).includes(target)) {
        rep.danglingExternal.push(host);
        this.d.metrics.inc('registry_dangling_external_total');
        await this.d.events.emit({ eventId: `${host}:dangling-external:${this.d.clock.now()}`, type: 'host.dangling_external', siteRef: b.siteRef, at: new Date(this.d.clock.now()).toISOString(), data: { host } }).catch(() => undefined);
      }
    }
  }
  private async releasedCustom(): Promise<BindingRecord[]> {
    return (await this.d.repo.listDetached()).filter((b) => b.origin === 'CUSTOM');
  }
}
