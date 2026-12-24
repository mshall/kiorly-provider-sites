import { describe, expect, it } from 'vitest';
import { AdapterError, RegionRegistry, MemoryCdn, MemoryCertificates, MemoryDns, MemorySecrets } from '@kiorly/provider-sites-cloud-adapters';
import { HostRegistry, RegistryError } from './registry.js';
import { makeRegistryWorld, REGION, SECRET, type RegistryWorld } from './testkit.js';
import { challengeName, proofValue, verifyProof } from './challenge.js';

const SITE = 'pub_site0000a1';
const OTHER = 'pub_site0000b2';
const DAY = 86_400_000;
const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'OK', (e: unknown) => (e instanceof RegistryError ? e.code : `other:${String(e)}`));

async function register(w: RegistryWorld, siteRef = SITE, slug = 'sample-clinic'): Promise<{ host: string; bindingId: string }> {
  const r = await w.registry.reserve({ siteRef, slug, purpose: 'INITIAL', idempotencyKey: `k-${slug}` });
  return w.registry.register({ siteRef, tenantRef: `t-${siteRef}`, market: 'EG', reservationId: r.reservationId });
}

describe('availability and reservation', () => {
  it('reports each state without revealing the holder', async () => {
    const w = makeRegistryWorld();
    expect((await w.registry.checkAvailability(SITE, 'sample-clinic')).state).toBe('AVAILABLE');
    expect((await w.registry.checkAvailability(SITE, 'admin')).state).toBe('RESERVED_NAME');
    expect((await w.registry.checkAvailability(SITE, 'ab')).state).toBe('INVALID');
    await register(w);
    expect((await w.registry.checkAvailability(SITE, 'sample-clinic')).state).toBe('YOURS');
    const other = await w.registry.checkAvailability(OTHER, 'sample-clinic');
    expect(other.state).toBe('TAKEN');
    expect(other.suggestions).toEqual(['sample-clinic-2', 'sample-clinic-3', 'sample-clinic-4']);
    expect(JSON.stringify(other)).not.toContain(SITE);
  });

  it('a temporary reservation blocks others, is idempotent for the owner, and expires on the server clock', async () => {
    const w = makeRegistryWorld();
    const a = await w.registry.reserve({ siteRef: SITE, slug: 'my-name', purpose: 'INITIAL', idempotencyKey: 'k1' });
    expect((await w.registry.reserve({ siteRef: SITE, slug: 'my-name', purpose: 'INITIAL', idempotencyKey: 'k1' })).reservationId).toBe(a.reservationId);
    expect((await w.registry.checkAvailability(OTHER, 'my-name')).state).toBe('TEMPORARILY_HELD');
    expect(await code(w.registry.reserve({ siteRef: OTHER, slug: 'my-name', purpose: 'INITIAL', idempotencyKey: 'k2' }))).toBe('NAME_HELD');
    w.clock.advance(25 * 3_600_000);
    expect((await w.registry.checkAvailability(OTHER, 'my-name')).state).toBe('AVAILABLE');
    expect(await code(w.registry.register({ siteRef: SITE, tenantRef: 't', market: 'EG', reservationId: a.reservationId }))).toBe('RESERVATION_EXPIRED');
  });

  it('extends at most twice and never beyond 72 hours from creation', async () => {
    const w = makeRegistryWorld();
    const a = await w.registry.reserve({ siteRef: SITE, slug: 'my-name', purpose: 'INITIAL', idempotencyKey: 'k1' });
    const e1 = await w.registry.extendReservation(a.reservationId);
    const e2 = await w.registry.extendReservation(a.reservationId);
    expect(Date.parse(e2.expiresAt) - Date.parse(a.createdAt)).toBe(72 * 3_600_000);
    expect(e1.extensions).toBe(1);
    expect(await code(w.registry.extendReservation(a.reservationId))).toBe('RESERVATION_INVALID');
  });

  it('choosing another name releases the previous hold of the same purpose', async () => {
    const w = makeRegistryWorld();
    await w.registry.reserve({ siteRef: SITE, slug: 'first-name', purpose: 'INITIAL', idempotencyKey: 'k1' });
    await w.registry.reserve({ siteRef: SITE, slug: 'second-name', purpose: 'INITIAL', idempotencyKey: 'k2' });
    expect((await w.registry.checkAvailability(OTHER, 'first-name')).state).toBe('AVAILABLE');
    expect((await w.registry.checkAvailability(OTHER, 'second-name')).state).toBe('TEMPORARILY_HELD');
  });

  it('refuses reserved, invalid and taken names', async () => {
    const w = makeRegistryWorld(); await register(w);
    expect(await code(w.registry.reserve({ siteRef: OTHER, slug: 'admin', purpose: 'INITIAL', idempotencyKey: 'k' }))).toBe('RESERVED_NAME');
    expect(await code(w.registry.reserve({ siteRef: OTHER, slug: 'sample-clinic', purpose: 'INITIAL', idempotencyKey: 'k' }))).toBe('HOST_TAKEN');
    expect(await code(w.registry.reserve({ siteRef: OTHER, slug: 'kiorly-health', purpose: 'INITIAL', idempotencyKey: 'k' }))).toBe('RESERVED_NAME');
  });
});

