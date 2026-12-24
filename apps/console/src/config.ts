export interface ConsoleConfig { providerApiBase: string; allowedParents: string[] }

const isHttps = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)); } catch { return false; } };
const originOf = (u: string) => { try { return new URL(u).origin; } catch { return null; } };

/**
 * Deploy-time config (`config.json` next to the page; no secrets, only two origins). Returns null when it is missing or unsafe, and the console then says it
 * is not configured instead of guessing. The API base must be https (http only for localhost); parent origins are exact origins (no wildcard).
 */
export function parseConfig(raw: unknown): ConsoleConfig | null {
  const o = raw as { providerApiBase?: unknown; allowedParents?: unknown } | null;
  if (!o || typeof o.providerApiBase !== 'string' || !isHttps(o.providerApiBase) || !Array.isArray(o.allowedParents)) return null;
  const parents = o.allowedParents.map((p) => (typeof p === 'string' && p !== '*' ? originOf(p) : null));
  if (parents.some((p) => p === null)) return null;
  return { providerApiBase: o.providerApiBase.replace(/\/+$/, ''), allowedParents: [...new Set(parents as string[])] };
}
