import { SiteApiError } from './errors.js';
import type { DomainBinding, MySite, Overview, SiteDomains } from './types.js';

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
  };
}
export type SiteClient = ReturnType<typeof createSiteClient>;
export type { DomainBinding };
