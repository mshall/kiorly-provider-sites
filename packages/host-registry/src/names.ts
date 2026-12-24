import { domainToASCII, domainToUnicode } from 'node:url';
import { isIP } from 'node:net';

export type SlugVerdict = { ok: true } | { ok: false; state: 'INVALID' | 'RESERVED_NAME' | 'REVIEW_REQUIRED' };

/**
 * Policy for an included subdomain label. Port, so the reserved registry (categories, confusables) can come from one shared source in
 * `kiorly-contracts` instead of being copied here (mailbox REQUEST W276 to Provider Services). The default below is syntax plus injected lists.
 */
export interface NamePolicy { check(slug: string): SlugVerdict }

export interface DefaultPolicyOptions {
  reserved: readonly string[];
  /** Words that may never appear in a name (the platform's own brand words). */
  forbiddenSubstrings: readonly string[];
  /** Names one edit away from these need a human decision. */
  protectedNames?: readonly string[];
}

/** Look-alike folding: digit-for-letter, `l`/`1`/`i`, `rn`/`m`, `vv`/`w`, hyphens. */
const fold = (s: string): string => s.replace(/-/g, '').replace(/[l1]/g, 'i').replace(/0/g, 'o').replace(/rn/g, 'm').replace(/vv/g, 'w');
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9]))*$/;
export function defaultNamePolicy(o: DefaultPolicyOptions): NamePolicy {
  const reserved = new Set(o.reserved);
  return {
    check(slug) {
      if (slug.length < 3 || slug.length > 40 || !SLUG_RE.test(slug) || /^\d+$/.test(slug)) return { ok: false, state: 'INVALID' };
      if (reserved.has(slug)) return { ok: false, state: 'RESERVED_NAME' };
      const folded = fold(slug);
      if (o.forbiddenSubstrings.some((w) => folded.includes(fold(w)))) return { ok: false, state: 'RESERVED_NAME' };
      const near = (a: string, b: string): boolean => a !== b && Math.abs(a.length - b.length) <= 1 && editDistance(a, b) <= 1;
      if ((o.protectedNames ?? []).some((p) => near(slug, p))) return { ok: false, state: 'REVIEW_REQUIRED' };
      return { ok: true };
    },
  };
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) (dp[0] as number[])[j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    (dp[i] as number[])[j] = Math.min((dp[i - 1] as number[])[j]! + 1, (dp[i] as number[])[j - 1]! + 1, (dp[i - 1] as number[])[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return (dp[a.length] as number[])[b.length] as number;
}

export type HostVerdict = { ok: true; host: string } | { ok: false; reason: 'INVALID_SYNTAX' | 'WILDCARD' | 'HAS_SCHEME_PATH_OR_PORT' | 'IP_LITERAL' | 'SINGLE_LABEL' | 'NUMERIC_TLD' | 'RESERVED_TLD' | 'PLATFORM_ZONE' | 'PUBLIC_SUFFIX_ONLY' | 'MIXED_SCRIPT' };

const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u, /\p{Script=Arabic}/u, /\p{Script=Han}/u];
/** A short built-in list of multi-label public suffixes; unknown suffixes count as one label. The full Public Suffix List is a known limit (documented). */
const MULTI_SUFFIX = new Set(['com.eg', 'org.eg', 'gov.eg', 'edu.eg', 'net.eg', 'com.sa', 'org.sa', 'com.ae', 'co.uk', 'org.uk', 'com.au']);
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost', 'local', 'internal', 'arpa'];

/** Canonical form of a provider-owned host (lower case, A-label, no trailing dot) or the reason it is refused. `allowReservedTlds` is for local/test environments only. */
export function normalizeCustomHost(input: string, platformZones: readonly string[], allowReservedTlds = false): HostVerdict {
  const raw = input.trim();
  if (raw.length === 0 || raw.length > 253) return { ok: false, reason: 'INVALID_SYNTAX' };
  if (raw.includes('*')) return { ok: false, reason: 'WILDCARD' };
  if (/[/?#@\s]|:\/\//.test(raw) || /:\d*$/.test(raw)) return { ok: false, reason: 'HAS_SCHEME_PATH_OR_PORT' };
  if (isIP(raw.replace(/^\[|\]$/g, '')) !== 0) return { ok: false, reason: 'IP_LITERAL' };
  if (/^\d+$/.test(raw.replace(/\.$/, '').split('.').at(-1) ?? '') && raw.includes('.')) return { ok: false, reason: 'NUMERIC_TLD' };
  const ascii = domainToASCII(raw.replace(/\.$/, '')).toLowerCase();
  if (ascii === '') return { ok: false, reason: 'INVALID_SYNTAX' };
  const labels = ascii.split('.');
  if (labels.length < 2) return { ok: false, reason: 'SINGLE_LABEL' };
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return { ok: false, reason: 'INVALID_SYNTAX' };
  const tld = labels[labels.length - 1] as string;
  if (/^\d+$/.test(tld)) return { ok: false, reason: 'NUMERIC_TLD' };
  if (!allowReservedTlds && RESERVED_TLDS.includes(tld)) return { ok: false, reason: 'RESERVED_TLD' };
  for (const z of platformZones) if (ascii === z || ascii.endsWith(`.${z}`)) return { ok: false, reason: 'PLATFORM_ZONE' };
  if (MULTI_SUFFIX.has(ascii)) return { ok: false, reason: 'PUBLIC_SUFFIX_ONLY' };
  for (const label of domainToUnicode(ascii).split('.')) {
    if (SCRIPTS.filter((re) => re.test(label)).length > 1) return { ok: false, reason: 'MIXED_SCRIPT' };
  }
  return { ok: true, host: ascii };
}