describe('register, rename, release, unpublish (Kiorly subdomain)', () => {
  it('register brings up DNS and the edge, then ACTIVE; the directory exposes the primary and its epoch', async () => {
    const w = makeRegistryWorld();
    const r = await register(w);
    expect(r.host).toBe('sample-clinic.sites.example.com');
    expect(w.dns.managedRecords()).toEqual([{ name: r.host, type: 'CNAME', value: REGION.dnsTarget, ttl: 300 }]);
    expect(await w.cdn.attachedHosts()).toEqual([r.host]);
    expect(await w.registry.primary(SITE)).toEqual({ host: r.host, bindingEpoch: 1 });
    expect(w.events.types()).toEqual(['host.registered']);
    expect(w.audit.verifyChain()).toBe(true);
  });

  it('a second site cannot take a held name even by racing (atomic claim)', async () => {
    const w = makeRegistryWorld();
    const results = await Promise.all([register(w, SITE, 'race-name'), register(w, OTHER, 'race-name')].map((p) => p.then(() => 'OK', (e: RegistryError) => e.code)));
    expect(results.filter((x) => x === 'OK')).toHaveLength(1);
    expect(results.filter((x) => x !== 'OK')).toHaveLength(1);
  });

  it('a failure between claim and ACTIVE leaves the host held and NOT serving; repair completes it', async () => {
    const w = makeRegistryWorld();
    const r = await w.registry.reserve({ siteRef: SITE, slug: 'half-done', purpose: 'INITIAL', idempotencyKey: 'k' });
    w.cdn.faults.failNext('cdn.attachHost');
    await expect(w.registry.register({ siteRef: SITE, tenantRef: 't', market: 'EG', reservationId: r.reservationId })).rejects.toBeInstanceOf(AdapterError);
    expect(await w.registry.primary(SITE)).toBeNull();
    expect((await w.repo.holdingByHost('half-done.sites.example.com'))?.state).toBe('REQUESTED');
    const rep = await w.sweeper.run();
    expect(rep.includedRepaired).toEqual(['half-done.sites.example.com']);
    expect(await w.registry.primary(SITE)).not.toBeNull();
  });

  it('rename: new host first, switch, old host keeps answering as an alias, quarantined, released after the redirect period', async () => {
    const w = makeRegistryWorld();
    const first = await register(w, SITE, 'old-name');
    const rsv = await w.registry.reserve({ siteRef: SITE, slug: 'new-name', purpose: 'RENAME', idempotencyKey: 'rn' });
    const out = await w.registry.rename({ siteRef: SITE, tenantRef: 't', market: 'EG', reservationId: rsv.reservationId });
    expect(out.host).toBe('new-name.sites.example.com');
    expect(await w.registry.primary(SITE)).toMatchObject({ host: out.host });
    expect(await w.registry.allHosts(SITE)).toEqual(expect.arrayContaining([first.host, out.host]));
    expect(await w.cdn.attachedHosts()).toEqual([out.host, first.host].sort());
    expect((await w.registry.checkAvailability(OTHER, 'old-name')).state).toBe('TAKEN');
    w.clock.advance(31 * DAY);
    const rep = await w.sweeper.run();
    expect(rep.aliasesReleased).toEqual([first.host]);
    expect(await w.cdn.attachedHosts()).toEqual([out.host]);
    expect(w.deleted).toContain(first.host);
    expect(w.dns.managedRecords().map((r) => r.name)).toEqual([out.host]);
    // 90 day quarantine for everyone else, but the previous holder may take it back
    expect((await w.registry.checkAvailability(OTHER, 'old-name')).state).toBe('TEMPORARILY_HELD');
    expect((await w.registry.checkAvailability(SITE, 'old-name')).state).toBe('HELD_BY_YOU');
    w.clock.advance(61 * DAY);
    expect((await w.registry.checkAvailability(OTHER, 'old-name')).state).toBe('AVAILABLE');
  });

  it('a failed rename changes nothing for the old name', async () => {
    const w = makeRegistryWorld();
    const first = await register(w, SITE, 'old-name');
    const rsv = await w.registry.reserve({ siteRef: SITE, slug: 'new-name', purpose: 'RENAME', idempotencyKey: 'rn' });
    w.dns.faults.failNext('dns.upsert');
    await expect(w.registry.rename({ siteRef: SITE, tenantRef: 't', market: 'EG', reservationId: rsv.reservationId })).rejects.toBeInstanceOf(AdapterError);
    expect(await w.registry.primary(SITE)).toMatchObject({ host: first.host });
  });

  it('release removes every residue, then frees the host; a new claimant gets a HIGHER epoch', async () => {
    const w = makeRegistryWorld();
    const r = await register(w);
    const res = await w.registry.releaseSite(SITE, 'tenant:t1');
    expect(res).toEqual({ complete: true, pending: [] });
    expect(w.dns.managedRecords()).toEqual([]);
    expect(await w.cdn.attachedHosts()).toEqual([]);
    expect(w.deleted).toEqual([r.host]);
    expect(w.cdn.purges.at(-1)?.tags).toContain(`host:${r.host}`);
    expect(await w.registry.primary(SITE)).toBeNull();
    expect(w.events.types()).toContain('host.released');
    w.clock.advance(91 * DAY);
    const again = await register(w, OTHER, 'sample-clinic');
    expect((await w.repo.holdingByHost(again.host))?.epoch).toBe(2);
  });

  it('a released name is held for 90 days against everyone else (no immediate re-registration)', async () => {
    const w = makeRegistryWorld();
    await register(w); await w.registry.releaseSite(SITE, 'tenant:t1');
    const r = await w.registry.reserve({ siteRef: OTHER, slug: 'sample-clinic', purpose: 'INITIAL', idempotencyKey: 'k' }).then(() => 'reserved', (e: RegistryError) => e.code);
    expect(r).toBe('NAME_HELD');
  });

  it('TAKEOVER PREVENTION: if any residue cannot be removed the host stays HELD and unserved, and nobody can claim it', async () => {
    const w = makeRegistryWorld();
    const r = await register(w);
    w.dns.faults.failAlways('dns.remove');
    const res = await w.registry.releaseSite(SITE, 'tenant:t1');
    expect(res.complete).toBe(false);
    expect(res.pending[0]).toContain('dns');
    const held = await w.repo.holdingByHost(r.host);
    expect(held?.state).toBe('SUSPENDED');
    expect(w.tombstones.at(-1)?.state).toBe('UNPUBLISHED'); // not served while release is incomplete
    expect(await code(w.registry.connectCustomHost({ siteRef: OTHER, tenantRef: 'x', market: 'EG', host: r.host }))).toBe('INVALID_HOST'); // platform zone
    const claim = await w.repo.claimBinding({ ...(held as NonNullable<typeof held>), bindingId: 'other', siteRef: OTHER });
    expect(claim).toBe('HOST_TAKEN');
    w.dns.faults.clear();
    const rep = await w.sweeper.run();
    expect(rep.releasesFinished).toEqual([r.host]);
    expect(await w.repo.holdingByHost(r.host)).toBeNull();
  });

  it('release verifies instead of assuming: a record that survives the delete blocks the release', async () => {
    const w = makeRegistryWorld();
    const r = await register(w);
    const realRemove = w.dns.remove.bind(w.dns);
    w.dns.remove = async () => 'REMOVED' as const; // claims success but removes nothing
    const res = await w.registry.releaseSite(SITE, 'tenant:t1');
    expect(res.pending).toContain(`${r.host}:dns-verify`);
    expect((await w.repo.holdingByHost(r.host))?.state).toBe('SUSPENDED');
    w.dns.remove = realRemove;
    expect((await w.sweeper.run()).releasesFinished).toEqual([r.host]);
  });

  it('unpublish keeps the name and binding but stops serving', async () => {
    const w = makeRegistryWorld(); const r = await register(w);
    await w.registry.unpublish(SITE, 'tenant:t1');
    expect(w.tombstones.at(-1)).toEqual({ hosts: [r.host], state: 'UNPUBLISHED' });
    expect((await w.repo.holdingByHost(r.host))?.state).toBe('ACTIVE');
    expect(w.cdn.purges.at(-1)?.tags).toContain(`site:${SITE}`);
    await w.registry.unpublish(SITE, 'tenant:t1'); // idempotent
  });
});

