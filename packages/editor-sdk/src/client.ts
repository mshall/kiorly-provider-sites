import { SiteApiError } from './errors.js';
import type { AccessView, DomainBinding, History, HistoryEvent, MySite, Overview, RevisionSummary, SiteDomains } from './types.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface SiteClientOptions {
  /** Provider Services API base, for example `https://api.example/api/v1`. Never the Marketplace. */
  baseUrl: string;
  /** The host supplies the session; the console keeps no token of its own. Returns null when there is no session. */
  getToken: () => string | null | Promise<string | null>;
  fetch?: FetchLike;
  /** Per-call timeout; a slow service must never hang the screen. */
  timeoutMs?: number;
  /** Source of one-time publish keys (idempotent publish). Defaults to `crypto.randomUUID`. */
  newKey?: () => string;
}

const enc = encodeURIComponent;
const parse = (text: string): unknown => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
/** Error code from the Provider Services error body, or a status-derived fallback. Free text of the body is never kept. */
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Keeps only the fields the console shows (no author, publisher, reviewer or note), so nothing else reaches a screen or a log. */
const revision = (v: unknown): RevisionSummary | null => {
  const r = rec(v);
  if (typeof r.revisionId !== 'string' || typeof r.number !== 'number') return null;
  return { revisionId: r.revisionId, number: r.number, state: r.state as RevisionSummary['state'], kind: r.kind === 'ROLLBACK' ? 'ROLLBACK' : 'EDIT', rollbackOfNumber: typeof r.rollbackOfNumber === 'number' ? r.rollbackOfNumber : null, publishedAt: str(r.publishedAt), createdAt: str(r.createdAt) ?? '' };
};
const codeOf = (body: unknown, status: number): string => {
  const o = body as { code?: unknown; error?: { code?: unknown } } | null;
  const c = typeof o?.code === 'string' ? o.code : typeof o?.error?.code === 'string' ? o.error.code : '';
  return /^[A-Z0-9_]{2,60}$/.test(c) ? c : status >= 500 ? 'UNAVAILABLE' : 'REQUEST_FAILED';
};

/**
 * Typed client of the Provider Services site APIs (`provider/my-website`, `provider/website`). It talks to Provider Services only; there is no Marketplace
 * origin anywhere in this package. Every failure becomes a `SiteApiError` (status, code); a missing session never reaches the network.
 */
export function createSiteClient(o: SiteClientOptions) {
  const base = o.baseUrl.replace(/\/+$/, '');
  const f: FetchLike = o.fetch ?? ((url, init) => fetch(url, init));
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const token = await o.getToken();
    if (!token) throw new SiteApiError(401, 'NO_SESSION');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 15_000);
    try {
      const res = await f(`${base}${path}`, { method, signal: ctl.signal, headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const parsed = parse(await res.text());
      if (!res.ok) throw new SiteApiError(res.status, codeOf(parsed, res.status));
      return parsed as T;
    } catch (e) {
      if (e instanceof SiteApiError) throw e;
      throw new SiteApiError(0, 'NETWORK');
    } finally { clearTimeout(timer); }
  }
  return {
    /** Health of the site service; used to hide the console cleanly when the service is down. Needs no session. */
    async probe(): Promise<boolean> {
      try { const r = await f(`${base}/health/live`, { method: 'GET', headers: { Accept: 'application/json' } }); return r.ok; } catch { return false; }
    },
    sites: (organizationId: string) => call<{ sites: MySite[] }>('GET', `/provider/my-website/sites?organizationId=${enc(organizationId)}`),
    overview: (siteId: string) => call<Overview>('GET', `/provider/my-website/sites/${enc(siteId)}`),
    /** Publish a revision. The key makes a retry (double click, network error) publish once. */
    publish: (siteId: string, revisionId: string, publishKey: string = newKey()) => call<{ revision: { number: number }; registryApplied: boolean }>('POST', `/provider/my-website/sites/${enc(siteId)}/publish`, { revisionId, publishKey }),
    unpublish: (siteId: string) => call<Record<string, unknown>>('POST', `/provider/my-website/sites/${enc(siteId)}/unpublish`, {}),
    /** Domain and publication status of the sites of one organisation (read only here; connecting and checking domains is the next slice). */
    domains: (organizationId: string) => call<{ sites: SiteDomains[] }>('GET', `/provider/website/sites?organizationId=${enc(organizationId)}`),
    /** Release history (newest first) and the audit events of one site. The response is reduced to the fields the console shows. */
    async history(siteId: string): Promise<History> {
      const raw = rec(await call<unknown>('GET', `/provider/my-website/sites/${enc(siteId)}/history`));
      const live = rec(raw.live);
      const events: HistoryEvent[] = arr(raw.events).map(rec).filter((e) => typeof e.event === 'string').map((e) => ({ event: e.event as string, createdAt: str(e.createdAt) }));
      return {
        live: typeof live.revisionId === 'string' && typeof live.revisionNumber === 'number' ? { revisionId: live.revisionId, revisionNumber: live.revisionNumber, publishedAt: str(live.publishedAt) ?? '' } : null,
        revisions: arr(raw.revisions).map(revision).filter((r): r is RevisionSummary => r !== null),
        events,
      };
    },
    /** Restore the presentation of a previously published revision (a new revision is published; the server re-checks entitlements and consents). The key makes a retry roll back once. */
    rollback: (siteId: string, toNumber: number, publishKey: string = newKey()) => call<Record<string, unknown>>('POST', `/provider/my-website/sites/${enc(siteId)}/rollback`, { toNumber, publishKey }),
    /** Who may do what on the site. Read only: granting and revoking roles stay in the Business app until the contract request in docs/CONSOLE.md is answered. */
    async access(siteId: string): Promise<AccessView> {
      const raw = rec(await call<unknown>('GET', `/provider/my-website/sites/${enc(siteId)}/access`));
      return {
        grants: arr(raw.grants).map(rec).filter((g) => typeof g.sub === 'string').map((g) => ({ sub: g.sub as string, roles: arr(g.roles).filter((x): x is AccessView['grants'][number]['roles'][number] => typeof x === 'string'), branchIds: arr(g.branchIds).filter((x): x is string => typeof x === 'string') })),
        policy: { separationOfDuties: rec(raw.policy).separationOfDuties === true },
      };
    },
  };
}
export type SiteClient = ReturnType<typeof createSiteClient>;
export type { DomainBinding };
