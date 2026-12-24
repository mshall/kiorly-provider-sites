/** One typed failure for every call. The code decides what the person sees; the response body is never shown raw. */
export class SiteApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`${status} ${code}`);
    this.name = 'SiteApiError';
  }
  /** 401 and 403 mean the session or the role is not enough; the screen asks the host for a new session instead of retrying. */
  get isAuth(): boolean { return this.status === 401 || this.status === 403; }
  /** The service did not answer or answered a server error: the console shows "temporarily unavailable" and nothing else breaks. */
  get isUnavailable(): boolean { return this.status === 0 || this.status >= 500; }
}

/** Stable, user-safe error keys. Unknown codes collapse to `default`; the console maps a key to a translated sentence. */
const KNOWN = new Set([
  'FEATURE_DISABLED', 'SITE_NOT_FOUND', 'REVISION_NOT_FOUND', 'FORBIDDEN', 'PERMISSION_REVOKED', 'SELF_APPROVAL', 'SITE_SUSPENDED',
  'VERSION_CONFLICT', 'REVISION_NOT_OPEN', 'BAD_STATE', 'NO_OPEN_DRAFT', 'PUBLISH_KEY_REUSED', 'NEEDS_REVIEW', 'NOTHING_LIVE',
  'PUBLISH_BLOCKED', 'REGISTRY_PENDING', 'UNSUPPORTED', 'BINDING_NOT_FOUND', 'ILLEGAL_TRANSITION', 'OPEN_DRAFT_EXISTS', 'NOT_ROLLBACKABLE', 'HASH_MISMATCH', 'UNAVAILABLE', 'NETWORK', 'NO_SESSION',
]);
export function errorKey(e: unknown): string {
  if (e instanceof SiteApiError) return KNOWN.has(e.code) ? e.code : e.isUnavailable ? 'UNAVAILABLE' : 'default';
  return 'default';
}
