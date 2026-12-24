import { describe, expect, it } from 'vitest';
import { REVOCATION_PROPAGATION_MS } from '../src/index.js';
import {
  AUTHORITY_RESERVE_MS, MAX_DELIVERY_MS, MAX_VALIDITY_MS, SHARD_STATE_VERSION, SKEW_ALARM_SLOW_MS, SKEW_BUDGET_MS, UNSYNC_GRACE_MS,
  clockSlowAlarm, isAuthoritative, isAuthoritativeSkewSafe, isSiteEpochCurrent, observedAgeMs, siteDenyReason, stateRootOf, unsyncExpired,
  validateShardStateShape, worstServeAfterIssueMs, type ShardState,
} from './revocation-doc.v1.js';
import { T0, makeDoc } from './vectors.js';

const v10: ShardState = { siteEpoch: {}, domainEpoch: {}, consent: {}, takedown: {}, globalEpoch: 0 };
const id = { siteId: 'pub_s0000001', host: 'h1.synthetic.test', tenantTag: 'tn_0000001' };

describe('H3: the 2 s skew budget is inside the 10 s bound', () => {
  const doc = makeDoc();
  it('skew-safe authority ends before validUntil, by the reserve, on the node clock', () => {
    expect(AUTHORITY_RESERVE_MS).toBe(1_000);
    expect(isAuthoritativeSkewSafe(doc, T0 + 7_000)).toBe(true);
    expect(isAuthoritativeSkewSafe(doc, T0 + 7_001)).toBe(false);
  });
  it('the legacy rule (validUntil + skew) is shown unsafe: a clock 1.5 s slow serves until 11.5 s after issue', () => {
    const slow = 1_500;
    const lastTrueServeLegacy = (() => { let t = 0; while (isAuthoritative(doc, T0 + t - slow)) t += 1; return t - 1; })();
    expect(lastTrueServeLegacy).toBe(10_000 + slow);
    expect(lastTrueServeLegacy).toBeGreaterThan(REVOCATION_PROPAGATION_MS);
  });
  it('the skew-safe rule keeps a slow clock inside 10 s for every lag the alarm lets through', () => {
    for (let slow = 0; slow <= 5_000; slow += 50) {
      for (const delivery of [0, 20, 500, 1_000, MAX_DELIVERY_MS]) {
        const w = worstServeAfterIssueMs(slow, delivery);
        if (w === null) { expect(clockSlowAlarm(observedAgeMs(doc, T0 + delivery - slow))).toBe(true); continue; }
        expect(w, `slow ${slow} delivery ${delivery}`).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
      }
    }
  });
  it('without the alarm the bound breaks beyond the skew budget: a 4 s slow clock is silent for the reserve rule alone', () => {
    const lastTrueServe = (() => { let t = 0; while (isAuthoritativeSkewSafe(doc, T0 + t - 4_000)) t += 1; return t - 1; })();
    expect(lastTrueServe).toBe(MAX_VALIDITY_MS - AUTHORITY_RESERVE_MS + 4_000);
    expect(lastTrueServe).toBeGreaterThan(REVOCATION_PROPAGATION_MS);
  });
  it('the alarm fires when a doc looks issued more than the margin in the future, and never for a healthy or fast clock', () => {
    expect(SKEW_ALARM_SLOW_MS).toBe(500);
    expect(clockSlowAlarm(-501)).toBe(true);
    expect(clockSlowAlarm(-500)).toBe(false);
    expect(clockSlowAlarm(0)).toBe(false);
    expect(clockSlowAlarm(3_000)).toBe(false); // a fast clock only denies early; the authority rule handles it
  });
  it('constants: reserve + margin + delivery stay inside the SEC bound with the skew budget counted once', () => {
    expect(MAX_VALIDITY_MS - AUTHORITY_RESERVE_MS + MAX_DELIVERY_MS + SKEW_ALARM_SLOW_MS).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
    expect(SKEW_BUDGET_MS).toBe(2_000);
  });
});

describe('H4: ShardState v1.1 is additive and the siteEpoch direction is pinned', () => {
  it('a v1.0 state still validates and hashes as before (no breaking change)', () => {
    expect(SHARD_STATE_VERSION).toBe('1.1');
    expect(validateShardStateShape(v10)).toEqual({ ok: true });
    expect(stateRootOf(v10)).toBe(stateRootOf({ ...v10 }));
    expect(stateRootOf({ ...v10, suspension: {}, entitlement: {} })).not.toBe(stateRootOf(v10)); // v1.1 writers change the root; v1.0 readers only need the shape
  });
  it('a v1.1 state validates; unknown fields and ACTIVE entitlement entries are refused', () => {
    expect(validateShardStateShape({ ...v10, suspension: { [id.siteId]: { reason: 'POLICY' } }, entitlement: { [id.siteId]: 'LAPSED' } })).toEqual({ ok: true });
    expect(validateShardStateShape({ ...v10, extra: {} })).toMatchObject({ ok: false });
    expect(validateShardStateShape({ ...v10, entitlement: { [id.siteId]: 'ACTIVE' } })).toMatchObject({ ok: false });
    expect(validateShardStateShape({ ...v10, suspension: [] })).toMatchObject({ ok: false });
  });
  it('siteEpoch direction: an object is current only while embedded >= state epoch, so a bump invalidates older objects', () => {
    expect(isSiteEpochCurrent(3, 4)).toBe(false); // bumped after render: stale
    expect(isSiteEpochCurrent(4, 4)).toBe(true);
    expect(isSiteEpochCurrent(5, 4)).toBe(true);
    expect(isSiteEpochCurrent(0, undefined)).toBe(true); // site never bumped
    expect(isSiteEpochCurrent(0, 1)).toBe(false);
  });
  it('suspension and entitlement deny on state, takedown keeps precedence, absent means no exception', () => {
    expect(siteDenyReason(v10, id)).toBeNull();
    expect(siteDenyReason({ ...v10, suspension: { [id.siteId]: { reason: 'ABUSE' } } }, id)).toBe('SUSPENDED');
    expect(siteDenyReason({ ...v10, entitlement: { [id.siteId]: 'LAPSED' } }, id)).toBe('ENTITLEMENT_LAPSED');
    expect(siteDenyReason({ ...v10, entitlement: { [id.siteId]: 'SUSPENDED' } }, id)).toBe('ENTITLEMENT_LAPSED');
    expect(siteDenyReason({ ...v10, takedown: { [`host:${id.host}`]: { class: 'HOST', reason: 'LEGAL' } }, suspension: { [id.siteId]: { reason: 'POLICY' } } }, id)).toBe('TAKEDOWN');
    expect(siteDenyReason({ ...v10, suspension: { pub_other0001: { reason: 'POLICY' } } }, id)).toBeNull();
  });
});

describe('H5: unsynced state is a grace period, then deny', () => {
  it('grace is 2 s: serving the old state at exactly 2 s is allowed, one millisecond later it is not', () => {
    expect(UNSYNC_GRACE_MS).toBe(2_000);
    expect(unsyncExpired(null, 99_999)).toBe(false);
    expect(unsyncExpired(1_000, 3_000)).toBe(false);
    expect(unsyncExpired(1_000, 3_001)).toBe(true);
  });
  it('worst case from commit to deny stays inside the bound: signer 1 s + delivery 2 s + grace 2 s', () => {
    expect(1_000 + 2_000 + UNSYNC_GRACE_MS).toBeLessThanOrEqual(REVOCATION_PROPAGATION_MS);
  });
});
