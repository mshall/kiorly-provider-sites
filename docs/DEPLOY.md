# Snapshot data plane: image, local end to end, kx-test workflow (W268; live state validated 29 Dec 2026, Q-448)

Status labels: BUILT and FIXTURE_TESTED. **On TEST the image is released with the route off** (`PLATFORM_SITES_TAG=3cb372dc-sites` in the host `release.env`, release id `20261228T212141Z-f8f28e10`; protected copy `kx-test/release@sha256:80631e8e1438…`, tags `deployed-platform-sites` / `candidate-platform-sites`), the origin host `sites-origin.test.kiorly.com` and its API edge `E4GM2GKS3SOMY` are applied (S10, 25 Dec), and **nothing is served**: `KX_SITES_ROUTE` is unset (off), `/kx/test/sites` does not exist (no `sites.env`, every request is refused 421), and `PROVIDER_SITES_ENABLED` is off. The tenant edge and wildcard DNS are not applied (Clinic `provider-sites` stack: certificate and three expiry alarms only; remaining plan 11 add, 0 change, 0 destroy). Evidence: `_docs/provider-domains/Q448_PROVIDER_SITE_INFRA_VALIDATION_2026-12-29.md` in `kiorly-clinic`.

> The build tag `3cb372dc-sites` has expired from `kx-test/platform` (newest-15 retention). The image is still on the TEST host (cached); a host rebuild or a rollback release must restore the tag from the protected copy first (see Rollback). Do not rely on an older `<sha8>-sites` tag still existing in the build repository.

## Image
`docker build -f apps/snapshot-server/Dockerfile -t <name> .` from the repository root. Runtime holds compiled output only, runs as `node`, writes nothing, port 4320, `/healthz`, `/readyz`, `/metrics` and `/__capabilities` answer only requests without the ingress host header (an edge-signed request for those paths is a visitor path: uniform 404; the edge must never route them).

## What the server reads
| Setting | Meaning |
|---|---|
| `PROVIDER_SITE_INGRESS_SECRETS` | comma list, current first. Empty: every request is refused (421). Same value as the first entry on the edge side. On TEST it is absent (`/kx/test/sites` not created); the container reads it from `/opt/kx/env/sites.env`. |
| `SNAPSHOT_FIXTURE_DIR` | local and private-TEST rehearsal only: a read-only directory store (`apps/snapshot-server/src/fixture-store.ts`). Unset: no store is wired, `/readyz` answers 503 and every site request fails closed. Refused at start when `KX_ENV` is `prod` or `pilot`. |
| `SNAPSHOT_FS_DIR` | signed filesystem store (a mounted volume or a synced directory). One of `SNAPSHOT_FS_DIR` or the `SNAPSHOT_S3_*` set below. |
| `SNAPSHOT_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_SESSION_TOKEN`, `_PATH_STYLE`, `_COMPARE_AND_SWAP` | any S3-compatible service (AWS S3, Huawei OBS, MinIO). Each has a `*_FILE` variant that is re-read per use, so mounted secrets rotate without a restart. |
| `SNAPSHOT_KEYRING` or `SNAPSHOT_KEYRING_FILE` | public keys only (JSON): at least one snapshot key and one revocation key, `active` or `retiring`, with `notBefore`/`notAfter`. Overlap two keys to rotate. |
| `REVOCATION_S3_*` or `REVOCATION_FS_DIR` | optional separate store for the revocation feed (its own failure domain). Unset: the feed lives beside the snapshots. |
| `REVOCATION_FEED_SHARDS`, `REVOCATION_MAX_STALENESS_MS`, `REVOCATION_POLL_MS`, `SNAPSHOT_LKG_MAX_AGE_MS` | shards (default 1), maximum feed staleness 1000..60000 (default 10000), poll 100..4000 (default 2000), last-known-good window (default 24 h). Out of range stops the process. |
| `KX_ENV` | `prod` and `pilot` refuse the unsigned fixture store. |
| `PORT` | default 4320 |

Without a configured store `/readyz` answers 503 and every site request fails closed. With one, `/readyz` is 200 only while the store answers a probe AND a verified revocation heartbeat is fresh; the same freshness gates every site request (503 otherwise, never content). Design and contract: `docs/STORAGE.md`, `docs/REVOCATION_FEED.md`.

## Local end to end (no AWS, no secret)
`npm ci && npm run build && npm run e2e:local` (needs Docker). It builds the image, mounts a throw-away store read-only, starts the container on a random private loopback port and checks, with real `sealSnapshot` output and edge-signed requests: untrusted ingress (421), publish to render for an English and an Arabic site, theme ids reaching the page and the one shared sheet, JSON-LD parity (every emitted fact is visible; a site without business details emits none), strong ETag and 304 after the serve decision, uniform empty denials (unknown host, suspended entry, tampered object, unknown path), consent withdrawal and suspension taking effect on the next request, method refusal; then, on the SIGNED code path (signed store plus signed feed, the production wiring): readiness before and after the first heartbeat, a measured revocation propagation, fail-closed on a stalled feed and recovery, key rotation under load without one denied request, tamper and cross-tenant denials, spoofed header refusal. The container and the store are removed afterwards. `--image <name:tag>` tests an already built image (the workflow does this on the exact image it pushes).

