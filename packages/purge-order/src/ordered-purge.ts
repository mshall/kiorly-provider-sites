/**
 * Purge-after-revocation ordering (AH-PS-REV R5, harness finding H1).
 *
 * Rule: a CDN purge for a commit is issued ONLY after (1) the commit exists (revocation-first) and (2) every renderer instance
 * already answers from the post-commit state (renderer-visible gate). A purge that lands earlier lets the next request refill the
 * edge with the page the renderer still thinks is valid, for the whole s-maxage. After the purge a retrieval check (probe through
 * every edge) must be clean for N consecutive runs before the job is `confirmed`. Any failure ends in a non-confirmed, fail-closed
 * state with an alarm; nothing here ever reports success it did not observe.
 *
 * Transport-neutral and cloud-neutral: every effect goes through `PurgePorts`. Callback style so a discrete-event fake clock can drive it
 * (the revocation harness) and a Promise wrapper can drive it in production. No network, no cloud SDK, no timers of its own.
 */

export type PurgeState =
  | 'WAITING_RENDERERS' | 'PURGING' | 'VERIFYING'
  | 'CONFIRMED' | 'GATE_TIMEOUT' | 'PURGE_FAILED' | 'UNCONFIRMED';

export type PurgeAlarm = 'GATE_TIMEOUT' | 'PURGE_FAILED' | 'UNCONFIRMED';

/** Proof that the authoritative change is already committed. A purge job cannot exist without it (revocation first). */
export interface CommitProof { readonly committedAtMs: number }

export interface PurgeJobInput {
  readonly jobRef: string;
  /** Opaque site handle (`pub_...`), never a tenant or patient identifier. */
  readonly siteRef: string;
  readonly commit: CommitProof;
  /** Opaque target handles (paths or media handles); the adapter maps them to CDN objects. */
  readonly targets: readonly string[];
}

export type Cb<T> = (r: T) => void;

export interface PurgePorts {
  now(): number;
  after(ms: number, fn: () => void): void;
  /** Renderer-local cache eviction (no CDN, safe at any time: the renderer re-checks revocation state on every request). */
  evictRendererCaches(job: PurgeJobInput): void;
  /** Gate. `ok` only when EVERY renderer instance answers with the post-commit state (a stale 200 from any instance means not ok). */
  renderersShowCommit(job: PurgeJobInput, cb: Cb<{ ok: boolean }>): void;
  /** One vendor purge call. `ok:false` is any error or timeout. */
  purgeCdn(job: PurgeJobInput, cb: Cb<{ ok: true } | { ok: false; error: string }>): void;
  /** Retrieval check: request through every edge; `stale` counts answers that still show pre-commit state. `probed` must be > 0. */
  probeEdges(job: PurgeJobInput, cb: Cb<{ probed: number; stale: number }>): void;
}

export interface PurgeOrderConfig {
  gatePollMs: number;
  gateTimeoutMs: number;
  purgeAttempts: number;
  purgeBackoffMs: number;
  verifyPollMs: number;
  /** Consecutive clean retrieval runs required before CONFIRMED. Must be at least 1. */
  verifyCleanRuns: number;
  verifyTimeoutMs: number;
  /** While retrieval stays dirty, issue another purge this often (vendor purges can be lost or slow), at most `maxRepurge` times. */
  repurgeAfterMs: number;
  maxRepurge: number;
}

export const DEFAULT_PURGE_ORDER: PurgeOrderConfig = {
  gatePollMs: 250, gateTimeoutMs: 30_000, purgeAttempts: 4, purgeBackoffMs: 500,
  verifyPollMs: 500, verifyCleanRuns: 3, verifyTimeoutMs: 120_000, repurgeAfterMs: 15_000, maxRepurge: 2,
};

export interface PurgeTimeline {
  committedAtMs: number;
  gatePassedAtMs?: number;
  /** First vendor purge call. Always >= gatePassedAtMs. */
  firstPurgeAtMs?: number;
  purgeAckedAtMs?: number;
  confirmedAtMs?: number;
}

export interface PurgeOutcome {
  jobRef: string;
  state: PurgeState;
  /** True only when the retrieval check was clean `verifyCleanRuns` times in a row after an acknowledged purge. */
  confirmed: boolean;
  /** Every non-confirmed end state is fail closed: the job stays visible, alarms, and never reports success. */
  failClosed: boolean;
  alarm?: PurgeAlarm;
  reason: string;
  timeline: PurgeTimeline;
  purgeCalls: number;
  /** Stale answers seen by the retrieval check after the first purge call (diagnostic). */
  staleAfterPurge: number;
}

export class PurgeOrderError extends Error {
  constructor(readonly code: 'NOT_COMMITTED' | 'BAD_CONFIG' | 'ORDER_VIOLATION', message: string) { super(message); this.name = 'PurgeOrderError'; }
}

export function validateConfig(c: PurgeOrderConfig): void {
  const pos = (k: keyof PurgeOrderConfig, min = 1): void => {
    const v = c[k];
    if (!Number.isFinite(v) || v < min) throw new PurgeOrderError('BAD_CONFIG', `${k} must be a number >= ${min}`);
  };
  pos('gatePollMs'); pos('gateTimeoutMs'); pos('purgeAttempts'); pos('purgeBackoffMs', 0); pos('verifyPollMs');
  pos('verifyCleanRuns'); // a purge can never be confirmed without at least one clean retrieval check
  pos('verifyTimeoutMs'); pos('repurgeAfterMs'); pos('maxRepurge', 0);
}

