import { describe, expect, it } from 'vitest';
import { makeRegistryWorld } from '@kiorly/provider-sites-host-registry';
import type { HostRegistry } from '@kiorly/provider-sites-host-registry';
import { content, makeWorld, SITE } from './testkit.js';

/** Publisher and host registry together (the registry is the publisher's HostDirectory; the snapshot store is also the registry's host-entry writer). */
function both() {
  const p = makeWorld();
  const r = makeRegistryWorld({}, p.writer);
  const registry: HostRegistry = r.registry;
  p.deps.hosts = { primary: (s) => registry.primary(s), allHosts: (s) => registry.allHosts(s) };
  return { p, r, registry };
}
const publish = async (p: ReturnType<typeof makeWorld>, rev: string): Promise<void> => {
  await p.service.submit({ siteRef: SITE, sourceRevision: rev, requestedBy: 'tenant:t1', correlationId: rev });
  await p.worker().drain();
};

describe('registry + publisher', () => {
  it('register -> publish writes the host entry for the registry primary and its epoch', async () => {
    const { p, r, registry } = both();
    const rsv = await registry.reserve({ siteRef: SITE, slug: 'sample-clinic', purpose: 'INITIAL', idempotencyKey: 'k' });
    const { host } = await registry.register({ siteRef: SITE, tenantRef: 't1', market: 'EG', reservationId: rsv.reservationId });
    await publish(p, 'r1');
    expect(p.writer.servedVersion(host)).toBe(1);
    expect(p.writer.hostEntries.get(host)?.bindingEpoch).toBe(1);
    expect(r.audit.verifyChain()).toBe(true);
  });

  it('rename -> republish serves the new name; the alias keeps serving until released, then the entry is deleted', async () => {
    const { p, r, registry } = both();
    const a = await registry.reserve({ siteRef: SITE, slug: 'old-name', purpose: 'INITIAL', idempotencyKey: 'k1' });
    const first = await registry.register({ siteRef: SITE, tenantRef: 't1', market: 'EG', reservationId: a.reservationId });
    await publish(p, 'r1');
    const b = await registry.reserve({ siteRef: SITE, slug: 'new-name', purpose: 'RENAME', idempotencyKey: 'k2' });
    const renamed = await registry.rename({ siteRef: SITE, tenantRef: 't1', market: 'EG', reservationId: b.reservationId });
    await publish(p, 'r2'); // content hash includes the host: a new version for the new host
    expect(p.writer.servedVersion(renamed.host)).toBe(2);
    expect(p.writer.servedVersion(first.host)).toBe(1);
    r.clock.advance(31 * 86_400_000); p.clock.advance(31 * 86_400_000);
    await r.sweeper.run();
    expect(p.writer.servedVersion(first.host)).toBeNull();
    expect(p.writer.hostEntries.has(first.host)).toBe(false);
  });

  it('suspend tombstones the alias too (a take-down covers every host the site holds)', async () => {
    const { p, registry } = both();
    const a = await registry.reserve({ siteRef: SITE, slug: 'old-name', purpose: 'INITIAL', idempotencyKey: 'k1' });
    const first = await registry.register({ siteRef: SITE, tenantRef: 't1', market: 'EG', reservationId: a.reservationId });
    await publish(p, 'r1');
    const b = await registry.reserve({ siteRef: SITE, slug: 'new-name', purpose: 'RENAME', idempotencyKey: 'k2' });
    const renamed = await registry.rename({ siteRef: SITE, tenantRef: 't1', market: 'EG', reservationId: b.reservationId });
    await publish(p, 'r2');
    await p.service.suspend(SITE, 'ops:o1');
    expect(p.writer.servedVersion(first.host)).toBeNull();
    expect(p.writer.servedVersion(renamed.host)).toBeNull();
  });

  it('unpublish at the registry stops serving but keeps the name; release frees it and drops the entry', async () => {
    const { p, r, registry } = both();
    const a = await registry.reserve({ siteRef: SITE, slug: 'sample-clinic', purpose: 'INITIAL', idempotencyKey: 'k1' });
    const { host } = await registry.register({ siteRef: SITE, tenantRef: 't1', market: 'EG', reservationId: a.reservationId });
    await publish(p, 'r1');
    await registry.unpublish(SITE, 'tenant:t1');
    expect(p.writer.servedVersion(host)).toBeNull();
    expect((await r.repo.holdingByHost(host))?.state).toBe('ACTIVE');
    await registry.releaseSite(SITE, 'tenant:t1');
    expect(p.writer.hostEntries.has(host)).toBe(false);
    expect(await registry.primary(SITE)).toBeNull();
    p.source.sites.set(SITE, content());
    await publish(p, 'r2');
    expect((await p.service.status(SITE)).queue.dead).toBe(1); // NO_ACTIVE_HOST: nothing is served from a released name
  });
});
