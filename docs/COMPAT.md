# Provider Sites compatibility descriptor (D-T, W307)

Labels: FIXTURE_TESTED (tests in this repo), UNVERIFIED on TEST and LIVE (nothing deployed).

`packages/compat/compat.json` is the ONE machine-readable statement of what the renderer reads and what the publisher emits. It is hand-written once and **asserted against the code** by `packages/compat/src/compat.test.ts` on every CI run, so it cannot drift. The release manifest values come from it (`manifestCompat()`); the workspace release checks consume the file (`infra/tofu/deploy/scripts/release-compat.mjs`, default off).

| Descriptor field | Code it must equal | Manifest key (service) |
|---|---|---|
| `renderer.snapshotSchemaMax`, `snapshotSchemasRead` | `SNAPSHOT_SCHEMA_VERSION` (site-model), `RENDERER_CAPABILITIES.snapshotSchemaVersions` | `snapshotSchemaMax` (platform-sites) |
| `renderer.snapshotFeatures` | features set to `true` in `RENDERER_CAPABILITIES` | `snapshotFeatures` (platform-sites) |
| `publisher.snapshotSchemaEmits` | `schemaVersion` of a snapshot the real publisher writes | `snapshotSchemaEmits` (platform-provider) |
| `publisher.snapshotFeaturesEmits` | `emits` of a real publish against a renderer listing every feature | `snapshotFeaturesEmits` (platform-provider) |
| `wire.*` | revocation event `schemaVersion`, feed heartbeat `v`, storage pointer `v`, storage manifest `v` (read from real signed documents) | not in the manifest |

## What fails the build
1. Renderer max below the publisher's emitted schema.
2. An optional feature emitted that the renderer does not list.
3. A schema version or feature with no upgrade note or no rollback note (`snapshotSchemas`, `features`), or a gap in the read range.
4. A code constant (schema, capability list, wire version) that no longer equals the descriptor.

## Rules the descriptor records
- Upgrade path: renderer first, publisher second (two releases). `upgradeErrors(current, candidate)` refuses a candidate publisher that emits more than the DEPLOYED renderer reads, as well as a candidate that is inconsistent in itself.
- Rollback path: never roll the renderer behind what the running publisher emits, even if the publisher is rolled back too (stored snapshots keep what it emitted). `rollbackErrors(target, current)`.
- If the renderer is rolled back anyway: the publisher republishes without the features (`mustDowngrade`, tested with the real publisher).

## Adding a schema version or feature
Bump the code constant, add the matching `snapshotSchemas` / `features` entry (with real upgrade and rollback notes) and the new values in `renderer`/`publisher`, in the release that ships the READER; the publisher's emit values move in the next release.

The revocation event gained an optional `upToVersion` (scoped suspension, see `docs/REVOCATION_FEED.md`): additive within wire version 1, descriptor unchanged. Rollout order is serving nodes first, producers second; an older node refuses the event and fails closed.

The deployed renderer's capability document is served by the snapshot-server at `GET /__capabilities` (internal-only, see `docs/DEPLOY.md`). `snapshotSchemaMax` and `rendererVersion` in it are additive and informational; the descriptor is unchanged.
