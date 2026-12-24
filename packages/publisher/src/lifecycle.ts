import type { SiteLifecycle } from './types.js';

/** The one lifecycle table. Anything not listed is refused. ARCHIVED is terminal (a new site is created instead of reviving one). */
export const LIFECYCLE_TRANSITIONS: Readonly<Record<SiteLifecycle, readonly SiteLifecycle[]>> = {
  DRAFT: ['PREVIEW', 'PUBLISHED', 'FAILED', 'SUSPENDED', 'ARCHIVED'],
  PREVIEW: ['DRAFT', 'PUBLISHED', 'FAILED', 'SUSPENDED', 'ARCHIVED'],
  /** DRAFT here is "unpublish". */
  PUBLISHED: ['DRAFT', 'SUSPENDED', 'ARCHIVED'],
  /** DRAFT here is "resume": the old content is NOT restored, a fresh publish is required. */
  SUSPENDED: ['DRAFT', 'ARCHIVED'],
  FAILED: ['DRAFT', 'PREVIEW', 'PUBLISHED', 'SUSPENDED', 'ARCHIVED'],
  ARCHIVED: [],
};

export const canTransition = (from: SiteLifecycle, to: SiteLifecycle): boolean => from === to || LIFECYCLE_TRANSITIONS[from].includes(to);

/** States in which a publish may run. SUSPENDED and ARCHIVED never publish: the intent is recorded before any revocation, so a queued job cannot resurrect suspended content. */
export const PUBLISHABLE: readonly SiteLifecycle[] = ['DRAFT', 'PREVIEW', 'PUBLISHED', 'FAILED'];
