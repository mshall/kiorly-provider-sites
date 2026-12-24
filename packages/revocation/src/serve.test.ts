import { describe, expect, it } from 'vitest';
import { STALE_WINDOW_MS, decideServe, type RevocationEvent, type ServeInput } from './index.js';

const HOST = 'sample-clinic.example.com';
const REF = 'pub_k3j9x2m1q8';
const NOW = Date.parse('2026-12-24T12:00:00Z');
const ev = (e: Partial<RevocationEvent> & { type: RevocationEvent['type'] }): RevocationEvent =>
  ({ schemaVersion: 1, eventRef: 'evt_a1b2c3d4e5', siteRef: REF, occurredAt: '2026-12-24T11:59:59Z', ...e }) as RevocationEvent;

const input = (over: Partial<ServeInput> = {}): ServeInput => ({
  nowMs: NOW,
  requestHost: HOST,
  snapshot: {
    siteRef: REF, host: HOST, publicationVersion: 3, publishedAtMs: NOW - 3_600_000, validUntilMs: NOW + 3_600_000,
    entitlementState: 'ACTIVE', media: [{ handle: 'med_a1b2c3d4e5', consent: 'GRANTED' }],
  },
  binding: { host: HOST, siteRef: REF, bindingEpoch: 1 },
  snapshotBindingEpoch: 1,
  revocations: [],
  ...over,
});
const stale = (ms: number): Partial<ServeInput> => ({ nowMs: NOW + 3_600_000 + ms });

