import type { DomainBinding, DomainState } from './types.js';

export type Tone = 'ok' | 'wait' | 'warn' | 'off';
export interface DomainStatus { tone: Tone; /** Translation key suffix; the console owns the words. */ key: DomainState; /** The provider has something to do (DNS record, check) or should look at it. */ attention: boolean }

const TABLE: Record<DomainState, { tone: Tone; attention: boolean }> = {
  REQUESTED: { tone: 'wait', attention: true }, PENDING_PROOF: { tone: 'wait', attention: true }, PENDING_ROUTING: { tone: 'wait', attention: true },
  TLS_PENDING: { tone: 'wait', attention: false }, READY: { tone: 'ok', attention: false }, ACTIVE: { tone: 'ok', attention: false },
  DEGRADED: { tone: 'warn', attention: true }, SUSPENDED: { tone: 'warn', attention: true }, QUARANTINED: { tone: 'warn', attention: true }, DETACHED: { tone: 'off', attention: false },
};
/** One plain status per binding. A state this version does not know shows as needing attention rather than as healthy. */
export function domainStatus(b: Pick<DomainBinding, 'state' | 'tls'>): DomainStatus {
  const row = TABLE[b.state];
  if (!row) return { tone: 'warn', key: 'DEGRADED', attention: true };
  const tlsFailed = b.state === 'ACTIVE' && (b.tls.state === 'FAILED' || b.tls.lastProbeOk === false);
  return tlsFailed ? { tone: 'warn', key: 'DEGRADED', attention: true } : { ...row, key: b.state };
}
