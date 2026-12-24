# Revocation security review checklist (A1 to A14), R12 preparation

Purpose: the reviewer's worksheet for the independent security review that gates P4 (design section 5 and 6, row R12). Nothing is signed off here:
`Status` starts as `NOT STARTED` and moves only on evidence. `FIXTURE_TESTED` below means the simulation passes the named drill; it is NOT `VERIFIED ON TEST` and does not satisfy the P4 gate. Labels: `VERIFIED ON TEST` needs real TEST runs; the simulation can reach at most `FIXTURE_TESTED`
(see `REVOCATION_HARNESS.md`). P4 production cutover stays blocked until A1 to A14 are `VERIFIED ON TEST` and R12 is recorded. The founder gate for production launch authorization is not granted by this document.

Design source: `PROVIDER_SITES_REVOCATION_DESIGN_2026-12-24.md` (`mshall/kiorly-clinic`, `_docs/architecture-hardening/`). Threat IDs T1 to T15 are from its section 3.

## How to use
1. For each row, run the check on TEST, attach the evidence file or run link (evidence records, not screenshots), and set `Status`.
2. Record the reviewer, the commit under review and the date in the sign-off block. A finding that is not closed needs either a fix or a risk acceptance by the founder (A14).
3. Evidence files hold synthetic labels only. No real tenant, host, address, account id or personal data in this repository.

