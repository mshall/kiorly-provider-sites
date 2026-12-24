import { describe, expect, it } from 'vitest';
import { canUnpublish, publishAction, rollbackAction } from './roles.js';
import type { History, Overview } from './types.js';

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

describe('rollbackAction', () => {
  const rev = (number: number, state: History['revisions'][number]['state']) => ({ revisionId: `r${number}`, number, state, kind: 'EDIT' as const, rollbackOfNumber: null, publishedAt: null, createdAt: '' });
  const hist = (over: Partial<History> = {}): History => ({ live: { revisionId: 'r3', revisionNumber: 3, publishedAt: 'p' }, revisions: [rev(4, 'DRAFT'), rev(3, 'PUBLISHED'), rev(1, 'SUPERSEDED'), rev(2, 'WITHDRAWN'), rev(5, 'REJECTED')], events: [], ...over });
  it('offers earlier published versions, newest first, never the live one, a draft or a rejected one', () => {
    expect(rollbackAction(base(), hist())).toMatchObject({ kind: 'rollback', targets: [{ number: 2 }, { number: 1 }] });
  });
  it('only an owner or publisher; nothing when suspended or when nothing earlier exists', () => {
    expect(rollbackAction(base({ you: { roles: ['AUTHOR'] } }), hist())).toEqual({ kind: 'none', reason: 'NO_ROLE' });
    expect(rollbackAction(base({ you: { roles: ['OWNER'] } }), hist())).toMatchObject({ kind: 'rollback' });
    expect(rollbackAction(base({ publicationState: 'SUSPENDED' }), hist())).toEqual({ kind: 'none', reason: 'SUSPENDED' });
    expect(rollbackAction(base(), hist({ revisions: [rev(3, 'PUBLISHED')] }))).toEqual({ kind: 'none', reason: 'NOTHING_TO_RESTORE' });
  });
});
