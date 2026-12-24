/**
 * A publish failure is either PERMANENT (the input or state can never succeed as is: retrying is pointless, the job goes to the dead-letter queue at once
 * with a reason a human or the reconciler can act on) or TRANSIENT (a dependency was unavailable: bounded retry with backoff).
 */
export type PublishErrorKind = 'PERMANENT' | 'TRANSIENT';

export type PublishErrorCode =
  | 'SITE_UNKNOWN' | 'PUBLISH_BLOCKED' | 'ENTITLEMENT_NOT_ACTIVE' | 'CONSENT_NOT_GRANTED' | 'NO_ACTIVE_HOST'
  | 'SNAPSHOT_INVALID' | 'RENDERER_INCOMPATIBLE' | 'STORE_CORRUPT' | 'ROLLBACK_REFUSED' | 'REVOKED_CONTENT'
  | 'SOURCE_UNAVAILABLE' | 'CONSENT_UNAVAILABLE' | 'STORE_UNAVAILABLE' | 'CONFLICT_EXHAUSTED' | 'UNEXPECTED';

export class PublishError extends Error {
  constructor(readonly kind: PublishErrorKind, readonly code: PublishErrorCode, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'PublishError';
  }
}
export const permanent = (code: PublishErrorCode, message: string): PublishError => new PublishError('PERMANENT', code, message);
export const transient = (code: PublishErrorCode, message: string, retryAfterMs?: number): PublishError => new PublishError('TRANSIENT', code, message, retryAfterMs);
