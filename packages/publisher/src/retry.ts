export interface RetryPolicy { maxAttempts: number; baseMs: number; factor: number; maxMs: number }
export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 6, baseMs: 2_000, factor: 2, maxMs: 300_000 };

/**
 * Bounded exponential backoff with "equal jitter": half the capped delay is fixed, half random, so a burst of failures does not retry in lockstep.
 * `attemptsMade` counts attempts already made (1 after the first failure). The result never exceeds `maxMs` (a provider's retry-after is honoured only up to that bound).
 */
export function backoffMs(policy: RetryPolicy, attemptsMade: number, rng: () => number, retryAfterMs?: number): number {
  const cap = Math.min(policy.maxMs, policy.baseMs * policy.factor ** Math.max(0, attemptsMade - 1));
  const jittered = cap / 2 + rng() * (cap / 2);
  return Math.min(policy.maxMs, Math.max(jittered, retryAfterMs ?? 0));
}