describe('region and data residency', () => {
  it('refuses a tenant whose market belongs to another region', async () => {
    const regions = new RegionRegistry()
      .register(REGION, { dns: new MemoryDns(), resolver: new MemoryDns(), cdn: new MemoryCdn(), certificates: new MemoryCertificates(), secrets: new MemorySecrets() })
      .register({ ...REGION, region: 'test-region-b', markets: ['AE'], includedZone: 'sites.example.net' }, { dns: new MemoryDns(), resolver: new MemoryDns(), cdn: new MemoryCdn(), certificates: new MemoryCertificates(), secrets: new MemorySecrets() });
    const w = makeRegistryWorld();
    const reg = new HostRegistry({ ...w.deps, regions });
    const r = await reg.reserve({ siteRef: SITE, slug: 'sample-clinic', purpose: 'INITIAL', idempotencyKey: 'k' });
    expect(await code(reg.register({ siteRef: SITE, tenantRef: 't', market: 'AE', reservationId: r.reservationId }))).toBe('REGION_MISMATCH');
    expect(await code(reg.register({ siteRef: SITE, tenantRef: 't', market: 'EG', reservationId: r.reservationId }))).toBe('OK');
    expect(() => regions.regionOf('XX')).toThrow(/no region/);
    expect(() => regions.assertSameRegion('EG', 'AE')).toThrow(/different regions/);
  });
  it('a market cannot belong to two regions', () => {
    const a = { dns: new MemoryDns(), resolver: new MemoryDns(), cdn: new MemoryCdn(), certificates: new MemoryCertificates(), secrets: new MemorySecrets() };
    expect(() => new RegionRegistry().register(REGION, a).register({ ...REGION, region: 'other' }, a)).toThrow(/already belongs/);
  });
});

