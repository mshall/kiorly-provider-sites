import { forbiddenKeyReason } from '../forbidden.js';

/**
 * Snapshot hygiene linter (revocation design section 2.7, finding F4, criterion A11). It runs in addition to the closed schema and
 * `scanForbidden`: it looks at every string and key of a snapshot for classes of data that must never reach public bytes.
 * Findings never echo the offending value (a log of a lint run must not itself leak what it found).
 */
export type HygieneRule = 'ID_SHAPE' | 'INTERNAL_ID' | 'EMAIL' | 'PHONE' | 'URL_TOKEN' | 'URL_CREDENTIALS' | 'INTERNAL_HOST' | 'MEDICAL' | 'SECRET' | 'FORBIDDEN_KEY' | 'DEPTH';

export interface HygieneFinding { rule: HygieneRule; path: string; message: string }

export interface HygieneOptions {
  /** Contact details the owner declared for publication (the contact block). Exact matches are allowed anywhere; any other email or phone is a finding. */
  declaredContact?: { emails?: readonly string[]; phones?: readonly string[] };
  /** Internal ids the projection read (site, organisation, branch, media ...). Any string containing one of them is a finding. */
  internalIds?: readonly string[];
}

export interface HygieneReport { ok: boolean; findings: HygieneFinding[] }

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const LONG_HEX = /(?<![0-9a-f])[0-9a-f]{24,}(?![0-9a-f])/i;
const PREFIXED_ID = /\b(?:org|organi[sz]ation|branch|site|user|usr|staff|tenant|acct|account|cust|customer|prac|practitioner|svc|service|appt|bkg|pat|patient|consent|rec|row)[_-][0-9a-z]{6,}\b/i;
const DB_SEQ_ID = /\b(?:id|ids)\s*[:=]\s*\d{3,}\b/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\w.])\+?\d[\d\s().-]{5,}\d(?![\w])/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const URL_RE = /\b(?:https?|ftp):\/\/[^\s"'<>]+/gi;
const TOKEN_PARAM = /^(?:token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth|authorization|key|api[_-]?key|apikey|secret|sig|signature|password|pwd|session|sessionid|sid|jwt|code|x-amz-[a-z-]+|x-goog-[a-z-]+|expires|policy|credential)$/i;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_IP = /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const INTERNAL_TLD = /\.(?:internal|local|localhost|lan|corp|intranet|svc|cluster\.local)$/i;
/** Markers of clinical or personal-record content. Deliberately narrow (whole phrases) so ordinary service copy does not trip them. */
const MEDICAL: readonly RegExp[] = [
  /\bMRN\b/, /\bmedical record (?:number|no\.?)\b/i, /\bpatient (?:name|id|number|file|record)\b/i, /\bdate of birth\b/i, /\bDOB\s*[:=]/i,
  /\bICD[- ]?(?:9|10|11)\b/i, /\bdiagnosis\s*[:=]/i, /\bdiagnosed with\b/i, /\bprescribed\b/i, /\bprescription (?:for|no\.?|number)\b/i,
  /\blab results? (?:for|of)\b/i, /\bnational id\b/i, /\bpolicy number\b/i, /\bappointment (?:with|on|at)\s+\d/i, /\bbooking (?:ref|reference|id)\b/i,
];

const normPhone = (s: string): string => s.replace(/[^\d+]/g, '');
const digits = (s: string): number => (s.match(/\d/g) ?? []).length;

function urlFindings(raw: string, path: string, out: HygieneFinding[]): void {
  for (const m of raw.matchAll(URL_RE)) {
    const text = m[0].replace(/[.,;:!?)\]]+$/, '');
    let u: URL;
    try { u = new URL(text); } catch { continue; }
    if (u.username || u.password) out.push({ rule: 'URL_CREDENTIALS', path, message: 'URL carries credentials' });
    for (const [k] of u.searchParams) if (TOKEN_PARAM.test(k)) out.push({ rule: 'URL_TOKEN', path, message: 'URL carries a token, signature or key parameter' });
    const hash = u.hash.replace(/^#/, '');
    if (hash.includes('=')) for (const kv of hash.split('&')) if (TOKEN_PARAM.test(kv.split('=')[0] ?? '')) out.push({ rule: 'URL_TOKEN', path, message: 'URL fragment carries a token' });
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (IPV4.test(host) || host.includes(':') || host === 'localhost' || PRIVATE_IP.test(host) || INTERNAL_TLD.test(host)) out.push({ rule: 'INTERNAL_HOST', path, message: 'URL points at an IP address or internal host' });
  }
}

