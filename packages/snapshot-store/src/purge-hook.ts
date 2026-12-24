/**
 * Purge hook: how this repo tells a CDN adapter that content must leave the edge. The CDN adapter itself is another lane's work; it implements this one
 * interface (and may reuse `@kiorly/provider-sites-purge-order` to sequence "purge after revocation, then verify").
 * Correctness never depends on it: every response is revalidate-always (`cachePolicyFor('SITE_HTML')`), so a late or failed purge cannot serve withdrawn content.
 * The hook runs AFTER the authoritative change is committed (revocation first) and its outcome is metered, never ignored.
 */
export type PurgeReason = 'ACTIVATION' | 'STATE_CHANGE' | 'REVOCATION';
export interface PurgeRequest {
  reason: PurgeReason;
  /** Opaque site handle (`pub_...`), never a tenant or patient identifier. */
  siteRef: string;
  hosts: readonly string[];
  mediaHandles?: readonly string[];
  /** Revocation event handle when the purge follows a revocation event. */
  eventRef?: string;
  /** Commit time (epoch ms) of the change that makes the purge necessary. */
  commitAtMs: number;
}
export type PurgeOutcome = { accepted: true; ref?: string } | { accepted: false; retryable: boolean; error: string };
export interface CdnPurgeHook { purge(req: PurgeRequest): Promise<PurgeOutcome> }

/** Default until a CDN adapter is wired: accepts nothing, so the metric `purge_unconfirmed_total` shows that edge purge is not in place (revalidate-always still protects). */
export const NO_CDN_PURGE: CdnPurgeHook = { purge: async () => ({ accepted: false, retryable: false, error: 'no CDN adapter configured' }) };
