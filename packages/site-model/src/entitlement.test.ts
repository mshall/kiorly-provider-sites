import { describe, expect, it } from 'vitest';
import { STANDALONE_SKU_KEY, resolveCapabilities, validateEntitlementView, validateSku } from './index.js';

const NOW = Date.parse('2026-12-24T10:00:00Z');
const view = (grants: unknown[]) => ({ schemaVersion: 1, organizationRef: 'org_ref_1', grants });
const sku = () => ({ schemaVersion: 1, skuKey: STANDALONE_SKU_KEY, source: 'standalone', capabilities: ['site.basic', 'site.custom_domain'] });

describe('standalone Kiorly Websites SKU (capability only)', () => {
  it('accepts a capability-only SKU', () => {
    expect(validateSku(sku()).ok).toBe(true);
  });
  it.each(['price', 'pricing', 'currency', 'amount', 'billingCycle', 'checkoutUrl', 'trialDays', 'activate', 'activationDate', 'paymentMethod'])('rejects commercial or activation field %s', (key) => {
    const r = validateSku({ ...sku(), [key]: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toMatch(/capability contract only/);
  });
  it('rejects nested pricing too', () => {
    expect(validateSku({ ...sku(), meta: { price: { amount: 1 } } }).ok).toBe(false);
  });
  it('requires site.basic and known capabilities', () => {
    expect(validateSku({ ...sku(), capabilities: ['site.custom_domain'] }).ok).toBe(false);
    expect(validateSku({ ...sku(), capabilities: ['site.basic', 'site.unknown'] }).ok).toBe(false);
    expect(validateSku({ ...sku(), capabilities: ['site.basic', 'site.basic'] }).ok).toBe(false);
  });
});

describe('entitlement view', () => {
  it('standalone grants work without any business_management grant', () => {
    const v = view([{ capability: 'site.basic', source: 'standalone', state: 'ACTIVE' }, { capability: 'site.analytics', source: 'standalone', state: 'ACTIVE' }]);
    expect([...resolveCapabilities(v, NOW)].sort()).toEqual(['site.analytics', 'site.basic']);
  });
  it('business_management grants work without a standalone grant', () => {
    const v = view([{ capability: 'site.basic', source: 'business_management', state: 'ACTIVE' }]);
    expect(resolveCapabilities(v, NOW).has('site.basic')).toBe(true);
  });
  it('lapsed, suspended and expired grants grant nothing', () => {
    const v = view([
      { capability: 'site.basic', source: 'standalone', state: 'LAPSED' },
      { capability: 'site.analytics', source: 'bundle', state: 'ACTIVE', validUntil: '2026-12-24T09:59:59Z' },
      { capability: 'site.multilingual', source: 'bundle', state: 'SUSPENDED' },
    ]);
    expect(resolveCapabilities(v, NOW).size).toBe(0);
  });
  it('without an active site.basic nothing is granted (fail closed)', () => {
    const v = view([{ capability: 'site.analytics', source: 'standalone', state: 'ACTIVE' }]);
    expect(resolveCapabilities(v, NOW).size).toBe(0);
  });
  it('an invalid or unknown view grants nothing (fail closed)', () => {
    expect(resolveCapabilities(null, NOW).size).toBe(0);
    expect(resolveCapabilities(view([{ capability: 'site.basic', source: 'mystery', state: 'ACTIVE' }]), NOW).size).toBe(0);
    expect(resolveCapabilities({ ...view([{ capability: 'site.basic', source: 'standalone', state: 'ACTIVE' }]), price: 1 }, NOW).size).toBe(0);
    expect(resolveCapabilities(view([{ capability: 'site.basic', source: 'standalone', state: 'ACTIVE' }]), Number.NaN).size).toBe(0);
  });
  it('validator reports unknown fields', () => {
    expect(validateEntitlementView({ ...view([]), extra: 1 }).ok).toBe(false);
  });
});
