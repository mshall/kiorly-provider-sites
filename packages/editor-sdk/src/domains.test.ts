import { describe, expect, it } from 'vitest';
import { domainStatus } from './domains.js';
import type { DomainBinding, DomainState } from './types.js';

const tls = (state: DomainBinding['tls']['state'] = 'ISSUED', lastProbeOk: boolean | null = true) => ({ state, notAfter: null, lastProbeOk });
describe('domainStatus', () => {
  it('classifies every state', () => {
    const all: DomainState[] = ['REQUESTED', 'PENDING_PROOF', 'PENDING_ROUTING', 'TLS_PENDING', 'READY', 'ACTIVE', 'DEGRADED', 'SUSPENDED', 'DETACHED', 'QUARANTINED'];
    const tones = Object.fromEntries(all.map((s) => [s, domainStatus({ state: s, tls: tls() }).tone]));
    expect(tones).toEqual({ REQUESTED: 'wait', PENDING_PROOF: 'wait', PENDING_ROUTING: 'wait', TLS_PENDING: 'wait', READY: 'ok', ACTIVE: 'ok', DEGRADED: 'warn', SUSPENDED: 'warn', DETACHED: 'off', QUARANTINED: 'warn' });
  });
  it('an ACTIVE host whose certificate failed or whose probe failed is not shown as healthy', () => {
    expect(domainStatus({ state: 'ACTIVE', tls: tls('FAILED') })).toMatchObject({ tone: 'warn', key: 'DEGRADED', attention: true });
    expect(domainStatus({ state: 'ACTIVE', tls: tls('ISSUED', false) }).tone).toBe('warn');
    expect(domainStatus({ state: 'ACTIVE', tls: tls('ISSUED', null) }).tone).toBe('ok');
  });
  it('an unknown future state needs attention instead of looking healthy', () => {
    expect(domainStatus({ state: 'SOMETHING_NEW' as DomainState, tls: tls() })).toMatchObject({ tone: 'warn', attention: true });
  });
});
