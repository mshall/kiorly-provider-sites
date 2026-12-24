/**
 * Embed handshake (design 6.3): the host app (a Business product) mounts the console in an iframe and hands over a short-lived session with `postMessage`.
 * The console accepts it only from an allow-listed parent origin, keeps it in memory only (never storage, never a URL) and drops it on expiry.
 */
export interface HostSession { token: string; locale: string; organizationId: string; expiresAt: number }
export interface SessionStore { get(): HostSession | null; token(): string | null; accept(origin: string, data: unknown): boolean; clear(): void }

const LOCALES = new Set(['ar', 'en', 'fr', 'es']);
export function createSessionStore(allowedOrigins: readonly string[], now: () => number = Date.now): SessionStore {
  let s: HostSession | null = null;
  const live = () => (s && s.expiresAt > now() ? s : null);
  return {
    get: live,
    token: () => live()?.token ?? null,
    clear() { s = null; },
    accept(origin, data) {
      if (!allowedOrigins.includes(origin)) return false;
      const d = data as { type?: unknown; token?: unknown; locale?: unknown; organizationId?: unknown; expiresInSeconds?: unknown } | null;
      if (!d || d.type !== 'kiorly.session' || typeof d.token !== 'string' || !d.token || typeof d.organizationId !== 'string' || !d.organizationId) return false;
      const ttl = typeof d.expiresInSeconds === 'number' && d.expiresInSeconds > 0 ? Math.min(d.expiresInSeconds, 3600) : 300;
      s = { token: d.token, organizationId: d.organizationId, locale: typeof d.locale === 'string' && LOCALES.has(d.locale) ? d.locale : 'en', expiresAt: now() + ttl * 1000 };
      return true;
    },
  };
}