describe('ownership proof (DNS TXT challenge)', () => {
  const base = { operation: 'CONNECT', env: 'test', siteRef: SITE, host: 'clinic.example.org', epoch: 1, nonce: 'n1', expiresAt: '2026-12-29T09:00:00.000Z' } as const;
  it('verifies only the exact tuple it was issued for', async () => {
    const s = new MemorySecrets(); s.set(SECRET, 'current');
    const v = await proofValue(s, SECRET, base);
    expect(await verifyProof(s, SECRET, base, [v])).toBe(true);
    for (const tweak of [{ siteRef: OTHER }, { host: 'other.example.org' }, { epoch: 2 }, { nonce: 'n2' }, { env: 'prod' }, { operation: 'TRANSFER' }, { expiresAt: '2026-12-30T09:00:00.000Z' }] as const) {
      expect(await verifyProof(s, SECRET, { ...base, ...tweak } as never, [v])).toBe(false);
    }
    expect(await verifyProof(s, SECRET, base, ['kiorly-verify=AAAA', 'garbage'])).toBe(false);
  });
  it('survives secret rotation (previous version still verifies) and issues with the newest', async () => {
    const s = new MemorySecrets(); s.set(SECRET, 'old');
    const old = await proofValue(s, SECRET, base);
    s.set(SECRET, 'new', 'old');
    expect(await verifyProof(s, SECRET, base, [old])).toBe(true);
    expect(await proofValue(s, SECRET, base)).not.toBe(old);
    s.set(SECRET, 'newer', 'new'); // old rotated out
    expect(await verifyProof(s, SECRET, base, [old])).toBe(false);
  });
  it('a secret read failure is an error, never "valid"', async () => {
    const s = new MemorySecrets(); s.set(SECRET, 'x'); const v = await proofValue(s, SECRET, base);
    s.faults.failAlways('secrets.get');
    await expect(verifyProof(s, SECRET, base, [v])).rejects.toBeInstanceOf(AdapterError);
  });
});