function stringFindings(s: string, path: string, opts: HygieneOptions, out: HygieneFinding[]): void {
  const emails = new Set((opts.declaredContact?.emails ?? []).map((e) => e.toLowerCase()));
  const phones = new Set((opts.declaredContact?.phones ?? []).map(normPhone));
  if (UUID.test(s) || LONG_HEX.test(s) || PREFIXED_ID.test(s) || DB_SEQ_ID.test(s)) out.push({ rule: 'ID_SHAPE', path, message: 'value has the shape of an internal id' });
  for (const id of opts.internalIds ?? []) if (id.length >= 4 && s.includes(id)) { out.push({ rule: 'INTERNAL_ID', path, message: 'value contains an internal id read by the projection' }); break; }
  for (const m of s.matchAll(EMAIL)) if (!emails.has(m[0].toLowerCase())) { out.push({ rule: 'EMAIL', path, message: 'email address outside the declared contact block' }); break; }
  for (const m of s.matchAll(PHONE)) {
    if (ISO_DATE.test(m[0]) || digits(m[0]) < 7 || phones.has(normPhone(m[0]))) continue;
    out.push({ rule: 'PHONE', path, message: 'phone-number-like value outside the declared contact block' });
    break;
  }
  urlFindings(s, path, out);
  if (JWT_LIKE.test(s) || BEARER.test(s) || PRIVATE_KEY.test(s)) out.push({ rule: 'SECRET', path, message: 'value looks like a token or private key' });
  for (const re of MEDICAL) if (re.test(s)) { out.push({ rule: 'MEDICAL', path, message: 'marker of clinical or personal-record content' }); break; }
}

function walk(v: unknown, path: string, depth: number, opts: HygieneOptions, out: HygieneFinding[]): void {
  if (depth > 32) { out.push({ rule: 'DEPTH', path, message: 'nesting too deep' }); return; }
  if (typeof v === 'string') { stringFindings(v, path, opts, out); return; }
  if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1, opts, out)); return; }
  if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      const r = forbiddenKeyReason(k);
      if (r) out.push({ rule: 'FORBIDDEN_KEY', path: `${path}.${k}`, message: r });
      // Keys are text too: a key that is itself an email, an id or a token would otherwise slip past the value scan.
      const kf: HygieneFinding[] = [];
      stringFindings(k, `${path}.${k}`, opts, kf);
      out.push(...kf.map((f) => ({ ...f, message: `key: ${f.message}` })));
      walk(x, `${path}.${k}`, depth + 1, opts, out);
    }
  }
}

/** Lint one snapshot (or any public projection). `ok` is true only when there are no findings. Never throws on hostile input. */
export function lintSnapshot(snapshot: unknown, opts: HygieneOptions = {}): HygieneReport {
  const findings: HygieneFinding[] = [];
  walk(snapshot, '$', 0, opts, findings);
  return { ok: findings.length === 0, findings };
}

/** Publish gate: throws with rule names and paths only (no values) when the snapshot is not hygienic. */
export function assertHygienic(snapshot: unknown, opts: HygieneOptions = {}): void {
  const r = lintSnapshot(snapshot, opts);
  if (!r.ok) throw new Error(`snapshot hygiene failed: ${r.findings.map((f) => `${f.rule} at ${f.path}`).join('; ')}`);
}

export interface ScanEntry { label: string; snapshot: unknown; opts?: HygieneOptions }
export interface ScanResult { scanned: number; failing: { label: string; findings: HygieneFinding[] }[]; ok: boolean }

/** Nightly scan of live snapshots (criterion A11): any failing entry means the scan fails and must page. `label` is a public ref, never an internal id. */
export function scanSnapshots(entries: Iterable<ScanEntry>): ScanResult {
  let scanned = 0;
  const failing: ScanResult['failing'] = [];
  for (const e of entries) {
    scanned += 1;
    const r = lintSnapshot(e.snapshot, e.opts);
    if (!r.ok) failing.push({ label: e.label, findings: r.findings });
  }
  return { scanned, failing, ok: failing.length === 0 };
}
