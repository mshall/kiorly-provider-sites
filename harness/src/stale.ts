import type { Commit } from './world.js';
import type { EventKind, Resp } from './types.js';

/** What counts as a stale answer for a commit. Shared by the observer (leak measurement) and the ordered purger (gate and retrieval check). */
export const isStaleFor = (kind: EventKind, c: Commit): ((r: Resp, path: string) => boolean) => {
  switch (kind) {
    case 'consent': return (r, path) => path !== '/' || (r.body?.media.includes(c.mediaRef) ?? false);
    case 'reassign': return (r) => r.body?.tenantTag === c.tenantTag;
    case 'edit': return (r) => (r.body?.version ?? 0) < (c.newVersion ?? 0);
    case 'restore': return (r) => r.status !== 200; // a grant: before it lands every answer is a denial (observer runs with `invert`)
    default: return () => true; // any 200 after a suspend, takedown, lapse or unpublish is stale
  }
};

/** Paths a commit can leave stale (a consent withdrawal also covers the media path). */
export const pathsFor = (c: Commit): string[] => (c.kind === 'consent' ? ['/', `/media/${c.mediaRef}`] : ['/']);