async function connect(w: RegistryWorld, host = 'clinic.example.org', siteRef = SITE) {
  const i = await w.registry.connectCustomHost({ siteRef, tenantRef: `t-${siteRef}`, market: 'EG', host });
  return i;
}
/** Provider adds the TXT record and the routing CNAME, the platform checks, the CA issues, then activation. */
async function bringUp(w: RegistryWorld, host = 'clinic.example.org', siteRef = SITE) {
  const i = await connect(w, host, siteRef);
  w.dns.setExternal(i.txt.name, 'TXT', [i.txt.value]);
  expect((await w.registry.checkProof(i.bindingId)).status).toBe('VERIFIED');
  w.dns.setExternal(host, 'CNAME', [REGION.dnsTarget]);
  expect((await w.registry.checkRouting(i.bindingId)).status).toBe('OK');
  const b = await w.repo.getBinding(i.bindingId);
  w.certs.issue(b!.cert.certRef!, new Date(w.clock.now() + 90 * DAY).toISOString());
  expect((await w.registry.pollCertificate(i.bindingId)).status).toBe('ISSUED');
  w.cdn.probeAnswer = { status: 404, cacheStatus: 'MISS' };
  return { ...i, active: await w.registry.activate(i.bindingId, 'tenant:t1') };
}

