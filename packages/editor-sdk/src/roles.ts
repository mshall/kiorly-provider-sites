import type { History, Overview, RevisionSummary, SiteRole } from './types.js';

const can = (roles: readonly SiteRole[], ...any: SiteRole[]) => roles.some((r) => any.includes(r));
export const canPublish = (roles: readonly SiteRole[]) => can(roles, 'OWNER', 'PUBLISHER');
export const canReview = (roles: readonly SiteRole[]) => can(roles, 'OWNER', 'REVIEWER');

export type PublishAction =
  | { kind: 'publish'; revisionId: string }
  | { kind: 'none'; reason: 'NO_ROLE' | 'NO_DRAFT' | 'NOT_READY' | 'NEEDS_REVIEW' | 'SUSPENDED' | 'STALE_BASE' };

/**
 * What the Publish button may do for this overview. This only decides what is shown; the server re-checks the role, readiness and review state on every
 * call and is the authority (a revoked role stops a publish in flight there).
 */
export function publishAction(o: Overview): PublishAction {
  const roles = o.you.roles;
  if (o.health.suspended || o.publicationState === 'SUSPENDED') return { kind: 'none', reason: 'SUSPENDED' };
  if (!canPublish(roles)) return { kind: 'none', reason: 'NO_ROLE' };
  if (!o.draft) return { kind: 'none', reason: 'NO_DRAFT' };
  if (o.draft.staleBase) return { kind: 'none', reason: 'STALE_BASE' };
  if (o.draft.state === 'IN_REVIEW') return { kind: 'none', reason: 'NEEDS_REVIEW' };
  if (!o.readiness?.ready) return { kind: 'none', reason: 'NOT_READY' };
  return { kind: 'publish', revisionId: o.draft.revisionId };
}
/** Unpublish is offered only to a publisher while the site is live. */
export const canUnpublish = (o: Overview): boolean => o.publicationState === 'LIVE' && canPublish(o.you.roles) && !o.health.suspended;

export const canRollback = (roles: readonly SiteRole[]) => can(roles, 'OWNER', 'PUBLISHER');

export type RollbackAction =
  | { kind: 'rollback'; targets: RevisionSummary[] }
  | { kind: 'none'; reason: 'NO_ROLE' | 'SUSPENDED' | 'NOTHING_TO_RESTORE' };

const RESTORABLE = new Set(['PUBLISHED', 'SUPERSEDED', 'WITHDRAWN']);
/**
 * Which earlier versions may be restored. The live version itself is not offered. This only decides what is shown; the server checks the role again, refuses a restore
 * while another draft is open, and re-checks entitlements, licences and media consent before anything goes live.
 */
export function rollbackAction(o: Overview, h: History): RollbackAction {
  if (o.health.suspended || o.publicationState === 'SUSPENDED') return { kind: 'none', reason: 'SUSPENDED' };
  if (!canRollback(o.you.roles)) return { kind: 'none', reason: 'NO_ROLE' };
  const targets = h.revisions.filter((r) => RESTORABLE.has(r.state) && r.number !== h.live?.revisionNumber).sort((a, b) => b.number - a.number);
  return targets.length ? { kind: 'rollback', targets } : { kind: 'none', reason: 'NOTHING_TO_RESTORE' };
}
