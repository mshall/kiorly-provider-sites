# Snapshot Publisher (W276, D-AG)

Package `packages/publisher` (`@kiorly/provider-sites-publisher`). Labels: FIXTURE_TESTED (in-memory doubles and the real renderer and request handler), UNVERIFIED (anything hosted). Not deployed: it is an engine library; the worker process and a production store adapter are the next slice (section 9).

## 1. Shape
`PublisherService` (cheap control calls: `submit`, `rollback`, `createPreview`, `suspend`, `unpublish`, `archive`, `resume`, `status`) -> durable queue (`PublishStore`) -> `PublishWorker` (stateless, any number, any process) -> `SnapshotWriter` (storage lane) -> data plane. `Reconciler` is the repair loop. The authenticated request path only records a request; no content is loaded and nothing is written to the store there.

## 2. Guarantees and how each is enforced
| Requirement | Mechanism | Test |
|---|---|---|
| Asynchronous, independently scalable | queue claim with lease and fence; workers share nothing | two workers, lease takeover, fenced stale finish |
| Idempotent by content hash | the worker hashes (host, epoch, capabilities, negotiated locales); equal to the active hash is `NOOP` (no version, no objects, no purge). In-flight duplicates of one source revision collapse at enqueue | NOOP, dedupe, concurrent same-content |
| Immutable versions | `putImmutable` is create-if-absent; same key with another hash is refused (`CORRUPT`) | never overwrites |
| Atomic publish + activate | all locale objects are written first (unreferenced, inert on failure), then ONE `activate` swaps pointer and host entry together | failure injected at 6 steps: the previous version keeps serving, byte for byte |
| Concurrent publish | optimistic check: `activate` succeeds only if the active version equals the one planned against; a loser re-plans (bounded) and becomes a NOOP when the winner published the same content | lost-race, stale-expected-version |
| Retry | bounded exponential backoff with equal jitter, honours provider retry-after up to the bound; permanent errors skip retry | backoff bounds, 2 transient failures then success |
| Dead letter + reconciliation | exhausted or permanent -> `DEAD`; the reconciler redrives only dependency-caused codes, at most `redriveLimit` times, never content-caused ones | redrive, bounded redrive, content stays dead |
| Lifecycle | DRAFT, PREVIEW, PUBLISHED, SUSPENDED, FAILED, ARCHIVED; one transition table; a failed republish of a published site stays PUBLISHED and keeps serving | table + failure tests |
| Audit and metrics | hash-chained append-only audit (`verifyChain`); counters, gauges and histograms listed in section 6 | chain verified in tests |
| Partial content never exposed | validation and the forbidden-data scan run on sealing; gates (entitlement ACTIVE, media consent GRANTED, active host, renderer compatible) run before anything is written | gate tests: nothing in the store |

## 3. Take-down ordering (suspend, unpublish, archive)
1. Record the intent on the site (CAS) and void every queued job (`blockJobsThroughSeq`). 2. Commit the revocation (`upToVersion` = highest version allocated so far, so an in-flight version is covered). 3. Tombstone every host the site holds (primary and aliases, via `HostDirectory.allHosts`). 4. Purge (best effort; pages revalidate on every use). A crash between steps leaves the intent recorded, and the reconciler finishes it (tested). `resume` returns the site to DRAFT and never restores revoked content: a new publication gets a version above the revoked ones. A suspension that lands between planning and activation is caught by a pre-activation check, and by a post-activation compensation.

## 4. Renderer compatibility and schema evolution
The snapshot schema is closed: a renderer that does not know a field refuses the snapshot. So `theme` and `business` are emitted only when the DEPLOYED renderer lists them (`RENDERER_CAPABILITIES`, contract `kiorly.provider-sites.renderer-capabilities.v1`, exported by `packages/renderer`; read through `RendererProbe`, `HttpCapabilityProbe` for the live endpoint).
- `snapshotSchemaEmits` (for the release manifest `compat_json`): **1**. The publisher writes snapshot schema version 1 only. It has no schema 2.
- `theme` and `business` are additive fields INSIDE schema 1, so the integer alone does not protect a rollback. The publisher therefore also records, per live version, `emits: ["business","theme"]` (the optional fields actually carried). Proposed manifest companion to `snapshotSchemaEmits`: `snapshotFeaturesEmits: ["theme","business"]` against the renderer's `snapshotFeatures` (the renderer's capability document lists the same names). Rule: a renderer without a feature the running publisher has emitted must not be rolled to.
- When the publisher begins emitting them: on the first publish AFTER the probe reports the feature (renderer PR 21 is merged; it is on a TEST/LIVE host only after the sites image is deployed). Unknown capabilities (probe failed) mean "supports nothing optional": the fields are dropped and recorded in `degraded`.
- Self-healing in both directions: the reconciler republishes with the fields once the renderer lists them (upgrade), and republishes WITHOUT them when a renderer is rolled back behind them (downgrade, `mustDowngrade`), so a renderer rollback does not take sites dark. The `rollback-check` in the release tooling should still run first; the sweep is the safety net.
- Contract tests: `contract.renderer.test.ts` (every listed feature is painted; closed-schema legacy key set; real `handle()` serves published, degraded, suspended, resumed, reassigned-epoch and spoofed-host cases).

## 5. Ports (versioned by structure, no imports between lanes)
`SnapshotWriter` (storage lane, mailbox REQUEST of 26 Dec): `putImmutable(key, sealed, {bindingEpoch})`, `getImmutable`, `activate` (CAS), `readActive`, `tombstone`, `deleteHostEntry`, `listVersions`. `RevocationPort` (`revoke` with `upToVersion`, `isRevoked`). `PurgeRequester`, `PreviewStore`, `SiteSource`, `ConsentCheck`, `HostDirectory` (implemented by the host registry), `RendererProbe`, `PublishStore` (queue, site records, version counter; Postgres or any transactional store; the memory double pins the semantics). Cross-cutting `AuditLog`, `Metrics`, `EventSink`, `Clock` live once in `packages/cloud-adapters`.

Revocation scope (closed by W312): a `site.suspended` or `site.unpublished` event carries `upToVersion` and the serve decision covers versions up to it only, so a resumed and republished site serves again (`docs/REVOCATION_FEED.md`). The feed adapter must set `upToVersion` from `RevocationPort.revoke`. `contract.renderer.test.ts` now runs the real `decideServe` over the events the adapter would file.

## 6. Metrics
`publisher_jobs_total{result}`, `publisher_attempt_duration_ms`, `publisher_queue_lag_ms`, `publisher_retries_total{code}`, `publisher_conflicts_total`, `publisher_degraded_total{field}`, `publisher_compensations_total`, `publisher_fenced_total`, `publisher_redrives_total`, `publisher_retombstoned_total`, `publisher_takedown_ms{reason}`, gauges `publisher_dlq_depth`, `publisher_queue_depth`, `publisher_stuck_jobs`. Alert suggestions: dlq depth > 0 for 15 min, queue lag p95 > 60 s, any `publisher_retombstoned_total` increase (a take-down needed repair), `publisher_compensations_total` increase.

## 7. Not in this slice (honest)
Production adapters (object storage, Postgres `PublishStore`, signed revocation feed): storage lane (W275) and the DB phase (design P3, after the AH-C2 provider split). The editor-side `SiteSource` and `ConsentCheck` implementations: Provider Services owner (DeepSeek), mailbox REQUEST sent. A worker process entry point and its deploy: after the adapters exist; TEST/LIVE need a coordinator window. The refresh sweep keeps sites inside `validUntil` (default 30 days, republish when under 7 days remain).