describe('custom domain lifecycle', () => {
  it('connect -> proof -> routing -> certificate -> activate', async () => {
    const w = makeRegistryWorld();
    const i = await connect(w);
    expect(i.txt.name).toBe(challengeName('clinic.example.org'));
    expect(i.txt.value).toMatch(/^kiorly-verify=[A-Za-z0-9_-]{43}$/);
    expect(i.routing).toEqual({ type: 'CNAME', name: 'clinic.example.org', target: REGION.dnsTarget });
    expect((await w.repo.getBinding(i.bindingId))?.state).toBe('PENDING_PROOF');
    const up = await bringUp(makeRegistryWorld());
    expect(up.active.state).toBe('ACTIVE');
  });

  it('proof not found backs off exponentially and is rate limited; a resolver outage does not count against the provider', async () => {
    const w = makeRegistryWorld(); const i = await connect(w);
    const a = await w.registry.checkProof(i.bindingId);
    expect(a.status).toBe('NOT_FOUND');
    expect((await w.registry.checkProof(i.bindingId)).status).toBe('WAIT');
    w.clock.advance(61_000);
    w.dns.faults.failNext('dns.txt');
    expect((await w.registry.checkProof(i.bindingId)).status).toBe('UNAVAILABLE');
    expect((await w.repo.getBinding(i.bindingId))?.retryCount).toBe(1);
    expect((await w.registry.checkProof(i.bindingId)).status).toBe('NOT_FOUND');
    expect((await w.repo.getBinding(i.bindingId))?.retryCount).toBe(2);
  });

  it('an expired challenge returns the host to REQUESTED; routing alone never proves ownership', async () => {
    const w = makeRegistryWorld(); const i = await connect(w);
    w.dns.setExternal('clinic.example.org', 'CNAME', [REGION.dnsTarget]); // routing set up, but no proof
    expect((await w.registry.checkProof(i.bindingId)).status).toBe('NOT_FOUND');
    await expect(w.registry.checkRouting(i.bindingId)).rejects.toThrow(/not waiting for routing/);
    w.clock.advance(73 * 3_600_000);
    expect((await w.registry.checkProof(i.bindingId)).status).toBe('EXPIRED');
    expect((await w.repo.getBinding(i.bindingId))?.state).toBe('REQUESTED');
  });

  it('REPLAY: a proof issued for another site, another claim or another host does not verify', async () => {
    const w = makeRegistryWorld();
    const a = await connect(w, 'clinic.example.org', SITE);
    // attacker (another tenant) tries to claim a different host using the first tenant's TXT value
    const b = await w.registry.connectCustomHost({ siteRef: OTHER, tenantRef: 'attacker', market: 'EG', host: 'other.example.org' });
    w.dns.setExternal(b.txt.name, 'TXT', [a.txt.value]);
    expect((await w.registry.checkProof(b.bindingId)).status).toBe('NOT_FOUND');
  });

  it('a held host cannot be connected by anyone else (cross-tenant uniqueness) in any non-detached state', async () => {
    const w = makeRegistryWorld(); await connect(w);
    expect(await code(w.registry.connectCustomHost({ siteRef: OTHER, tenantRef: 'x', market: 'EG', host: 'CLINIC.example.org' }))).toBe('HOST_TAKEN');
  });

  it('SUBDOMAIN TAKEOVER: after release the next claimant has a new epoch, and the previous owner\'s TXT value cannot prove the new claim', async () => {
    const w = makeRegistryWorld();
    const first = await bringUp(w);
    const oldTxt = first.txt;
    expect((await w.registry.releaseBinding(first.bindingId, 'tenant:t1')).complete).toBe(true);
    const next = await w.registry.connectCustomHost({ siteRef: OTHER, tenantRef: 'new-owner', market: 'EG', host: 'clinic.example.org' });
    expect((await w.repo.getBinding(next.bindingId))?.epoch).toBe(2);
    w.dns.clearExternal(oldTxt.name); w.dns.setExternal(oldTxt.name, 'TXT', [oldTxt.value]); // the stale record is still in the old owner's zone
    expect((await w.registry.checkProof(next.bindingId)).status).toBe('NOT_FOUND');
  });

  it('routing to the wrong target is reported with what was observed; routing gives up after the retry bound', async () => {
    const w = makeRegistryWorld({ maxRoutingRetries: 2 }); const i = await connect(w);
    w.dns.setExternal(i.txt.name, 'TXT', [i.txt.value]); await w.registry.checkProof(i.bindingId);
    w.dns.setExternal('clinic.example.org', 'CNAME', ['elsewhere.example.net']);
    const r1 = await w.registry.checkRouting(i.bindingId);
    expect(r1).toMatchObject({ status: 'WRONG', observed: ['elsewhere.example.net'] });
    w.clock.advance(DAY);
    expect((await w.registry.checkRouting(i.bindingId)).status).toBe('GAVE_UP');
  });

  it('the certificate request is idempotent per binding and epoch (a retry never creates a second one)', async () => {
    const w = makeRegistryWorld(); const i = await connect(w);
    w.dns.setExternal(i.txt.name, 'TXT', [i.txt.value]); await w.registry.checkProof(i.bindingId);
    w.dns.setExternal('clinic.example.org', 'CNAME', [REGION.dnsTarget]);
    w.certs.faults.failNext('cert.request');
    await expect(w.registry.checkRouting(i.bindingId)).rejects.toBeInstanceOf(AdapterError);
    expect((await w.repo.getBinding(i.bindingId))?.state).toBe('PENDING_ROUTING');
    await w.registry.checkRouting(i.bindingId);
    expect(w.certs.all()).toHaveLength(1);
  });

  it('activation guards: stale proof, missing entitlement, expired or failed certificate, TLS probe failure', async () => {
    const mk = async () => { const w = makeRegistryWorld(); const i = await connect(w); w.dns.setExternal(i.txt.name, 'TXT', [i.txt.value]); await w.registry.checkProof(i.bindingId); w.dns.setExternal('clinic.example.org', 'CNAME', [REGION.dnsTarget]); await w.registry.checkRouting(i.bindingId); const b = await w.repo.getBinding(i.bindingId); w.certs.issue(b!.cert.certRef!, new Date(w.clock.now() + 90 * DAY).toISOString()); await w.registry.pollCertificate(i.bindingId); return { w, id: i.bindingId }; };
    const why = async (p: Promise<unknown>): Promise<string | undefined> => p.then(() => undefined, (e: RegistryError) => e.detail);
    { const { w, id } = await mk(); w.clock.advance(25 * 3_600_000); expect(await why(w.registry.activate(id, 'a'))).toBe('PROOF_STALE'); }
    { const { w, id } = await mk(); w.ent.allowed = false; expect(await why(w.registry.activate(id, 'a'))).toBe('ENTITLEMENT_REQUIRED'); }
    { const { w, id } = await mk(); w.cdn.probeAnswer = { status: 503, cacheStatus: 'BYPASS' }; expect(await why(w.registry.activate(id, 'a'))).toBe('TLS_PROBE_FAILED'); expect(await w.cdn.attachedHosts()).toEqual([]); }
    { const w = makeRegistryWorld(); const i = await connect(w); expect(await why(w.registry.activate(i.bindingId, 'a'))).toBe('NOT_READY'); }
  });

  it('a certificate failure is recorded and visible, and the host stays out of service', async () => {
    const w = makeRegistryWorld(); const i = await connect(w);
    w.dns.setExternal(i.txt.name, 'TXT', [i.txt.value]); await w.registry.checkProof(i.bindingId);
    w.dns.setExternal('clinic.example.org', 'CNAME', [REGION.dnsTarget]); await w.registry.checkRouting(i.bindingId);
    const b = await w.repo.getBinding(i.bindingId); w.certs.fail(b!.cert.certRef!, 'VALIDATION_FAILED');
    expect(await w.registry.pollCertificate(i.bindingId)).toEqual({ status: 'FAILED', failure: 'VALIDATION_FAILED' });
    expect((await w.repo.getBinding(i.bindingId))?.state).toBe('TLS_PENDING');
  });

  it('entitlement gates connecting: not allowed, and over the limit', async () => {
    const w = makeRegistryWorld(); w.ent.allowed = false;
    expect(await code(connect(w))).toBe('ENTITLEMENT_REQUIRED');
    w.ent.allowed = true; w.ent.maxCustomHosts = 1;
    await connect(w);
    expect(await code(connect(w, 'second.example.org'))).toBe('ENTITLEMENT_REQUIRED');
  });

  it('drift: ACTIVE -> DEGRADED (still serves, flagged) -> RECOVERED; past the timeout -> SUSPENDED and tombstoned', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    expect(await w.registry.recheckActive(up.bindingId)).toBe('OK');
    w.dns.setExternal('clinic.example.org', 'CNAME', ['moved.example.net']);
    expect(await w.registry.recheckActive(up.bindingId)).toBe('DEGRADED');
    expect((await w.repo.getBinding(up.bindingId))?.state).toBe('DEGRADED');
    w.dns.setExternal('clinic.example.org', 'CNAME', [REGION.dnsTarget]);
    expect(await w.registry.recheckActive(up.bindingId)).toBe('RECOVERED');
    w.dns.setExternal('clinic.example.org', 'CNAME', ['moved.example.net']);
    await w.registry.recheckActive(up.bindingId);
    w.clock.advance(8 * DAY);
    expect(await w.registry.recheckActive(up.bindingId)).toBe('SUSPENDED');
    expect(w.tombstones.at(-1)).toEqual({ hosts: ['clinic.example.org'], state: 'SUSPENDED' });
    expect(await code(w.registry.activate(up.bindingId, 'a'))).toBe('ACTIVATION_REFUSED');
  });

  it('a resolver failure during a drift check changes nothing', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    w.dns.faults.failNext('dns.cname');
    expect(await w.registry.recheckActive(up.bindingId)).toBe('SKIPPED');
    expect((await w.repo.getBinding(up.bindingId))?.state).toBe('ACTIVE');
  });

  it('resume restarts from a fresh challenge (never straight to ACTIVE)', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    await w.registry.suspend(up.bindingId, 'ops:o1');
    const again = await w.registry.resume(up.bindingId, 'ops:o1');
    expect((await w.repo.getBinding(up.bindingId))?.state).toBe('PENDING_PROOF');
    expect(again.txt.value).not.toBe(up.txt.value); // new nonce
  });

  it('release of a custom host deletes the certificate and the edge mapping', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    expect((await w.registry.releaseBinding(up.bindingId, 'tenant:t1')).complete).toBe(true);
    expect(w.certs.all()[0]?.state).toBe('DELETED');
    expect(await w.cdn.attachedHosts()).toEqual([]);
    expect(w.deleted).toContain('clinic.example.org');
  });
});