/** Throws unless the recorded timeline obeys the ordering rule. Used by tests, drills and any audit of stored outcomes. */
export function assertOrdered(o: PurgeOutcome): void {
  const t = o.timeline;
  if (t.firstPurgeAtMs !== undefined) {
    if (t.gatePassedAtMs === undefined || t.firstPurgeAtMs < t.gatePassedAtMs) throw new PurgeOrderError('ORDER_VIOLATION', 'purge issued before renderers showed the commit');
    if (t.gatePassedAtMs < t.committedAtMs) throw new PurgeOrderError('ORDER_VIOLATION', 'gate passed before the commit');
  }
  if (o.confirmed && (t.purgeAckedAtMs === undefined || t.confirmedAtMs === undefined || t.firstPurgeAtMs === undefined)) {
    throw new PurgeOrderError('ORDER_VIOLATION', 'confirmed without an acknowledged purge and a retrieval check');
  }
}

/**
 * Starts one job. `onDone` is called exactly once. Throws `NOT_COMMITTED` synchronously when the commit proof is missing or in the future.
 */
export function runOrderedPurge(job: PurgeJobInput, ports: PurgePorts, onDone: Cb<PurgeOutcome>, cfg: PurgeOrderConfig = DEFAULT_PURGE_ORDER): void {
  validateConfig(cfg);
  const t0 = ports.now();
  const c = job.commit?.committedAtMs;
  if (typeof c !== 'number' || !Number.isFinite(c) || c > t0) throw new PurgeOrderError('NOT_COMMITTED', 'a purge job needs a commit that already happened (revocation first)');

  const timeline: PurgeTimeline = { committedAtMs: c };
  let state: PurgeState = 'WAITING_RENDERERS';
  let purgeCalls = 0;
  let staleAfterPurge = 0;
  let finished = false;

  const finish = (s: PurgeState, reason: string, alarm?: PurgeAlarm): void => {
    if (finished) return;
    finished = true;
    state = s;
    const confirmed = s === 'CONFIRMED';
    onDone({ jobRef: job.jobRef, state, confirmed, failClosed: !confirmed, ...(alarm ? { alarm } : {}), reason, timeline: { ...timeline }, purgeCalls, staleAfterPurge });
  };

  ports.evictRendererCaches(job);

  // 1) Gate: renderers must already answer from the post-commit state.
  const gateDeadline = t0 + cfg.gateTimeoutMs;
  const gate = (): void => {
    ports.renderersShowCommit(job, (r) => {
      if (finished) return;
      if (r.ok) { timeline.gatePassedAtMs = ports.now(); return purge(1); }
      if (ports.now() + cfg.gatePollMs > gateDeadline) return finish('GATE_TIMEOUT', 'renderers did not show the commit in time; no purge was issued', 'GATE_TIMEOUT');
      ports.after(cfg.gatePollMs, gate);
    });
  };

  // 2) Purge with bounded retries. Failure is fail closed, never "assume it worked".
  const purge = (attempt: number): void => {
    state = 'PURGING';
    timeline.firstPurgeAtMs ??= ports.now();
    purgeCalls++;
    ports.purgeCdn(job, (r) => {
      if (finished) return;
      if (r.ok) { timeline.purgeAckedAtMs ??= ports.now(); return verify(); }
      if (attempt >= cfg.purgeAttempts) {
        // One last look so the operator knows whether visitors are exposed; it can never turn this into CONFIRMED.
        return ports.probeEdges(job, (p) => finish('PURGE_FAILED', `cdn purge failed ${attempt} times (${r.error}); retrieval ${p.stale === 0 && p.probed > 0 ? 'looks clean (cache policy is carrying it)' : 'NOT clean'}`, 'PURGE_FAILED'));
      }
      ports.after(cfg.purgeBackoffMs * 2 ** (attempt - 1), () => purge(attempt + 1));
    });
  };

  // 3) Retrieval check through the edges, N clean runs in a row.
  const verify = (): void => {
    state = 'VERIFYING';
    const deadline = (timeline.purgeAckedAtMs ?? ports.now()) + cfg.verifyTimeoutMs;
    let clean = 0;
    let lastPurgeAt = ports.now();
    let repurges = 0;
    const tick = (): void => {
      ports.probeEdges(job, (p) => {
        if (finished) return;
        if (p.probed > 0 && p.stale === 0) clean++;
        else { clean = 0; staleAfterPurge += p.stale; } // probed 0 is not clean: no evidence
        if (clean >= cfg.verifyCleanRuns) { timeline.confirmedAtMs = ports.now(); return finish('CONFIRMED', 'retrieval check clean after an acknowledged purge'); }
        if (ports.now() + cfg.verifyPollMs > deadline) return finish('UNCONFIRMED', 'retrieval check never became clean in time', 'UNCONFIRMED');
        if (clean === 0 && repurges < cfg.maxRepurge && ports.now() - lastPurgeAt >= cfg.repurgeAfterMs) {
          repurges++; lastPurgeAt = ports.now(); purgeCalls++;
          ports.purgeCdn(job, () => { /* result checked by the next retrieval run, not trusted */ });
        }
        ports.after(cfg.verifyPollMs, tick);
      });
    };
    tick();
  };

  gate();
}
