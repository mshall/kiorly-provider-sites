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
| `src/renderer.ts` | Renderer revocation client: heartbeat gate, takedown, domain epoch, site epoch, consent version, entitlement, 24 h stale rule, unsynced-state grace. |
| `src/edge.ts` | CDN edge: `REVALIDATE_ALWAYS` (design) and `TTL_BASELINE` (today's 300 s plus 60 s SWR, negative control). |
| `src/origin.ts`, `src/world.ts` | Content channel, and the operator and owner actions (suspend, takedown, consent withdrawal, lapse, unpublish, edit, reassign). Each action builds the matching contract event and validates it with `validateRevocationEvent`. |
| `src/observer.ts` | Probes every node and path; derives propagation, leaks, exposure, convergence. |
| `src/scenarios.ts`, `src/drills.ts` | Class runs (N, O, D, P, X) and the D-REASSIGN drill. |
| `src/evidence.ts` | `kiorly.revocation-evidence.v1` builder, validator, hygiene check, no-overwrite writer. |

## Definitions (as in design 4.1 and 4.3)
- `t0` is the authoritative commit time on the single reference clock.
- Propagation per node and path = first clean answer after the last stale answer, minus `t0`. A node counts as converged after `convergeN` consecutive clean answers (20 at 500 ms for SEC and ENT; 5 at 5 s for CONTENT, a deliberate reduction so a run stays under 2 minutes of simulated time).
- Leak = any stale 200 later than `t0 + target`. Targets: SEC 10 s; ENT and CONTENT 60 s. `contractMs` records what the contract assigns to the event type; it differs for lapse and unpublish (finding H2).
- Heartbeat violation = a renderer answers 200 later than `validUntil + 2 s` of the newest doc it accepted (A3, T5).
- False deny = a non-200 for the control site that is never revoked (A13).
- Verdict: fewer than 200 events = `INSUFFICIENT`; any leak, non-converged node, max above target or heartbeat violation = `FAIL`; else `PASS`. Report max, never only means.

## Evidence format and label ceiling
Records follow design 4.5 with three deliberate differences: `environment` is `SIMULATION` (never `TEST` or `PROD_CANARY`), `labelCeiling` is `FIXTURE_TESTED`, and `signature` is `null` (no CI identity offline). `validateEvidence` rejects anything else, a PASS under 200 samples, a content hash that does not match, and any IPv4, email, `arn:` or 12-digit account-shaped string. Files are written one per run as `<stamp>-<class>-<condition>.json` and never overwritten. Simulation records must not be committed as readiness evidence; they exist to test the method.

## What the simulation shows (FIXTURE_TESTED; numbers come from assumed latencies, not from real systems)
| Run (200 events) | Verdict | p50 / p99 / max |
|---|---|---|
| N, SEC, revalidate-always | PASS | 1.3 s / 2.4 s / 2.9 s |
| N, ENT | PASS | 1.0 s / 2.4 s / 3.4 s |
| N, CONTENT | PASS | 4.5 s / 9.4 s / 9.8 s (probe resolution 5 s) |
| D, push 5 to 30 s late (poll fallback) | PASS | 1.4 s / 2.9 s / 3.4 s |
| O, purge API down, CONTENT | PASS | 29.8 s / 33.5 s / 33.6 s (bounded by the 30 s renderer TTL) |
| X, current CDN default, no purger | FAIL | exposure above 20 s in the probed window; the real exposure is 300 s plus 60 s |

Also covered by tests: signer pause of 6 s (no false deny) and 12 s (fail closed, false denies visible), renderer partition, full-state endpoint down, origin down with 24 h stale copies, forged, tampered and replayed docs, clock skew, 500 domain alternations with zero cross-tenant bytes while purge is down, and mutation checks (removing the domain-epoch, site-epoch, consent or heartbeat check makes named tests fail).

## Findings the harness exposed (for R3, R4, R5 owners; none is a defect in merged code)
| ID | Finding | Evidence |
|---|---|---|
| H1 | Purge is not ordered with the revocation channel. With the CDN default (s-maxage 300 s), a purge that lands before the renderer knows the revocation lets the next request re-fill the edge with the revoked page for the full s-maxage. A purger that works in 0.5 to 5 s leaks; the same purger delayed to 4 to 6 s passes. Revalidate-always does not depend on purge. | `budgets.test.ts` negative control |
| H2 | Contract versus design: the contract treats `site.unpublished` and `entitlement.changed` to LAPSED as revocations (10 s); the design treats unpublish as CONTENT (60 s) and lapse as ENT (60 s). Unpublish with purge down takes up to the 30 s renderer TTL, so it misses 10 s unless it bumps `siteEpoch` (`unpublishBumpsEpoch`). Decide which reading is binding; the harness measures both. | `budgets.test.ts`, last group |
| H3 | Skew budget is spent twice. The 10 s bound is `validUntil + 2 s`; a renderer whose clock runs slow by L serves L longer than 10 s. Only an NTP or doc-offset alarm tighter than the skew budget closes this. | `drills.test.ts` D-SKEW |
| H4 | `ShardState v1` has no suspension or entitlement field. The harness models suspension as a takedown record plus a `siteEpoch` bump and lapse as a `siteEpoch` bump plus an origin re-read. Design 2.4 item 4 writes `siteEpoch >= embedded epoch`; the harness requires the cached object's epoch to be at least the state epoch (otherwise a bump invalidates nothing). R3/R4 should confirm the direction. | `renderer.ts` `valid()` |
| H5 | A doc with a new `stateRoot` needs a full fetch. If the renderer kept serving old state until the fetch succeeds, an unreachable state endpoint would leak without bound while docs still arrive. The harness uses a 2 s grace, then denies (`STATE_UNSYNCED`). Worst case then adds up to 1 s (signer) + 2 s (delivery) + 2 s (grace). | `budgets.test.ts` state-fetch-down |

## Not covered (R10 and later, not this skeleton)
Real probes, real CDN behaviour (Huawei Cairo revalidation cost, purge latency), edge compute epoch checks, media gateway with signed URLs (the simulation checks consent per media path only), key rotation with two valid keys, snapshot linter and nightly scan (R2), emergency takedown audit trail (R8), multi-shard documents, and the cloud mapping of design 2.9. Vendor purge latency is to be measured, never assumed.

## Run
`npm ci && npm run build && npm test` (the harness workspace is `harness/`; `npm run test -w harness`). Set nothing; there is no network access.