describe('certificate lifecycle sweeps', () => {
  it('renews inside 30 days, raises each expiry alarm once (30, 14, 7), and takes an expired certificate out of service', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    const cert = (await w.repo.getBinding(up.bindingId))!.cert;
    w.clock.advance(61 * DAY); // 29 days left of 90
    let rep = await w.sweeper.run();
    expect(rep.certRenewals).toEqual(['clinic.example.org']);
    expect(rep.certAlarms).toEqual([{ host: 'clinic.example.org', daysLeft: 29 }]);
    rep = await w.sweeper.run();
    expect(rep.certAlarms).toEqual([]); // same threshold does not repeat
    w.certs.issue(cert.certRef!, new Date(w.clock.now() + 14 * DAY - 1000).toISOString()); // renewal did not extend: 14 days left
    const b = await w.repo.getBinding(up.bindingId);
    await w.registry.recordRenewal(b!.bindingId, new Date(w.clock.now() + 14 * DAY - 1000).toISOString());
    expect((await w.sweeper.run()).certAlarms[0]?.daysLeft).toBe(14);
    w.clock.advance(15 * DAY);
    rep = await w.sweeper.run();
    expect(rep.certExpired).toEqual(['clinic.example.org']);
    expect((await w.repo.getBinding(up.bindingId))?.state).toBe('SUSPENDED');
    expect(w.tombstones.at(-1)?.state).toBe('SUSPENDED');
    expect(w.metrics.counter('registry_cert_expiring_total', { days: '30' })).toBe(1);
  });

  it('a successful renewal moves notAfter forward and re-arms the alarms', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    const cert = (await w.repo.getBinding(up.bindingId))!.cert;
    w.clock.advance(61 * DAY);
    w.certs.faults.onNext('cert.status', () => w.certs.issue(cert.certRef!, new Date(w.clock.now() + 90 * DAY).toISOString()));
    await w.sweeper.run();
    const b = await w.repo.getBinding(up.bindingId);
    expect(Date.parse(b!.cert.notAfter!)).toBeGreaterThan(w.clock.now() + 80 * DAY);
  });
});

