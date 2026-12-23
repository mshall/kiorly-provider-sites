/**
 * Fields and values that must never appear in a published snapshot (design section 5.2: the public projection has no ids, refs,
 * consent refs, draft or author data; no patient, booking, clinical or credential data). The scan is recursive and runs in
 * addition to the closed schema, so a future schema edit cannot quietly admit one of these.
 */
const FORBIDDEN_KEY_STEMS = [
  'patient', 'booking', 'appointment', 'encounter', 'visit', 'diagnos', 'prescription', 'medication', 'clinical', 'medicalrecord',
  'labresult', 'insurance', 'nationalid', 'passport',
  'password', 'secret', 'token', 'apikey', 'credential', 'authorization', 'cookie', 'session', 'privatekey',
  'organizationid', 'organisationid', 'branchid', 'tenantid', 'userid', 'accountid', 'providerid', 'customerid',
  'consentref', 'draft', 'author', 'editor', 'internal',
] as const;

const normalize = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');
/** `id`, `fooId`, `foo_id`, `foo-id` are internal identifiers. (`publicRef` and friends are the opaque public handles.) */
const isIdKey = (key: string): boolean => /^(id|ID)$|[_-](id|ID)$|[a-z0-9]Id$|[A-Z]ID$/.test(key);

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i;

export function forbiddenKeyReason(key: string): string | null {
  const n = normalize(key);
  for (const stem of FORBIDDEN_KEY_STEMS) if (n.includes(stem)) return `forbidden field name (${stem})`;
  if (isIdKey(key)) return 'forbidden field name (internal id)';
  return null;
}

export function forbiddenValueReason(value: string): string | null {
  if (UUID.test(value)) return 'forbidden value (internal id shaped)';
  if (JWT_LIKE.test(value) || BEARER.test(value)) return 'forbidden value (token shaped)';
  if (PRIVATE_KEY.test(value)) return 'forbidden value (private key)';
  return null;
}

/** Returns one error per offending path. Walks objects and arrays; depth-limited so a hostile input cannot exhaust the stack. */
export function scanForbidden(value: unknown, path = '$', depth = 0): string[] {
  if (depth > 32) return [`${path}: nesting too deep`];
  if (typeof value === 'string') {
    const r = forbiddenValueReason(value);
    return r ? [`${path}: ${r}`] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => scanForbidden(v, `${path}[${i}]`, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      const r = forbiddenKeyReason(k);
      if (r) out.push(`${path}.${k}: ${r}`);
      out.push(...scanForbidden(v, `${path}.${k}`, depth + 1));
    }
    return out;
  }
  return [];
}
