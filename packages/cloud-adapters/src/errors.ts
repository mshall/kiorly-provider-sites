/**
 * Adapter error taxonomy shared by every adapter, so callers decide retry vs fail without knowing the cloud behind the port.
 *  TRANSIENT: timeouts, throttling, 5xx; safe to retry with backoff.
 *  PERMANENT: a request the provider will never accept (bad input, forbidden); retrying cannot help.
 *  NOT_FOUND: the object is absent (callers treat delete-of-absent as success).
 *  CONFLICT: a precondition failed (an object exists with other content, a version moved).
 */
export type AdapterErrorKind = 'TRANSIENT' | 'PERMANENT' | 'NOT_FOUND' | 'CONFLICT';

export class AdapterError extends Error {
  readonly kind: AdapterErrorKind;
  readonly retryAfterMs: number | undefined;
  constructor(kind: AdapterErrorKind, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'AdapterError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export const isTransient = (e: unknown): boolean => e instanceof AdapterError && e.kind === 'TRANSIENT';
