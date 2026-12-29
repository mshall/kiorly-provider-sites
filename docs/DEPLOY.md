# Snapshot data plane: image, local end to end, kx-test workflow (W268, G15 preparation)

Status labels: BUILT and FIXTURE_TESTED only. Nothing here is deployed; there is no provider-site host on TEST; `PROVIDER_SITES_ENABLED` is off everywhere.

## Image
`docker build -f apps/snapshot-server/Dockerfile -t <name> .` from the repository root. Runtime holds compiled output only, runs as `node`, writes nothing, port 4320, `/healthz`, `/readyz`, `/metrics` and `/__capabilities` answer only requests without the ingress host header (an edge-signed request for those paths is a visitor path: uniform 404; the edge must never route them).

## What the server reads
| Setting | Meaning |
|---|---|
| `PROVIDER_SITE_INGRESS_SECRETS` | comma list, current first. Empty: every request is refused (421). Same value as the first entry on the edge side. |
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

## Workflow `Deploy to kx-test` (manual)
| Inputs | Effect |
|---|---|
| none | build, run the end to end on that image, stop. No AWS access. |
| `push=true` | also push the same image to the existing ECR repository `kx-test/platform` as `<sha8>-sites` (same registry and OIDC role as the sibling products). |
| `release=true` (needs `push`) | also release through the shared `kx-test-release` workflow as the compose service `platform-sites`. Needs the workspace change that adds the service. The route and the flag stay off. |

The launch guard runs first with the target `kx-test:provider-sites`. A TEST window is granted by the coordinator.

### Release preflight and protected-image rollback (Q-614, 29 Dec 2026)

The shared release workflow checks out the workspace deploy scripts from `kiorly-workspace` `main` (`workspace_ref` default), so the pinned-image preflight in `deploy.sh` and `kx-release-protect.sh pre` applies to this repository's `release=true` runs without a workflow pin change. It is read-only, runs before anything is uploaded, protected or promoted, and refuses (exit **67**) when an image pinned in the running/target `release.env` is missing from its build repository, resolves to another digest than the release manifest recorded, or cannot be verified (fail closed). The refusal names the release manifest and the exact `ecr-protect.sh restore --manifest` command. It does not restore automatically.

Live state measured 29 Dec 2026 (Q-448 F5): the host `release.env` pins `PLATFORM_SITES_TAG=3cb372dc-sites`; that tag has expired from `kx-test/platform` (newest-15 retention); the protected copy is `kx-test/release@sha256:80631e8e1438…` (`deployed-platform-sites` / `candidate-platform-sites`), recorded in `releases/manifests/test/latest.json`. The TEST host still runs from its cached image; a fresh host or a rollback release cannot pull the expired pin.

Rollback of a release, in order:
1. **Instant off:** `KX_SITES_ROUTE=off` and recreate caddy (nothing is served). Stop the image by releasing without `PLATFORM_SITES_TAG` if it should not run.
2. **Restore the pinned build tag from the protected copy first** (only needed when the preflight says the pin is missing or moved). On a `kiorly-workspace` checkout: download the target release manifest named by the refusal (`aws s3 cp s3://<deploy bucket>/releases/manifests/test/<release-id>.json /tmp/kx-release-manifest.json`; `latest.json` records the live `3cb372dc-sites` pin) and run `infra/tofu/deploy/scripts/ecr-protect.sh restore --manifest /tmp/kx-release-manifest.json` with `docker buildx` and an ECR login (`aws ecr get-login-password --region eu-central-1 | docker login --username AWS --password-stdin <registry-host>`). `restore` re-creates the build tag at the identical digest or refuses (exit 70 on a digest change, exit 1 when the protected image is missing).
3. **Roll back:** `infra/tofu/deploy/scripts/deploy.sh test --rollback` from a `kiorly-workspace` checkout (the preflight checks `releases/previous/release.env` against the previous release manifest BEFORE `releases/current` is promoted), or release the older `<sha8>-sites` tag through `Deploy to kx-test` with `release=true`. Re-running the refused command after the restore also works.
4. **Full origin revert** is a workspace change: remove `kiorly.sites` from `services` and apply (validated read-only by Q-448: 0 add, 2 change, 4 destroy); the Clinic `provider-sites` stack rollback and the `/kx/test/sites` secret deletion are in `kiorly-clinic` `_docs/provider-domains/FOUNDER_APPLY_COMMANDS.md`.

The first-adoption `protect_bootstrap=true` run (with `protect=true`) skips the target-release preflight so expired running images are listed rather than fatal (W415); without protect it does not skip, and a rollback never honours bootstrap. Full design and offline evidence: `kiorly-workspace` `infra/tofu/deploy/docs/PROTECTED_IMAGE_DEPLOY_PREFLIGHT_DESIGN.md` and `infra/tofu/docs/IMAGE_RETENTION_ROLLBACK.md`.

## Rollout order (recorded by W248; unchanged)
1. Renderer and `snapshot-server` carrying the `theme` and `business` fields (this repo, PR 21, merged) go first. The snapshot schema is closed: a consumer built before PR 21 refuses a snapshot that has either field.
2. Only then may a publisher (Provider Services P4) write `theme` or `business`. It maps the site model to catalogue ids and refuses a custom palette until that decision is made.
3. Hosting: image on TEST (this workflow), compose service and route off (workspace), store and revocation adapters, then the founder gates (DNS, TLS, CORS, flag).

## Capability probe (`/__capabilities`)

Read-only, build-time constant (the renderer's `RENDERER_CAPABILITIES`: `snapshotSchemaMax`, `snapshotSchemaVersions`, `features`, `appearanceCatalogVersion`, `rendererVersion`). No tenant, host, store or key value; nothing is read at request time. `Cache-Control: no-cache` with a strong `ETag` (`304` on a match): storable but always revalidated, so a probe after a renderer rollout never reads a stale document. Internal-only like `/healthz`: the publisher probes the renderer service address directly (`HttpCapabilityProbe({ url })`, no edge headers). An unreachable or non-200 answer makes the publisher treat capabilities as unknown (no optional feature emitted). Contract test: `packages/publisher/src/contract.renderer.test.ts` (real route, real probe). TEST window: confirm the publisher host can reach the renderer service address and that the edge has no route to this path (UNVERIFIED until deployed).

## Marketplace hold caller (W520, TEST only)
Workflow `kx-test marketplace hold` (manual, main only). Why here: the workspace hold workflow cannot authenticate (no deploy-role secret in that repository); this repository's `AWS_DEPLOY_ROLE_ARN` (kx-test CI role, trust names ref main) can. It runs the same steps from a pinned workspace SHA: launch guard, `gha-kx-test-release.sh --hold|--unhold marketplace` (same S3 deploy lock and disk preflight as a release), edge check.
- Inputs: `action` = `hold` | `unhold` | `status`; `max_hold_minutes` (1-60, printed as the unhold deadline; nothing unholds by itself); `marketplace_ready_url` (must be the TEST host, the workflow refuses anything else).
- Hold state lives in the applied `release.env` of the host (`KX_MARKETPLACE_SCALE=0`); `status` reads it and prints the age of that file. Hold start time and deadline are in the run log and summary.
- Restore procedure: dispatch the workflow with `action=unhold` (the Marketplace starts at its pinned tag; the step succeeds only when the readiness URL answers 200). If a dispatch fails, run `status`, then retry `unhold`. A release of any other product keeps the hold; a release that changes `platform` is refused while held unless it is the unhold.
- Before dispatching: check there is no running `Deploy to kx-test` in the other product repositories (the S3 lock refuses an overlap, it does not queue it). A hold is a TEST window granted by the coordinator.