describe('dangling-record checks', () => {
  it('removes records in OUR zone that point at the edge for a host nobody holds, and edge mappings nobody holds', async () => {
    const w = makeRegistryWorld(); await register(w);
    await w.dns.upsert({ name: 'ghost.sites.example.com', type: 'CNAME', value: REGION.dnsTarget, ttl: 300 });
    await w.dns.upsert({ name: 'other-infra.sites.example.com', type: 'CNAME', value: 'somewhere-else.example.net', ttl: 300 });
    await w.dns.upsert({ name: 'deep.ghost.sites.example.com', type: 'CNAME', value: REGION.dnsTarget, ttl: 300 });
    await w.cdn.attachHost('ghost.sites.example.com', 'origin-a');
    const rep = await w.sweeper.run();
    expect(rep.danglingRecordsRemoved).toEqual(['ghost.sites.example.com']);
    expect(rep.danglingEdgeHostsRemoved).toEqual(['ghost.sites.example.com']);
    expect(w.dns.managedRecords().map((r) => r.name).sort()).toEqual(['deep.ghost.sites.example.com', 'other-infra.sites.example.com', 'sample-clinic.sites.example.com']);
  });

  it('a released custom host whose OWN zone still points at us is reported (we cannot edit it) and is not served', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    await w.registry.releaseBinding(up.bindingId, 'tenant:t1');
    const rep = await w.sweeper.run();
    expect(rep.danglingExternal).toEqual(['clinic.example.org']);
    expect(await w.cdn.attachedHosts()).toEqual([]);
    expect(w.events.types()).toContain('host.dangling_external');
    w.dns.clearExternal('clinic.example.org');
    expect((await w.sweeper.run()).danglingExternal).toEqual([]);
  });

  it('a resolver outage during the scan does not raise false reports', async () => {
    const w = makeRegistryWorld(); const up = await bringUp(w);
    await w.registry.releaseBinding(up.bindingId, 'tenant:t1');
    w.dns.faults.failAlways('dns.cname');
    expect((await w.sweeper.run()).danglingExternal).toEqual([]);
  });
});

describe('secrets outage', () => {
  it('connecting fails closed when the challenge secret cannot be read', async () => {
    const w = makeRegistryWorld(); w.secrets.faults.failAlways('secrets.get');
    await expect(connect(w)).rejects.toBeInstanceOf(AdapterError);
    const held = await w.repo.holdingByHost('clinic.example.org');
    expect(held?.state).toBe('REQUESTED'); // claimed but no challenge issued, nothing served
  });
});