## Checklist
| # | Criterion (pass rule) | Threats | Harness drill that rehearses it (FIXTURE_TESTED) | Real-system check for `VERIFIED ON TEST` | Reviewer questions | Status |
|---|---|---|---|---|---|---|
| A1 | SEC propagation (suspend, takedown, consent withdrawal, reassign or detach), normal: p99 <= 5 s, max <= 10 s, leak 0, >= 200 events per class | T1, T2, T6 | `budgets.test.ts` N, SEC | Probe fleet plus event injector through the real operator path, per node class, per cloud | Is `t0` the database commit time from one clock? Are all node classes probed (edge, renderer, media gateway)? | FIXTURE_TESTED (SEC N: max 2.9 s, p99 2.4 s, 0 leaks, 200 events incl. lapse and unpublish); real probes NOT STARTED |
| A2 | SEC under delayed events and DB lag: max <= 10 s or fail closed, leak 0 | T3, T5 | D, push late, push dropped, signer pause | Broker delay 5 s and 30 s, out of order, duplicated; replica lag 10 s | What happens when the commit is visible to the signer later than 10 s? (Must fail closed, not serve.) | FIXTURE_TESTED (push late 5 to 30 s: max 3.4 s; push dropped; signer pause 4 s no false deny, 12 s fails closed); real broker and replica lag NOT STARTED |
| A3 | SEC under revocation-source outage or partition: nothing served later than 10 s after `t0` or after the last valid heartbeat + 2 s; fail-closed ratio 100 % after the bound | T5, T12 | P, partition; heartbeat violation counter | Partition renderers from the source, loss 10 to 30 %, DNS and TLS failure, slow answers 2 to 6 s | Is the dead-man check evaluated on every request, including cache hits and range requests? | FIXTURE_TESTED (partition, 0 heartbeat violations; slow clocks -0.4 s to -5 s inside the bound, H3); real partition NOT STARTED |
| A4 | CONTENT propagation: p99 <= 30 s, max <= 60 s; with purge API down still <= 60 s | T15 | N, CONTENT; O, purge down | Publish, edit, unpublish, delete under load; purge API disabled and throttled | Does any tier cache HTML without revalidating (finding H1)? Which reading of unpublish is binding (finding H2)? | FIXTURE_TESTED (CONTENT max 9.8 s; purge down still inside 60 s; unpublish moved to SEC, H2); H1 purge ordering: see PR 14 |
| A5 | ENT propagation: max <= 60 s, no tenant content afterwards | T15 | N, ENT; epoch is the control with purge down | Lapse and restore on TEST | Does restore serve the sealed snapshot again only after the epoch is ACTIVE? | FIXTURE_TESTED (restore max 2.9 s; lapse denied from state with purge down; restore served only after state ACTIVE, H4); real TEST NOT STARTED |
| A6 | Domain reassignment: zero previous-tenant bytes in 500 alternations and in every drill; tenant tag always the current tenant | T6, T7 | `drills.test.ts` D-REASSIGN (500) | 500 alternations on two synthetic tenants, byte comparison against fixtures, TLS certificate per tenant removed on detach | Can any cache key omit tenant tag, host or domain epoch? Is the host unserved between bindings? | FIXTURE_TESTED (500 alternations, 0 cross-tenant bytes, purge down); real tenants and TLS NOT STARTED |
| A7 | Media: original, derivative, signed URL, range request and CDN copy denied <= 10 s after withdrawal; derivative deletion <= 5 min; no media URL answers 200 after the epoch | T1, T14 | consent path in SEC runs (page and media path only) | Media gateway tests including range requests and a stolen, still unexpired signed URL | Is the original bucket private? Does the gateway check consent version on every request, not at URL expiry? | NOT STARTED (gateway is R6) |
| A8 | 24 h stale window: with origin down, content only under a fresh heartbeat; revocation during the outage denies <= 10 s | T2, T5 | O, stale override (stale path asserted to be exercised) | D-STALE-OVERRIDE on TEST with a 24 h snapshot | Is any stale-if-error header set on a tier that does not check the heartbeat? | FIXTURE_TESTED (stale path exercised, revocation still denies in 10 s); real 24 h snapshot NOT STARTED |
| A9 | Fail closed: consent unknown, authorization unknown, ambiguous host, stale heartbeat, bad signature, sequence regression: always deny, `no-store` | T3, T4, T8 | forge, tamper, replay tests; unsynced state; unknown consent is not consent | Drill each condition on the real renderer; check response headers | Does any error path default to serving? Do denials carry `no-store`? | FIXTURE_TESTED (forged, tampered, replayed, unsynced after 2 s grace H5, unknown consent, CLOCK_SKEW H3: all deny); real renderer headers NOT STARTED |
| A10 | Channel integrity: forged, replayed and rolled-back docs rejected 100 %; key rotation without a denial spike | T3, T4 | `drills.test.ts` D-FORGE, D-REPLAY | Rotation drill with two valid `keyId`s; signer key only in KMS or HSM, never on a renderer | Who can sign? Is signer isolation (separate account or role) real? | FIXTURE_TESTED (forgery, replay, rollback rejected; key rotation vectors in contract tests); KMS isolation NOT STARTED |
| A11 | Snapshot hygiene: linter finds 0 forbidden classes in all live snapshots; a hit blocks publish and pages | T9 | none (R2) | Linter in CI over fixtures plus nightly scan of live snapshots | Do public bytes contain internal ids, staff ids, organisation ids, emails, phone numbers outside the contact block? | NOT STARTED (R2) |
| A12 | Takedown path: operator action audited (actor, scope, reason code, time), step-up enforced, release separately approved; propagation recorded | T10 | none (R8) | Operator takedown on TEST with audit entry and MFA step-up; release by a second approver | Is there a closed reason list with no free text? Can an operator target a competitor without review? | NOT STARTED (R8) |
| A13 | Availability cost: false denies 0 in steady state; signer failover <= 4 s with no site denied | T13 | control-site probes; signer pause of 6 s shows 0 false denies | Kill one signer, one zone, the broker | Is the 12 s pause behaviour (all sites denied) an accepted founder-level cost? (Design section 7.) | FIXTURE_TESTED (control-site false denies 0 in steady state; signer pause 4 s no false deny; failover bound 4 s is now the tolerated pause, down from 6 s because of H3); the 12 s cost and the state-fetch chase cost need the founder-level acceptance of design section 7 |
| A14 | Independent review recorded; findings closed or risk-accepted by the founder before P4 | all | this checklist | Reviewer sign-off below | Were the harness findings H1 to H5 resolved or accepted? (H2 to H5 closed in simulation by AH-PS-REV R4; H1 is the purge-ordering lane's, see PR 14) | NOT STARTED (no reviewer, no sign-off) |

## Cross-cutting checks the reviewer should run regardless of the table
- Cache keys: every tier includes tenant tag, host, site id, publication version, domain epoch, locale and path hash (design 2.8); none is built from `Host` or `X-Forwarded-*` headers (T8).
- No vendor feature is assumed on both clouds without a probe (design 2.9). Purge latency is measured, never trusted, and no control depends only on purge (finding H1).
- Evidence integrity: records carry `environment`, a content hash and a CI signature on real runs; a simulation record is never presented as TEST evidence.
- Logs and evidence contain synthetic labels only; no real host, address, account id or personal data in the public repository.
- Out of scope, stated plainly: copies a visitor already saved, third-party scrapers and web archives, browser history.

## Findings from the simulation to put in front of the reviewer
H1 purge not ordered with the revocation channel (purge-ordering lane, PR 14, `docs/PURGE_ORDERING.md`; not re-verified here); H2 unpublish and lapse are 10 s with an epoch bump (closed, FIXTURE_TESTED); H3 skew budget inside the 10 s bound with a slow-clock alarm (closed, FIXTURE_TESTED; the heartbeat tolerance dropped from 3 to 2 missed beats); H4 `ShardState` v1.1 suspension and entitlement fields and the pinned `siteEpoch` direction (closed, FIXTURE_TESTED; the design text has the direction reversed); H5 2 s unsynced grace then deny (closed, FIXTURE_TESTED). Details and test names: `REVOCATION_HARNESS.md`.

## Sign-off block (to be filled by the reviewer; empty here)
| Field | Value |
|---|---|
| Reviewer | |
| Commit reviewed | |
| TEST evidence run ids | |
| Open findings and owners | |
| Risk acceptances (founder) | |
| Date | |
