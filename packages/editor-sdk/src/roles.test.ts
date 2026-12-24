import { describe, expect, it } from 'vitest';
import { canUnpublish, publishAction } from './roles.js';
import type { Overview } from './types.js';

const base = (over: Partial<Overview> = {}): Overview => ({
  site: { siteId: 's', slug: 'x', publication: 'PUBLISHED', publicationVersion: 1, entitlement: 'ACTIVE', branchId: null }, url: null, domains: [], publicationState: 'LIVE', live: null,
  draft: { revisionId: 'r1', number: 2, state: 'DRAFT', version: 1, changeCount: 1, staleBase: false }, readiness: { ready: true, blockers: [] },
  health: { registryPending: false, degradedDomains: [], suspended: false }, you: { roles: ['PUBLISHER'] }, ...over,
});
describe('publishAction', () => {
  it('offers publish only to a publisher with a ready, current draft', () => {
    expect(publishAction(base())).toEqual({ kind: 'publish', revisionId: 'r1' });
    expect(publishAction(base({ you: { roles: ['OWNER'] } })).kind).toBe('publish');
  });
  it.each([
    ['NO_ROLE', { you: { roles: ['AUTHOR', 'REVIEWER', 'BILLING', 'BRANCH_MANAGER'] as never } }],
    ['NO_DRAFT', { draft: null }],
    ['NOT_READY', { readiness: { ready: false, blockers: [{ code: 'TRANSLATION_MISSING' }] } }],
    ['NEEDS_REVIEW', { draft: { revisionId: 'r1', number: 2, state: 'IN_REVIEW', version: 1, changeCount: 1, staleBase: false } }],
    ['STALE_BASE', { draft: { revisionId: 'r1', number: 2, state: 'DRAFT', version: 1, changeCount: 1, staleBase: true } }],
    ['SUSPENDED', { health: { registryPending: false, degradedDomains: [], suspended: true } }],
  ] as const)('refuses with %s', (reason, over) => {
    expect(publishAction(base(over as Partial<Overview>))).toEqual({ kind: 'none', reason });
  });
  it('a missing readiness block counts as not ready (fail closed)', () => { expect(publishAction(base({ readiness: null }))).toEqual({ kind: 'none', reason: 'NOT_READY' }); });
  it('unpublish: live, publisher, not suspended', () => {
    expect(canUnpublish(base())).toBe(true);
    expect(canUnpublish(base({ publicationState: 'NOT_PUBLISHED' }))).toBe(false);
    expect(canUnpublish(base({ you: { roles: ['AUTHOR'] } }))).toBe(false);
    expect(canUnpublish(base({ health: { registryPending: false, degradedDomains: [], suspended: true } }))).toBe(false);
  });
});
