import { APPEARANCE_CATALOG_VERSION, SNAPSHOT_SCHEMA_VERSION } from '@kiorly/provider-sites-site-model';

/**
 * What THIS renderer build can display. A publisher reads the capabilities of the DEPLOYED renderer and emits an optional snapshot field
 * (`theme`, `business`) only when the deployed renderer lists it; the snapshot schema is closed, so an older renderer REFUSES a snapshot
 * carrying a field it does not know (MEASURED in the W248 rollout note). The contract test in `packages/publisher` renders every listed feature,
 * so this object cannot claim a feature the renderer does not paint.
 * Add a feature here in the same PR that makes the renderer honour it, never before.
 */
export const RENDERER_CAPABILITIES_CONTRACT = 'kiorly.provider-sites.renderer-capabilities.v1' as const;

/**
 * Version of the capability set this renderer build paints (not a package version: it changes only when the set below changes, in the same PR).
 * Shown by the internal `/__capabilities` endpoint so an operator can tell which renderer a publisher probed. Never a decision input for the publisher.
 */
export const RENDERER_VERSION = '1.0.0';

export const RENDERER_CAPABILITIES = {
  contract: RENDERER_CAPABILITIES_CONTRACT,
  rendererVersion: RENDERER_VERSION,
  snapshotSchemaMax: SNAPSHOT_SCHEMA_VERSION,
  snapshotSchemaVersions: [SNAPSHOT_SCHEMA_VERSION] as readonly number[],
  features: { theme: true, business: true } as { readonly theme: boolean; readonly business: boolean },
  appearanceCatalogVersion: APPEARANCE_CATALOG_VERSION,
};
export type RendererCapabilitiesDoc = typeof RENDERER_CAPABILITIES;
