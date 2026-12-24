# Snapshot data plane: image, local end to end, kx-test workflow (W268, G15 preparation)

Status labels: BUILT and FIXTURE_TESTED only. Nothing here is deployed; there is no provider-site host on TEST; `PROVIDER_SITES_ENABLED` is off everywhere.

## Image
`docker build -f apps/snapshot-server/Dockerfile -t <name> .` from the repository root. Runtime holds compiled output only, runs as `node`, writes nothing, port 4320, `/healthz` and `/readyz` answer only requests without the ingress host header.

## What the server reads
| Setting | Meaning |
|---|---|
| `PROVIDER_SITE_INGRESS_SECRETS` | comma list, current first. Empty: every request is refused (421). Same value as the first entry on the edge side. |
| `SNAPSHOT_FIXTURE_DIR` | local and private-TEST rehearsal only: a read-only directory store (`apps/snapshot-server/src/fixture-store.ts`). Unset: no store is wired, `/readyz` answers 503 and every site request fails closed. Refused at start when `KX_ENV` is `prod` or `pilot`. |
| `PORT` | default 4320 |

The production store (object storage, design 5.2) and the signed revocation feed are NOT built yet. A TEST release today therefore starts, passes `/healthz`, reports not ready on `/readyz` and serves nothing. That is intended for the first window: it proves image, registry, compose and routing without exposing anything.

## Local end to end (no AWS, no secret)
`npm ci && npm run build && npm run e2e:local` (needs Docker). It builds the image, mounts a throw-away store read-only, starts the container on a random private loopback port and checks, with real `sealSnapshot` output and edge-signed requests: untrusted ingress (421), publish to render for an English and an Arabic site, theme ids reaching the page and the one shared sheet, JSON-LD parity (every emitted fact is visible; a site without business details emits none), strong ETag and 304 after the serve decision, uniform empty denials (unknown host, suspended entry, tampered object, unknown path), consent withdrawal and suspension taking effect on the next request, method refusal. The container and the store are removed afterwards. `--image <name:tag>` tests an already built image (the workflow does this on the exact image it pushes).

## Workflow `Deploy to kx-test` (manual)
| Inputs | Effect |
|---|---|
| none | build, run the end to end on that image, stop. No AWS access. |
| `push=true` | also push the same image to the existing ECR repository `kx-test/platform` as `<sha8>-sites` (same registry and OIDC role as the sibling products). |
| `release=true` (needs `push`) | also release through the shared `kx-test-release` workflow as the compose service `platform-sites`. Needs the workspace change that adds the service. The route and the flag stay off. |

The launch guard runs first with the target `kx-test:provider-sites`. A TEST window is granted by the coordinator. Rollback of a release: set `KX_SITES_ROUTE=off` on the caddy container (instant, nothing is served), then release an older `<sha8>-sites` tag through the shared release workflow, or drop the `sites` profile from the host release.

## Rollout order (recorded by W248; unchanged)
1. Renderer and `snapshot-server` carrying the `theme` and `business` fields (this repo, PR 21, merged) go first. The snapshot schema is closed: a consumer built before PR 21 refuses a snapshot that has either field.
2. Only then may a publisher (Provider Services P4) write `theme` or `business`. It maps the site model to catalogue ids and refuses a custom palette until that decision is made.
3. Hosting: image on TEST (this workflow), compose service and route off (workspace), store and revocation adapters, then the founder gates (DNS, TLS, CORS, flag).
