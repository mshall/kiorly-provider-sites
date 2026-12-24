/** Shapes of the Provider Services `provider/my-website` and `provider/website` responses that the console reads (subset; unknown fields are ignored). */
export type SiteRole = 'OWNER' | 'AUTHOR' | 'REVIEWER' | 'PUBLISHER' | 'BRANCH_MANAGER' | 'BILLING';
export interface MySite { siteId: string; slug: string; branchId: string | null; publication: string; roles: SiteRole[] }
export interface Blocker { code: string; path?: string; fixLink?: string }
export type PublicationState = 'LIVE' | 'NOT_PUBLISHED' | 'SUSPENDED' | 'UNPUBLISHED' | 'WITHDRAWN';
export interface Overview {
  site: { siteId: string; slug: string; publication: string; publicationVersion: number; entitlement: string; branchId: string | null };
  url: string | null;
  domains: Array<{ host: string; origin: string; state: string; isPrimary: boolean }>;
  publicationState: PublicationState;
  live: { revisionNumber: number; publishedAt: string; registryApplied: boolean } | null;
  draft: { revisionId: string; number: number; state: string; version: number; changeCount: number; staleBase: boolean } | null;
  readiness: { ready: boolean; blockers: Blocker[] } | null;
  health: { registryPending: boolean; degradedDomains: string[]; suspended: boolean };
  you: { roles: SiteRole[] };
}
export type DomainState = 'REQUESTED' | 'PENDING_PROOF' | 'PENDING_ROUTING' | 'TLS_PENDING' | 'READY' | 'ACTIVE' | 'DEGRADED' | 'SUSPENDED' | 'DETACHED' | 'QUARANTINED';
export interface DomainBinding {
  bindingId: string; host: string; origin: 'INCLUDED' | 'CUSTOM'; isPrimary: boolean; state: DomainState; lastError: string | null;
  tls: { state: 'NONE' | 'PENDING' | 'ISSUED' | 'FAILED'; notAfter: string | null; lastProbeOk: boolean | null };
}
export interface SiteDomains { site: { siteId: string; slug: string; publication: string }; bindings: DomainBinding[] }