describe('decideServe', () => {
  it('serves a fresh, authorized snapshot', () => {
    expect(decideServe(input())).toMatchObject({ action: 'SERVE', stale: false, deniedMedia: [] });
  });

  describe('24 h stale window never overrides revocation', () => {
    it('serves ordinary stale content inside the window', () => {
      expect(decideServe(input(stale(STALE_WINDOW_MS)))).toMatchObject({ action: 'SERVE', stale: true });
    });
    it('denies once the window is exceeded', () => {
      expect(decideServe(input(stale(STALE_WINDOW_MS + 1))).action).toBe('DENY');
    });
    it.each([
      ev({ type: 'site.suspended', reason: 'ABUSE' } as never),
      ev({ type: 'site.unpublished' }),
      ev({ type: 'site.deleted' }),
      ev({ type: 'site.emergency_takedown', reason: 'LEGAL' } as never),
      ev({ type: 'entitlement.changed', state: 'LAPSED' } as never),
      ev({ type: 'domain.reassigned', host: HOST, bindingEpoch: 2 } as never),
    ])('denies on $type even when the snapshot is fresh and inside the stale window', (e) => {
      expect(decideServe(input({ revocations: [e] })).action).toBe('DENY');
      expect(decideServe(input({ ...stale(1000), revocations: [e] })).action).toBe('DENY');
      expect(decideServe(input({ ...stale(STALE_WINDOW_MS), revocations: [e] })).action).toBe('DENY');
    });
    it('ignores revocations of other sites', () => {
      expect(decideServe(input({ revocations: [ev({ type: 'site.deleted', siteRef: 'pub_zzzzzzzz99' })] })).action).toBe('SERVE');
    });
    it('an entitlement returning to ACTIVE is not a revocation', () => {
      expect(decideServe(input({ revocations: [ev({ type: 'entitlement.changed', state: 'ACTIVE' } as never)] })).action).toBe('SERVE');
    });
  });

  describe('media consent withdrawal', () => {
    it('keeps the page but drops the withdrawn media', () => {
      const d = decideServe(input({ revocations: [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' } as never)] }));
      expect(d).toMatchObject({ action: 'SERVE', deniedMedia: ['med_a1b2c3d4e5'] });
    });
    it('withdrawal applies in the stale window too', () => {
      const d = decideServe(input({ ...stale(STALE_WINDOW_MS), revocations: [ev({ type: 'media.consent.withdrawn', mediaHandle: 'med_a1b2c3d4e5' } as never)] }));
      expect(d).toMatchObject({ action: 'SERVE', stale: true, deniedMedia: ['med_a1b2c3d4e5'] });
    });
    it('fail closed: media whose consent is unknown is dropped', () => {
      const base = input();
      const d = decideServe({ ...base, snapshot: { ...base.snapshot!, media: [{ handle: 'med_q1w2e3r4t5', consent: undefined }, { handle: 'med_a1b2c3d4e5', consent: 'WITHDRAWN' }] } });
      expect(d).toMatchObject({ action: 'SERVE', deniedMedia: ['med_q1w2e3r4t5', 'med_a1b2c3d4e5'] });
    });
  });

  describe('no previous tenant content after domain reassignment', () => {
    it('denies when the host now belongs to another site', () => {
      expect(decideServe(input({ binding: { host: HOST, siteRef: 'pub_other00001', bindingEpoch: 2 } })).action).toBe('DENY');
    });
    it('denies when the host was reassigned and re-bound to the same site later (epoch moved)', () => {
      expect(decideServe(input({ binding: { host: HOST, siteRef: REF, bindingEpoch: 3 } })).action).toBe('DENY');
    });
    it('denies when the host is no longer bound', () => {
      expect(decideServe(input({ binding: null })).action).toBe('DENY');
    });
    it('denies a snapshot cached for another host', () => {
      expect(decideServe(input({ requestHost: 'other.example.com', binding: { host: 'other.example.com', siteRef: REF, bindingEpoch: 1 } })).action).toBe('DENY');
    });
    it('denies even inside the stale window', () => {
      expect(decideServe(input({ ...stale(1000), binding: { host: HOST, siteRef: 'pub_other00001', bindingEpoch: 2 } })).action).toBe('DENY');
    });
  });

  describe('fail closed when authorization or consent cannot be established', () => {
    it.each([undefined, 'LAPSED', 'SUSPENDED', 'UNKNOWN', ''])('entitlement state %j', (state) => {
      const base = input();
      expect(decideServe({ ...base, snapshot: { ...base.snapshot!, entitlementState: state } }).action).toBe('DENY');
    });
    it('binding unavailable', () => {
      expect(decideServe(input({ binding: 'UNAVAILABLE' })).action).toBe('DENY');
    });
    it('binding epoch unknown', () => {
      expect(decideServe(input({ snapshotBindingEpoch: undefined })).action).toBe('DENY');
    });
    it('no snapshot, bad clock, snapshot from the future', () => {
      expect(decideServe(input({ snapshot: null })).action).toBe('DENY');
      expect(decideServe(input({ nowMs: Number.NaN })).action).toBe('DENY');
      expect(decideServe(input({ nowMs: NOW - 7_200_000 })).action).toBe('DENY');
    });
  });
});

describe('scoped suspension and unpublish (upToVersion)', () => {
  // the input snapshot is publication version 3
  const sus = (u?: unknown) => ev({ type: 'site.suspended', reason: 'POLICY', ...(u === undefined ? {} : { upToVersion: u }) } as never);
  const unp = (u?: unknown) => ev({ type: 'site.unpublished', ...(u === undefined ? {} : { upToVersion: u }) } as never);
  const at = (version: number, over: Partial<ServeInput> = {}): ServeInput => { const b = input(over); return { ...b, snapshot: { ...b.snapshot!, publicationVersion: version } }; };
  it.each([['suspended', sus], ['unpublished', unp]])('%s up to version 3 denies versions 1..3 and lets a newer published version serve', (_n, mk) => {
    for (const v of [1, 2, 3]) expect(decideServe(at(v, { revocations: [mk(3)] })).action).toBe('DENY');
    expect(decideServe(at(4, { revocations: [mk(3)] }))).toMatchObject({ action: 'SERVE', stale: false });
    expect(decideServe(at(4, { ...stale(1000), revocations: [mk(3)] })).action).toBe('SERVE');
  });
  it.each([['suspended', sus], ['unpublished', unp]])('%s without upToVersion (an event filed before the field existed) still denies every version, forever', (_n, mk) => {
    for (const v of [1, 3, 4, 99]) expect(decideServe(at(v, { revocations: [mk()] })).action).toBe('DENY');
  });
  it('fail closed: a malformed scope that reached the node denies every version', () => {
    for (const bad of [0, -1, 1.5, '3', null, NaN]) expect(decideServe(at(99, { revocations: [sus(bad)] })).action).toBe('DENY');
  });
  it('a scoped event never limits deletion, takedown, entitlement or domain denials', () => {
    for (const e of [ev({ type: 'site.deleted' }), ev({ type: 'site.emergency_takedown', reason: 'LEGAL' } as never), ev({ type: 'entitlement.changed', state: 'SUSPENDED' } as never)]) {
      expect(decideServe(at(5, { revocations: [sus(3), e] })).action).toBe('DENY');
    }
  });
  it('suspended, resumed, republished, suspended again: each suspension covers only versions up to its own scope', () => {
    const first = sus(3); const second = { ...sus(5), eventRef: 'evt_b1b2c3d4e5' } as RevocationEvent;
    expect(decideServe(at(4, { revocations: [first] })).action).toBe('SERVE');
    expect(decideServe(at(4, { revocations: [first, second] })).action).toBe('DENY');
    expect(decideServe(at(6, { revocations: [first, second] })).action).toBe('SERVE');
    expect(decideServe(at(2, { revocations: [first, second] })).action).toBe('DENY'); // an old version never comes back, even if a pointer regresses to it
  });
  it("another site's scoped event is ignored", () => {
    expect(decideServe(at(2, { revocations: [ev({ type: 'site.suspended', reason: 'POLICY', upToVersion: 9, siteRef: 'pub_zzzzzzzz99' } as never)] })).action).toBe('SERVE');
  });
  it('a scoped suspension does not lift other rules: an expired stale window or a mismatched host epoch still denies the newer version', () => {
    expect(decideServe(at(4, { ...stale(STALE_WINDOW_MS + 1), revocations: [sus(3)] })).action).toBe('DENY');
    expect(decideServe(at(4, { snapshotBindingEpoch: 0, revocations: [sus(3)] })).action).toBe('DENY');
  });
});
