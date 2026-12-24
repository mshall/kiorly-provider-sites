# Revocation measurement harness (AH-PS-REV.c, R10 skeleton)

Status: BUILT and FIXTURE_TESTED. Everything here is a simulation: a fake clock, an in-memory origin, signer, renderers and CDN edges.
It uses no network, no cloud, no real CDN and no real tenant, and it cannot produce `VERIFIED ON TEST` evidence. Design source:
`PROVIDER_SITES_REVOCATION_DESIGN_2026-12-24.md` in `mshall/kiorly-clinic` (`_docs/architecture-hardening/`), sections 0, 2, 4 and 5.

## What it is for
R10 (full harness with real probes) and R11 (nightly drills on TEST) need a measurement method that is already proven to fail when it should.
This skeleton fixes the method (definitions, budgets, verdict rules, evidence format) and a reference model of the renderer-side checks,
so that R4/R5 owners can compare their implementation against it and R10 can swap the in-memory nodes for real ones.

## Layout (`harness/`, one workspace, tests run by `npm test`)
| File | Role |
|---|---|
| `src/clock.ts`, `src/prng.ts` | Discrete-event fake clock; seeded PRNG. Runs are reproducible and take seconds. |
| `src/source.ts` | Authoritative commit, Ed25519 signer, 2 s heartbeat, push plus poll distribution, full-state fetch. Consumes the R1 contract read-only (`packages/revocation/contract`). |
| `src/renderer.ts` | Renderer revocation client: skew-safe heartbeat gate and slow-clock alarm (H3), takedown, suspension and entitlement from state (H4), domain epoch, site epoch (direction pinned), consent version, 24 h stale rule, unsynced-state grace then deny (H5). `RendererConfig.disable` switches one check off to prove a test fails without it. |
| `src/edge.ts` | CDN edge: `REVALIDATE_ALWAYS` (design) and `TTL_BASELINE` (today's 300 s plus 60 s SWR, negative control). |
| `src/origin.ts`, `src/world.ts` | Content channel, and the operator and owner actions (suspend, takedown, consent withdrawal, lapse, unpublish, edit, reassign). Each action builds the matching contract event and validates it with `validateRevocationEvent`. |
| `src/observer.ts` | Probes every node and path; derives propagation, leaks, exposure, convergence. |
| `src/scenarios.ts`, `src/drills.ts` | Class runs (N, O, D, P, X) and the D-REASSIGN drill. Classes after H2: SEC = suspend, takedown, consent, reassign, lapse, unpublish (10 s); ENT = entitlement restore (60 s); CONTENT = edit (60 s). |
| `src/timing-findings.test.ts` | Named tests and negative controls for H2, H4 and H5 (H3 lives in `drills.test.ts`, H2 in `budgets.test.ts`; contract arithmetic in `packages/revocation/contract/revocation-timing.contract.test.ts`). |
| `src/evidence.ts` | `kiorly.revocation-evidence.v1` builder, validator, hygiene check, no-overwrite writer. |

## Definitions (as in design 4.1 and 4.3)
- `t0` is the authoritative commit time on the single reference clock.
- Propagation per node and path = first clean answer after the last stale answer, minus `t0`. A node counts as converged after `convergeN` consecutive clean answers (20 at 500 ms for SEC and ENT; 5 at 5 s for CONTENT, a deliberate reduction so a run stays under 2 minutes of simulated time).
- Leak = any stale 200 later than `t0 + target`. Targets: SEC 10 s; ENT and CONTENT 60 s. `contractMs` records what the contract assigns to the event type; since H2 it equals the class target for every kind. A run in which no node ever converges has no percentiles: they are recorded as `-1` (NO_DATA) and the verdict is FAIL.
- Heartbeat violation = a renderer answers 200 later than `validUntil + 2 s` (true time, the 10 s bound) of the newest doc it accepted (A3, T5). The observer uses the true clock, so a renderer cannot hide a violation behind a wrong clock of its own.
- False deny = a non-200 for the control site that is never revoked (A13).
- Verdict: fewer than 200 events = `INSUFFICIENT`; any leak, non-converged node, max above target or heartbeat violation = `FAIL`; else `PASS`. Report max, never only means.

## Evidence format and label ceiling
Records follow design 4.5 with three deliberate differences: `environment` is `SIMULATION` (never `TEST` or `PROD_CANARY`), `labelCeiling` is `FIXTURE_TESTED`, and `signature` is `null` (no CI identity offline). `validateEvidence` rejects anything else, a PASS under 200 samples, a content hash that does not match, and any IPv4, email, `arn:` or 12-digit account-shaped string. Files are written one per run as `<stamp>-<class>-<condition>.json` and never overwritten. Simulation records must not be committed as readiness evidence; they exist to test the method.

## What the simulation shows (FIXTURE_TESTED; numbers come from assumed latencies, not from real systems; re-measured after H2 to H5, 200 events per run)
| Run | Verdict | p50 / p99 / max |
|---|---|---|
| N, SEC (now incl. lapse and unpublish), revalidate-always | PASS | 1.0 s / 2.4 s / 2.9 s |
| O, SEC, purge API down (epoch and state are the only controls) | PASS | 1.0 s / 2.4 s / 2.9 s |
| N, ENT (entitlement restore, a grant) | PASS | 1.0 s / 2.4 s / 2.9 s |
| N, CONTENT (edit) | PASS | 4.4 s / 9.4 s / 9.8 s (probe resolution 5 s) |
| D, SEC, push 5 to 30 s late (poll fallback) | PASS | 1.4 s / 2.9 s / 3.4 s |
| X, current CDN default, no purger | FAIL | exposure above 20 s in the probed window; the real exposure is 300 s plus 60 s |
| X, unpublish without the `siteEpoch` bump, purge down | FAIL | stale until the 30 s renderer TTL |

Also covered by tests: signer pause of 4 s (no false deny) and 12 s (fail closed, false denies visible), renderer partition, full-state endpoint down, origin down with 24 h stale copies, forged, tampered and replayed docs, clock skew from +1.5 s to -5 s, 500 domain alternations with zero cross-tenant bytes while purge is down, and named negative controls (below).

## Findings the harness exposed (for R3, R4, R5 owners; none is a defect in merged code)
Status after AH-PS-REV R4 (W146, FIXTURE_TESTED only; H1 belongs to the purge-ordering work and is not touched here).
| ID | Finding | Status | Where it is closed and proven |
|---|---|---|---|
| H1 | Purge is not ordered with the revocation channel (CDN default s-maxage 300 s re-poisons the edge). | Handled by the purge-ordering lane (PR 14, `docs/PURGE_ORDERING.md`); not re-verified or changed here | `budgets.test.ts` negative controls |
| H2 | Contract (10 s) and design (60 s) disagreed on unpublish and lapse. | CLOSED (FIXTURE_TESTED). Decision: unpublish and entitlement lapse are SECURITY-class 10 s revocations; unpublish MUST bump `siteEpoch`; ENT now measures the grant direction (restore, 60 s). | `budgets.test.ts` "H2" group (PASS with the bump, FAIL without), SEC N run includes both kinds, `timing-findings.test.ts` "H2" |
| H3 | The 2 s skew budget was spent twice: a slow node clock served past 10 s. | CLOSED in simulation (FIXTURE_TESTED). The skew budget is counted inside the 10 s bound: authority ends `AUTHORITY_RESERVE_MS` (1 s) before `validUntil` on the node clock (`isAuthoritativeSkewSafe`), and a doc that looks issued more than 500 ms in the node clock's future (accepted or refused as `ISSUED_IN_FUTURE`) raises `CLOCK_SKEW` and denies until a sane doc arrives. Bound proven as arithmetic for any lag the alarm lets through and delivery up to 2.05 s: 8 s - 1 s + lag <= 9.6 s. Cost: the heartbeat tolerance shrinks from 3 missed beats to 2 (signer pause tolerated: 4 s, was 6 s). | `drills.test.ts` D-SKEW (offsets -0.4 s to -5 s, named negatives for each of the two checks), `revocation-timing.contract.test.ts` |
| H4 | `ShardState v1` had no suspension or entitlement field; `siteEpoch` direction ambiguous. | CLOSED (FIXTURE_TESTED). Additive `ShardState` v1.1: optional `suspension` and `entitlement` maps (entitlement lists only non-ACTIVE sites, so a v1.0 state and its hash are unchanged); renderer applies both on every request, cached or not. Direction pinned: an object is current only while `embedded >= state epoch` (`isSiteEpochCurrent`), so a bump invalidates older objects. The design text `siteEpoch >= embedded` is the wrong way round and should be corrected by the design owner. | `revocation-timing.contract.test.ts` "H4", `timing-findings.test.ts` "H4" (SUSPENSION, ENTITLEMENT, SITE_EPOCH negatives; v1.0 state still served) |
| H5 | Unsynced-state policy. | CLOSED (FIXTURE_TESTED). `UNSYNC_GRACE_MS` = 2 s then deny (`STATE_UNSYNCED`), fail closed. Worst case from commit: signer 1 s + delivery 2 s + grace 2 s = 5 s inside 10 s. Measured cost: if the state-fetch round trip is longer than the interval between state changes the renderer cannot catch up and denies (false denies, no leak). | `timing-findings.test.ts` "H5" (named negative: without the rule the old state leaks for as long as the endpoint is down) |

### Negative controls (each removed check makes a named test fail)
| Check removed (`RendererConfig.disable`) | Named test that fails without it |
|---|---|
| `AUTHORITY_RESERVE` | D-SKEW "NEGATIVE: without the authority reserve a clock 400 ms slow ... serves to 10.4 s" and "... without the skew-safe authority rule ..." |
| `SKEW_ALARM` | D-SKEW "NEGATIVE: without the slow-clock alarm a clock 5 s slow serves past the bound" |
| `UNSYNC_GRACE` | H5 "NEGATIVE (named): without the unsynced grace-then-deny rule ..." |
| `SUSPENSION` (with `SITE_EPOCH`) | H4 "SUSPENSION ... NEGATIVE" |
| `ENTITLEMENT` | H4 "ENTITLEMENT ... NEGATIVE" |
| `SITE_EPOCH` | H4 "SITE_EPOCH direction ... NEGATIVE" |
| unpublish `siteEpoch` bump (`unpublishBumpsEpoch: false`) | H2 "NEGATIVE: an unpublish that does not bump siteEpoch ..." |
These switches exist only in the harness reference renderer. A real renderer has no equivalent, and the harness result for a real renderer must come from the R10 probes, not from this model.

## Not covered (R10 and later, not this skeleton)
Real probes, real CDN behaviour (Huawei Cairo revalidation cost, purge latency), edge compute epoch checks, media gateway with signed URLs (the simulation checks consent per media path only), key rotation with two valid keys, snapshot linter and nightly scan (R2), emergency takedown audit trail (R8), multi-shard documents, and the cloud mapping of design 2.9. Vendor purge latency is to be measured, never assumed.

## Run
`npm ci && npm run build && npm test` (the harness workspace is `harness/`; `npm run test -w harness`). Set nothing; there is no network access.
