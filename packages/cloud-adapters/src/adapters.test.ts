import { describe, expect, it } from 'vitest';
import { AdapterError, ManualClock, MemoryAuditLog, MemoryCdn, MemoryCertificates, MemoryDns, MemorySecrets, RegionRegistry } from './index.js';

describe('doubles define the adapter semantics', () => {
  it('faults: failNext fires once, failAlways until cleared, onNext hook runs at the call', async () => {
    const d = new MemoryDns();
    d.faults.failNext('dns.upsert');
    await expect(d.upsert({ name: 'a.example.com', type: 'CNAME', value: 'x.example.net', ttl: 60 })).rejects.toBeInstanceOf(AdapterError);
    await d.upsert({ name: 'a.example.com', type: 'CNAME', value: 'x.example.net', ttl: 60 });
    expect(d.managedRecords()).toHaveLength(1);
    d.faults.failAlways('dns.remove');
    await expect(d.remove('a.example.com', 'CNAME')).rejects.toBeInstanceOf(AdapterError);
    d.faults.clear();
    expect(await d.remove('a.example.com', 'CNAME')).toBe('REMOVED');
    expect(await d.remove('a.example.com', 'CNAME')).toBe('ABSENT'); // idempotent delete
  });
  it('cdn attach is idempotent and detach of an unknown host is not an error', async () => {
    const c = new MemoryCdn();
    await c.attachHost('h.example.com', 'o1'); await c.attachHost('h.example.com', 'o1');
    expect(await c.attachedHosts()).toEqual(['h.example.com']);
    expect(await c.detachHost('h.example.com')).toBe('DETACHED');
    expect(await c.detachHost('h.example.com')).toBe('ABSENT');
  });
  it('certificate requests are idempotent per key', async () => {
    const c = new MemoryCertificates();
    const a = await c.request('h.example.com', 'k');
    const b = await c.request('h.example.com', 'k');
    expect(b.certRef).toBe(a.certRef); expect(c.all()).toHaveLength(1);
  });
  it('secrets return newest first, then previous versions', async () => {
    const s = new MemorySecrets(); s.set('p', 'v2', 'v1');
    expect((await s.get('p')).versions.map((v) => v.value)).toEqual(['v2', 'v1']);
  });
  it('audit log is hash chained and tamper evident', async () => {
    const a = new MemoryAuditLog(new ManualClock(0));
    await a.append({ action: 'X', actor: 'system:t' }); await a.append({ action: 'Y', actor: 'system:t' });
    expect(a.verifyChain()).toBe(true);
    const forged = [...a.records]; forged[0] = { ...forged[0]!, action: 'TAMPERED' };
    a.records.splice(0, a.records.length, ...forged);
    expect(a.verifyChain()).toBe(false);
  });
  it('a market belongs to one region', () => {
    const set = () => ({ dns: new MemoryDns(), resolver: new MemoryDns(), cdn: new MemoryCdn(), certificates: new MemoryCertificates(), secrets: new MemorySecrets() });
    const cfg = { region: 'r1', cloud: 'MEMORY' as never, markets: ['EG'], includedZone: 'sites.example.com', challengeZone: 'c.example.net', dnsTarget: 't.example.net', originRef: 'o' };
    const r = new RegionRegistry().register(cfg, set());
    expect(r.regionOf('EG')).toBe('r1');
    expect(() => r.regionOf('XX')).toThrow(/XX/);
    expect(() => r.register({ ...cfg, region: 'r2' }, set())).toThrow(/already belongs/);
    expect(() => r.assertSameRegion('EG', 'XX')).toThrow();
  });
});