Re-validated on `3cb372d` (29 Dec 2026, Q-448): `npm run build && npm test` 52 test files / 858 tests pass; `e2e:local` **24/24** on a clean re-run (one earlier run under concurrent host load reported 22/24: the scoped-suspension and key-rotation timing checks failed and passed on re-run; recorded as a load/timing flake, thresholds unchanged).

## Workflow `Deploy to kx-test` (manual)
| Inputs | Effect |
|---|---|
| none | build, run the end to end on that image, stop. No AWS access. |
| `push=true` | also push the same image to the existing ECR repository `kx-test/platform` as `<sha8>-sites` (same registry and OIDC role as the sibling products). |
| `release=true` (needs `push`) | also release through the shared `kx-test-release` workflow as the compose service `platform-sites`. Needs the workspace change that adds the service. The route and the flag stay off. |

The launch guard runs first with the target `kx-test:provider-sites`. A TEST window is granted by the coordinator. The first protected release wrote `candidate-platform-sites` / `deployed-platform-sites` in `kx-test/release` and the `platform-sites` manifest entry (compat + protectedRef). The route and flag remain off.

## Rollback of a release
1. Instant: set `KX_SITES_ROUTE=off` on the caddy container and release (nothing is served).
2. Stop the service: release without `PLATFORM_SITES_TAG` (it is TEST-only; `deploy.sh` refuses the tag on pilot/prod).
3. Roll back to an older image: the older build tag may have expired from `kx-test/platform` (it has for the current pin `3cb372dc-sites`). Restore it from the protected copy first: `infra/tofu/deploy/scripts/ecr-protect.sh restore --manifest <previous>` (same digest, re-creates the build tag in `kx-test/platform`), then `deploy.sh test --rollback` or release that tag. The protected copies live in `kx-test/release` (`deployed-platform-sites`, `rollback-platform-sites-1..3`). See `infra/tofu/docs/IMAGE_RETENTION_ROLLBACK.md` in `kiorly-workspace`.
4. Full site-origin revert is a workspace change: remove `kiorly.sites` from `services` and apply (validated read-only: 0 add, 2 change, 4 destroy). The tenant edge is rolled back in `kiorly-clinic` (`enable_edge = false` or targeted order) — see the Q-448 note.
5. Delete `/kx/test/sites` if it was created. No data is involved.

## Rollout order (recorded by W248; unchanged)
1. Renderer and `snapshot-server` carrying the `theme` and `business` fields (this repo, PR 21, merged) go first. The snapshot schema is closed: a consumer built before PR 21 refuses a snapshot that has either field.
2. Only then may a publisher (Provider Services P4) write `theme` or `business`. It maps the site model to catalogue ids and refuses a custom palette until that decision is made.
3. Hosting: image on TEST (this workflow), compose service and route off (workspace), store and revocation adapters, then the founder gates (DNS, TLS, CORS, flag). As of 29 Dec 2026: image released route-off, API edge + `sites-origin` DNS applied; tenant edge, secret, route-on and flag still open.

## Capability probe (`/__capabilities`)

Read-only, build-time constant (the renderer's `RENDERER_CAPABILITIES`: `snapshotSchemaMax`, `snapshotSchemaVersions`, `features`, `appearanceCatalogVersion`, `rendererVersion`). No tenant, host, store or key value; nothing is read at request time. `Cache-Control: no-cache` with a strong `ETag` (`304` on a match): storable but always revalidated, so a probe after a renderer rollout never reads a stale document. Internal-only like `/healthz`: the publisher probes the renderer service address directly (`HttpCapabilityProbe({ url })`, no edge headers). An unreachable or non-200 answer makes the publisher treat capabilities as unknown (no optional feature emitted). Contract test: `packages/publisher/src/contract.renderer.test.ts` (real route, real probe). TEST window: confirm the publisher host can reach the renderer service address and that the edge has no route to this path (UNVERIFIED until deployed).

## Marketplace hold caller (W520, TEST only)
Workflow `kx-test marketplace hold` (manual, main only). Why here: the workspace hold workflow cannot authenticate (no deploy-role secret in that repository); this repository's `AWS_DEPLOY_ROLE_ARN` (kx-test CI role, trust names ref main) can. It runs the same steps from a pinned workspace SHA: launch guard, `gha-kx-test-release.sh --hold|--unhold marketplace` (same S3 deploy lock and disk preflight as a release), edge check.
- Inputs: `action` = `hold` | `unhold` | `status`; `max_hold_minutes` (1-60, printed as the unhold deadline; nothing unholds by itself); `marketplace_ready_url` (must be the TEST host, the workflow refuses anything else).
- Hold state lives in the applied `release.env` of the host (`KX_MARKETPLACE_SCALE=0`); `status` reads it and prints the age of that file. Hold start time and deadline are in the run log and summary.
- Restore procedure: dispatch the workflow with `action=unhold` (the Marketplace starts at its pinned tag; the step succeeds only when the readiness URL answers 200). If a dispatch fails, run `status`, then retry `unhold`. A release of any other product keeps the hold; a release that changes `platform` is refused while held unless it is the unhold.
- Before dispatching: check there is no running `Deploy to kx-test` in the other product repositories (the S3 lock refuses an overlap, it does not queue it). A hold is a TEST window granted by the coordinator.
