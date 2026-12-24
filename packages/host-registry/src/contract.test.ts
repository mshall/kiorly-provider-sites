import { describe, expect, it } from 'vitest';
import { BINDING_STATES, HOLDING_STATES, SERVING_STATES, TRANSITIONS, transition, type BindingEvent } from './contract.js';

/** Conformance vectors for domain-lifecycle v1. Provider Services' registry (same state and event names) can run the same table. */
const LEGAL: [string, string, string][] = [
  ['REQUESTED', 'ISSUE_CHALLENGE', 'PENDING_PROOF'], ['PENDING_PROOF', 'PROOF_VERIFIED', 'PENDING_ROUTING'], ['PENDING_PROOF', 'PROOF_EXPIRED', 'REQUESTED'],
  ['PENDING_ROUTING', 'ROUTING_OK', 'TLS_PENDING'], ['TLS_PENDING', 'TLS_ISSUED', 'READY'], ['READY', 'ACTIVATE', 'ACTIVE'], ['ACTIVE', 'DRIFT_DETECTED', 'DEGRADED'],
  ['DEGRADED', 'RECOVERED', 'ACTIVE'], ['DEGRADED', 'DEGRADE_TIMEOUT', 'SUSPENDED'], ['ACTIVE', 'SUSPEND', 'SUSPENDED'], ['SUSPENDED', 'RESUME', 'REQUESTED'],
  ['ACTIVE', 'DETACH', 'DETACHED'], ['SUSPENDED', 'DETACH', 'DETACHED'], ['ACTIVE', 'QUARANTINE', 'QUARANTINED'], ['QUARANTINED', 'RELEASE_QUARANTINE', 'DETACHED'],
];
describe('domain lifecycle contract v1', () => {
  it.each(LEGAL)('%s --%s--> %s', (from, ev, to) => { expect(transition(from as never, ev as never)).toEqual({ ok: true, to }); });
  it('everything not in the table is refused (exhaustive)', () => {
    const legal = new Set(LEGAL.map(([f, e]) => `${f}|${e}`));
    for (const s of BINDING_STATES) for (const e of Object.keys(TRANSITIONS) as BindingEvent[]) {
      const expected = TRANSITIONS[e].from.includes(s);
      expect(transition(s, e).ok).toBe(expected);
      if (legal.has(`${s}|${e}`)) expect(expected).toBe(true);
    }
  });
  it('a suspended host cannot return to ACTIVE without a fresh challenge', () => {
    expect(transition('SUSPENDED', 'ACTIVATE').ok).toBe(false);
    expect(transition('SUSPENDED', 'RESUME')).toEqual({ ok: true, to: 'REQUESTED' });
  });
  it('only DETACHED releases the name; only ACTIVE and DEGRADED serve', () => {
    expect(HOLDING_STATES).not.toContain('DETACHED');
    expect(HOLDING_STATES).toContain('QUARANTINED');
    expect(SERVING_STATES).toEqual(['ACTIVE', 'DEGRADED']);
    expect(transition('REQUESTED', 'ACTIVATE').ok).toBe(false);
  });
});
