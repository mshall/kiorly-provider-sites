/** Propagation targets, as testable requirements (design section 5.2 and 12). Milliseconds. */
export const NORMAL_PROPAGATION_MS = 60_000;
export const REVOCATION_PROPAGATION_MS = 10_000;
/** The stale window only applies to ordinary content. It never overrides a revocation. */
export const STALE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function withinDeadline(elapsedMs: number, deadlineMs: number): boolean {
  return Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= deadlineMs;
}
