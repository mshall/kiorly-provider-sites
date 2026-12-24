/**
 * Domain lifecycle contract v1: the binding states and the one transition table. This is the SAME contract Provider Services' registry implements
 * (`PROVIDER_DOMAINS_REGISTRY_CONTRACT` section 2): state and event names are identical on purpose so the two can be conformance-tested against the
 * same vectors (`contract.test.ts`); nothing is imported from Provider Services.
 */
export const DOMAIN_LIFECYCLE_CONTRACT = 'kiorly.provider-sites.domain-lifecycle.v1' as const;

export const BINDING_STATES = ['REQUESTED', 'PENDING_PROOF', 'PENDING_ROUTING', 'TLS_PENDING', 'READY', 'ACTIVE', 'DEGRADED', 'SUSPENDED', 'DETACHED', 'QUARANTINED'] as const;
export type BindingState = (typeof BINDING_STATES)[number];

/** States that hold the hostname (nobody else may claim it). Only DETACHED releases it. */
export const HOLDING_STATES: readonly BindingState[] = BINDING_STATES.filter((s) => s !== 'DETACHED');
/** States the renderer may serve. DEGRADED still serves (flagged) until the degrade timeout suspends it. */
export const SERVING_STATES: readonly BindingState[] = ['ACTIVE', 'DEGRADED'];

export type BindingEvent =
  | 'ISSUE_CHALLENGE' | 'PROOF_VERIFIED' | 'PROOF_EXPIRED' | 'ROUTING_OK' | 'TLS_ISSUED' | 'ACTIVATE'
  | 'DRIFT_DETECTED' | 'RECOVERED' | 'DEGRADE_TIMEOUT' | 'SUSPEND' | 'RESUME' | 'DETACH' | 'QUARANTINE' | 'RELEASE_QUARANTINE';

const LIVE: readonly BindingState[] = ['REQUESTED', 'PENDING_PROOF', 'PENDING_ROUTING', 'TLS_PENDING', 'READY', 'ACTIVE', 'DEGRADED', 'SUSPENDED'];
export const TRANSITIONS: Readonly<Record<BindingEvent, { from: readonly BindingState[]; to: BindingState }>> = {
  ISSUE_CHALLENGE: { from: ['REQUESTED'], to: 'PENDING_PROOF' },
  PROOF_VERIFIED: { from: ['PENDING_PROOF'], to: 'PENDING_ROUTING' },
  PROOF_EXPIRED: { from: ['PENDING_PROOF'], to: 'REQUESTED' },
  ROUTING_OK: { from: ['PENDING_ROUTING'], to: 'TLS_PENDING' },
  TLS_ISSUED: { from: ['TLS_PENDING'], to: 'READY' },
  ACTIVATE: { from: ['READY'], to: 'ACTIVE' },
  DRIFT_DETECTED: { from: ['ACTIVE'], to: 'DEGRADED' },
  RECOVERED: { from: ['DEGRADED'], to: 'ACTIVE' },
  DEGRADE_TIMEOUT: { from: ['DEGRADED'], to: 'SUSPENDED' },
  SUSPEND: { from: ['PENDING_ROUTING', 'TLS_PENDING', 'READY', 'ACTIVE', 'DEGRADED'], to: 'SUSPENDED' },
  /** Resuming never returns straight to ACTIVE: fresh proof is required (a stale host is never re-pointed without it). */
  RESUME: { from: ['SUSPENDED'], to: 'REQUESTED' },
  DETACH: { from: LIVE, to: 'DETACHED' },
  QUARANTINE: { from: LIVE, to: 'QUARANTINED' },
  RELEASE_QUARANTINE: { from: ['QUARANTINED'], to: 'DETACHED' },
};

export function transition(state: BindingState, event: BindingEvent): { ok: true; to: BindingState } | { ok: false; reason: 'ILLEGAL_TRANSITION' } {
  const t = TRANSITIONS[event];
  return t.from.includes(state) ? { ok: true, to: t.to } : { ok: false, reason: 'ILLEGAL_TRANSITION' };
}

/** Windows fixed by the contract. */
export const FRESH_PROOF_MS = 24 * 3_600_000;
export const CHALLENGE_TTL_MS = 72 * 3_600_000;
export const SLUG_QUARANTINE_MS = 90 * 24 * 3_600_000;
export const SLUG_REDIRECT_MS = 30 * 24 * 3_600_000;
export const MAX_ROUTING_RETRIES = 12;
