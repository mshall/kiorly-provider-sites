# Purge ordering and purge-independent cache policy (AH-PS-REV R5, harness finding H1)

Status: BUILT and FIXTURE_TESTED. Simulation only (fake clock, in-memory edges and renderers from `harness/`). No real CDN, no cloud, no deploy.
Package: `packages/purge-order` (`@kiorly/provider-sites-purge-order`). Harness extension: `harness/src/purge-ordering.ts`, `harness/src/stale.ts`, tests in `harness/src/purge-ordering.test.ts`.

## The problem (H1)
With the CDN default (`s-maxage` 300 s plus 60 s stale-while-revalidate) a purge that lands before the renderer knows about the revocation is useless:
the next visitor request refills the edge with the page the renderer still considers valid, and that copy lives for the full s-maxage.
A purger that finishes in 0.5 to 5 s leaks; the same purger delayed to 4 to 6 s passes. Purge ordering, not purge speed, decides.

## Rule (implemented in `runOrderedPurge`)
1. **Commit first.** A purge job cannot be created without a `CommitProof` whose `committedAtMs` is not in the future (`PurgeOrderError NOT_COMMITTED`).
2. **Renderer gate.** Renderer-local caches are evicted, then every renderer instance is asked for the affected paths until none returns a stale 200 (404 and 503 count as fail-closed answers). Poll 250 ms, timeout 30 s.
3. **Only then purge the CDN**, with bounded retries (4 attempts, 0.5 s doubling backoff).
4. **Retrieval check before confirmed.** Probe through every edge; `CONFIRMED` needs 3 consecutive clean runs after an acknowledged purge. `probed = 0` is no evidence. If the check stays dirty the purge is repeated (max 2 times, every 15 s). Config with `verifyCleanRuns < 1` is rejected, so "confirmed on ack alone" cannot be configured.
5. **Fail closed.** Every non-confirmed end state keeps `confirmed: false`, `failClosed: true` and an alarm: `GATE_TIMEOUT` (no purge is issued at all), `PURGE_FAILED` (CDN errors after all attempts; one last probe records whether visitors are still exposed), `UNCONFIRMED` (acknowledged but never observed clean). Nothing marks success it did not observe.
6. `assertOrdered(outcome)` audits a stored outcome: first purge not before gate pass, gate not before commit, confirmed only with an acknowledged purge and a retrieval check.

Ports (`PurgePorts`) keep it cloud-neutral and callback-driven (a fake clock can run it, a Promise wrapper can run it in production). W142's media purge worker should implement `purgeCdn` and `probeEdges`; the renderer gate port is satisfied by W146's revocation client state (`renderersShowCommit` = every renderer instance accepted a doc at or after the commit, or probes non-stale). No field of W146's or W142's code was changed.

## Cache-control policy that does not depend on purge (`cachePolicyFor`, `checkCacheControl`)
| Surface | Header | Edge may serve without asking the renderer | Purge needed for correctness |
|---|---|---|---|
| Site HTML, site JSON, media of a consented site | `public, no-cache, max-age=0, must-revalidate` plus strong `ETag` | no | no |
| Denied answers (404, 503) | `no-store` | no | no |
| Hashed static assets (non-revocable) | `public, max-age=31536000, immutable` | yes | no |

With this policy the edge revalidates (conditional request, 304 when unchanged) on every request, so a revoked page is never served from the edge whatever the purger does; the purge becomes an optimisation and an audit signal.
Cost: one edge-to-renderer round trip per request (cheap 304s). Huawei Cairo revalidation cost is UNVERIFIED and must be measured in R10.
`checkCacheControl` flags `s-maxage > 0`, `stale-while-revalidate`/`stale-if-error > 0`, and `public` with `max-age > 0` on revocable surfaces.

**Gap closed (W179, FIXTURE_TESTED):** `apps/snapshot-server/src/handler.ts` used to send `public, max-age=10` (a revoked page could be served for up to 10 s without asking). Every page it answers is now `cachePolicyFor('SITE_HTML').cacheControl` (`public, no-cache, max-age=0, must-revalidate`, one constant, no copy) with a strong `ETag` (`etagFor`) and `If-None-Match` handling (`ifNoneMatchHits`); the 304 is decided only after host, snapshot, revocation and serve checks, so a held validator never beats a revocation. The snapshot server serves no hashed static asset and no media bytes (media are URLs on the media host), so nothing it answers may carry a long lifetime; hashed build assets keep `public, max-age=31536000, immutable` (`STATIC_ASSET`). Real CDN revalidation cost and behaviour stay UNVERIFIED (R10).

## Measured in the harness (FIXTURE_TESTED; 200 SEC events per row, suspend and takedown, assumed latencies, simulation only)
| CDN mode | Purger | Vendor purge | Verdict | Leaks | p99 / max to clean |
|---|---|---|---|---|---|
| TTL default | blind (legacy) | 0.5 to 5 s | FAIL | 483 | 5.3 s / 5.5 s (exposure to 20 s in window) |
| TTL default | **ordered** | 0.5 to 5 s | **PASS** | 0 | 6.8 s / 7.3 s |
| TTL default | ordered, gate removed (mutation) | 0.5 to 5 s | FAIL | 860 | 20.3 s / 20.5 s |
| TTL default | ordered | 20 to 40 s | FAIL | 8400 | ordering cannot beat vendor latency |
| TTL default | ordered | down | FAIL, all jobs `PURGE_FAILED` + alarm | 8400 | fail closed signal, exposure remains |
| **revalidate-always** | blind | 0.5 to 5 s | PASS | 0 | 2.4 s / 3.4 s |
| **revalidate-always** | ordered | 20 to 40 s | PASS | 0 | 2.3 s / 2.4 s |
| **revalidate-always** | blind | down | PASS | 0 | 2.4 s / 2.9 s |
Reading: ordering closes the H1 race when the vendor purge is fast enough; only the cache policy removes the dependence on vendor purge latency and availability. Recommendation: ship revalidate-always for revocable surfaces, keep the ordered purge as defence in depth and as the audit trail. Numbers come from assumed latencies, not real systems.

## Negative tests (named; they fail when the ordering is removed)
- `harness/src/purge-ordering.test.ts`: "ORDERED purge closes the leak window ...", "the purge is issued only after the renderers know ...", "consent withdrawal, lapse, unpublish and edit ...", and the flaky-CDN test fail when the gate is removed from `runOrderedPurge` (checked by hand: 4 of 11 fail) and `packages/purge-order` unit tests "waits for the renderers ..." and "renderers never show the commit ..." fail (2 of 13).
- "NAMED MUTATION: removing the ordering ..." runs the same scenario with `ordered.mutation = 'NO_GATE'` and requires FAIL with leaks.
- Fail-closed tests: CDN down, lost purge, flaky CDN, probe with no evidence, gate timeout without any purge call.

## Not covered
Real CDN purge latency and invalidation semantics (measure in R10), multi-region edges, purge of non-HTML objects other than media, tenant-scoped surrogate keys (W142's adapter), and the actual renderer gate wiring (W146 owns `packages/revocation/**`).
