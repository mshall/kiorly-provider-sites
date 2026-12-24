import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '../../packages/revocation/contract/revocation-doc.v1.js';
import type { EventClass } from './types.js';

/**
 * Evidence record, `kiorly.revocation-evidence.v1` (design 4.5). Differences from the design, all deliberate:
 *  - `environment` is `SIMULATION`: the design lists TEST and PROD_CANARY, which need real nodes. A simulation record can never carry a label
 *    above FIXTURE_TESTED (see `labelCeiling`), so it cannot be mistaken for VERIFIED ON TEST.
 *  - `signature` is `null` (UNSIGNED_LOCAL): the CI identity signs real runs; this harness is offline and holds no signing identity.
 *  - `condition` also allows `X` (negative control that is expected to FAIL).
 */
export const EVIDENCE_SCHEMA = 'kiorly.revocation-evidence.v1';
export type Verdict = 'PASS' | 'FAIL' | 'INSUFFICIENT';
export const MIN_SAMPLES_PER_CELL = 200;

export interface Evidence {
  schema: typeof EVIDENCE_SCHEMA;
  runId: string;
  commit: string;
  environment: 'SIMULATION';
  labelCeiling: 'FIXTURE_TESTED';
  cloud: 'NONE';
  cdnMode: string;
  class: EventClass;
  condition: string;
  scenario: string;
  samples: number;
  window: { start: string; end: string };
  clock: { source: 'FAKE_CLOCK'; maxOffsetMs: 0; discarded: 0 };
  metrics: {
    p50: number; p95: number; p99: number; max: number; leakCount: number; leakBytes: number; maxExposureMs: number;
    failClosedRatio: number | null; falseDenyCount: number; heartbeatViolations: number; nonConverged: number;
  };
  targetMs: number;
  verdict: Verdict;
  failures: { node: string; eventRef: string; reason: string }[];
  artifacts: string[];
  contentHash: string;
  signature: null;
}

export function contentHashOf(e: Omit<Evidence, 'contentHash'>): string {
  return `sha256:${createHash('sha256').update(canonicalize(e), 'utf8').digest('hex')}`;
}

export function withHash(e: Omit<Evidence, 'contentHash'>): Evidence { return { ...e, contentHash: contentHashOf(e) }; }

export const isoNoMs = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const fileStamp = (ms: number): string => isoNoMs(ms).replace(/[-:]/g, '').slice(0, 13) + 'Z';
export const evidenceFileName = (e: Evidence): string => `${fileStamp(Date.parse(e.window.start))}-${e.class}-${e.condition}.json`;

export function writeEvidence(dir: string, e: Evidence): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, evidenceFileName(e));
  writeFileSync(path, JSON.stringify(e, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); // never overwrites an earlier run
  return path;
}

const FORBIDDEN = [
  /\b\d{1,3}(\.\d{1,3}){3}\b/, // IPv4
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /\barn:aws/i, /\b\d{12}\b/, // cloud resource names and account-id shaped numbers
];

/** Shape and hygiene check for an evidence record (public repo: synthetic labels only). */
export function validateEvidence(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== 'object') return { ok: false, errors: ['$: object required'] };
  const e = raw as Partial<Evidence>;
  if (e.schema !== EVIDENCE_SCHEMA) errors.push('$.schema');
  if (e.environment !== 'SIMULATION') errors.push('$.environment must be SIMULATION for harness output');
  if (e.labelCeiling !== 'FIXTURE_TESTED') errors.push('$.labelCeiling must be FIXTURE_TESTED');
  if (e.signature !== null) errors.push('$.signature must be null (UNSIGNED_LOCAL)');
  if (!['PASS', 'FAIL', 'INSUFFICIENT'].includes(e.verdict as string)) errors.push('$.verdict');
  if (typeof e.samples !== 'number' || typeof e.targetMs !== 'number') errors.push('$.samples/$.targetMs');
  if (e.verdict === 'PASS' && (typeof e.samples !== 'number' || e.samples < MIN_SAMPLES_PER_CELL)) errors.push('$.verdict: PASS needs >= 200 samples');
  if (typeof e.contentHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(e.contentHash)) errors.push('$.contentHash');
  else {
    const { contentHash, ...rest } = e as Evidence;
    if (contentHashOf(rest) !== contentHash) errors.push('$.contentHash does not match content');
  }
  const text = JSON.stringify(raw);
  for (const re of FORBIDDEN) if (re.test(text)) errors.push(`hygiene: forbidden pattern ${re}`);
  return errors.length ? { ok: false, errors } : { ok: true };
}
