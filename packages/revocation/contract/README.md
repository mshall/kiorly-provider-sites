# Revocation contract tests (R1)

Contract tests for `RevocationDoc v1` (design `PROVIDER_SITES_REVOCATION_DESIGN_2026-12-24`, section 2.2; plan item AH-PS-REV.a R1).
They run with the normal `npm test` (vitest, no network, no extra CI job, no new dependency) and are covered by `npm run typecheck`.
They are not built into `dist/`.

## What is pinned
| Area | Tests |
|---|---|
| Schema | exact field set, no free text or unknown fields, integer-only numbers, hash and handle patterns, validity <= 8 s |
| Canonical encoding | sorted keys, compact, byte-exact vector, domain-separation prefix `kiorly.revocation-doc.v1` |
| Signatures | Ed25519 vectors (deterministic), forgery, field tamper, bit flip, unknown key, key rotation with two valid keys, wrong shard |
| `seq` rules | start at 1, `seq + 1` with matching `prevHash`, gap means full refetch, rollback refused, idempotent same bytes, fork refused |
| Heartbeat | 2 s beat, 8 s validity, 2 s skew: authoritative at most 10 s after issue, then fail-closed; future-dated and expired-on-arrival refused |
| `stateRoot` | order independent, any missed event changes it |
| Hygiene | fixtures synthetic only (fake key derived from a public label, example hosts, no ids, IPs or emails) |

Every rejection must be `failClosed: true`: the renderer keeps its previous state and answers the generic not-found, never content.

## Files
- `revocation-doc.v1.ts`: a LOCAL COPY of the contract shape plus a reference acceptance function (`evaluateDoc`). Test-only.
- `vectors.ts`: synthetic keys, doc and chain builders.
- `revocation-doc.contract.test.ts`: the tests.

## Dependency (recorded, not edited here)
The authoritative contract belongs to the signer owner (R3; `kiorly-contracts` or `kiorly-backend-components` once published). When it is
published, point these tests at the published package, keep the pinned vectors (they are the cross-implementation check) and delete
`revocation-doc.v1.ts`. Choices made here that the owner must confirm: integer epoch-millisecond timestamps, `shard` 0..4095, `keyId` as
`key_<handle>`, `prevHash` of seq 1 = all-zero hash, `sig` as unpadded base64url, signing input = prefix + canonical doc.

## Not covered (later items)
Signer, state store, renderer client, CDN behaviour and the live drills (D-*) are R3 to R11.

## Timing rules and `ShardState` v1.1 (AH-PS-REV R4, findings H2 to H5)
Additive; v1.0 docs, states and vectors are unchanged. Tests: `revocation-timing.contract.test.ts`; behaviour in the harness (`docs/REVOCATION_HARNESS.md`).
| Rule | Value |
|---|---|
| Authority (H3) | A renderer trusts a doc only until `validUntil - AUTHORITY_RESERVE_MS` (1 s) on its own clock: `isAuthoritativeSkewSafe`. `isAuthoritative` (validUntil + 2 s) is deprecated: a node whose clock is slow by L serves until 10 s + L. |
| Slow-clock alarm (H3) | A valid doc that looks issued more than `SKEW_ALARM_SLOW_MS` (500 ms) in the node clock's future, accepted or refused as `ISSUED_IN_FUTURE`, means the clock is slow: deny (`CLOCK_SKEW`) until a sane doc arrives. Bound: `worstServeAfterIssueMs`. |
| `ShardState` v1.1 (H4) | Optional `suspension` (site id to reason) and `entitlement` (site id to `LAPSED` or `SUSPENDED`; ACTIVE sites are absent). Checked on every request, including cache hits: `siteDenyReason`. |
| `siteEpoch` direction (H4) | An object is current only while `embedded >= state epoch`: `isSiteEpochCurrent`. Epochs only grow, so a bump invalidates older objects. |
| Unsynced state (H5) | After a doc announces a new `stateRoot` the old state may be used for `UNSYNC_GRACE_MS` (2 s), then deny: `unsyncExpired`. |
| Event classes (H2) | Unpublish and entitlement lapse are SECURITY-class (10 s); unpublish MUST bump `siteEpoch`. |
