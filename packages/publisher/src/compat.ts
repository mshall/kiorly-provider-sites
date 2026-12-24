import { APPEARANCE_CATALOG_VERSION, SNAPSHOT_SCHEMA_VERSION } from '@kiorly/provider-sites-site-model';
import { permanent } from './errors.js';
import type { LocaleContent } from './types.js';

/** Shape published by `RENDERER_CAPABILITIES` in `@kiorly/provider-sites-renderer` (contract `kiorly.provider-sites.renderer-capabilities.v1`). */
export interface RendererCapabilities {
  snapshotSchemaVersions: readonly number[];
  features: { readonly theme: boolean; readonly business: boolean };
  appearanceCatalogVersion: number;
  /** Informational (internal `/__capabilities` adds them; older renderers omit them). Never a decision input. */
  snapshotSchemaMax?: number;
  rendererVersion?: string;
}

export type OptionalField = 'theme' | 'business';

/** Reads the DEPLOYED renderer (not the one this repo builds). `UNAVAILABLE` means unknown, and unknown is treated as "supports nothing optional". */
export interface RendererProbe { probe(): Promise<RendererCapabilities | 'UNAVAILABLE'> }

export function parseCapabilities(v: unknown): RendererCapabilities | 'UNAVAILABLE' {
  if (v === null || typeof v !== 'object') return 'UNAVAILABLE';
  const o = v as Record<string, unknown>;
  const f = o['features'];
  if (o['contract'] !== 'kiorly.provider-sites.renderer-capabilities.v1') return 'UNAVAILABLE';
  if (!Array.isArray(o['snapshotSchemaVersions']) || !o['snapshotSchemaVersions'].every((n) => Number.isInteger(n))) return 'UNAVAILABLE';
  if (f === null || typeof f !== 'object' || typeof (f as Record<string, unknown>)['theme'] !== 'boolean' || typeof (f as Record<string, unknown>)['business'] !== 'boolean') return 'UNAVAILABLE';
  if (!Number.isInteger(o['appearanceCatalogVersion'])) return 'UNAVAILABLE';
  // Additive fields: absent is fine (renderer builds before the endpoint existed); present but inconsistent or mistyped is not trusted.
  const max = o['snapshotSchemaMax'], ver = o['rendererVersion'];
  if (max !== undefined && (!Number.isInteger(max) || max !== Math.max(...(o['snapshotSchemaVersions'] as number[])))) return 'UNAVAILABLE';
  if (ver !== undefined && typeof ver !== 'string') return 'UNAVAILABLE';
  return {
    ...(max !== undefined ? { snapshotSchemaMax: max as number } : {}),
    ...(ver !== undefined ? { rendererVersion: ver as string } : {}),
    snapshotSchemaVersions: o['snapshotSchemaVersions'] as number[],
    features: { theme: (f as Record<string, boolean>)['theme'] as boolean, business: (f as Record<string, boolean>)['business'] as boolean },
    appearanceCatalogVersion: o['appearanceCatalogVersion'] as number,
  };
}

/**
 * The compatibility gate. The snapshot schema is CLOSED: a renderer that does not know a field refuses the whole snapshot (the site would go dark).
 * So `theme` and `business` are emitted only when the deployed renderer lists them (and, for `theme`, knows at least the appearance catalogue version the ids come from).
 * - Required schema version not supported by the deployed renderer: PERMANENT `RENDERER_INCOMPATIBLE` (nothing is published; the dead-letter reconciler redrives once the renderer is deployed).
 * - Optional field unsupported or capabilities unknown: the field is DROPPED, reported in `degraded`, and a sweep republishes when the renderer catches up. The site still publishes (plain snapshots are valid for every renderer since schema v1).
 */
export function negotiate(locales: readonly LocaleContent[], caps: RendererCapabilities | 'UNAVAILABLE'): { locales: LocaleContent[]; degraded: OptionalField[] } {
  if (caps !== 'UNAVAILABLE' && !caps.snapshotSchemaVersions.includes(SNAPSHOT_SCHEMA_VERSION)) {
    throw permanent('RENDERER_INCOMPATIBLE', `deployed renderer does not support snapshot schema ${SNAPSHOT_SCHEMA_VERSION}`);
  }
  const themeOk = caps !== 'UNAVAILABLE' && caps.features.theme && caps.appearanceCatalogVersion >= APPEARANCE_CATALOG_VERSION;
  const businessOk = caps !== 'UNAVAILABLE' && caps.features.business;
  const degraded = new Set<OptionalField>();
  const out = locales.map((l) => {
    const { theme, business, ...rest } = l;
    const next: LocaleContent = { ...rest };
    if (theme !== undefined) { if (themeOk) next.theme = theme; else degraded.add('theme'); }
    if (business !== undefined) { if (businessOk) next.business = business; else degraded.add('business'); }
    return next;
  });
  return { locales: out, degraded: [...degraded].sort() };
}

/** True when a version built with `degraded` fields could now carry them. */
export function canUpgrade(degraded: readonly string[], caps: RendererCapabilities | 'UNAVAILABLE'): boolean {
  if (caps === 'UNAVAILABLE' || degraded.length === 0) return false;
  return degraded.every((d) => (d === 'theme' ? caps.features.theme && caps.appearanceCatalogVersion >= APPEARANCE_CATALOG_VERSION : d === 'business' ? caps.features.business : false));
}

/** True when a live version carries optional fields the deployed renderer no longer lists (a renderer rollback): the snapshot would be refused, so it must be republished without them. */
export function mustDowngrade(emits: readonly string[], caps: RendererCapabilities | 'UNAVAILABLE'): boolean {
  if (caps === 'UNAVAILABLE') return false; // unknown is not evidence; the next successful probe decides
  return emits.some((e) => (e === 'theme' ? !(caps.features.theme && caps.appearanceCatalogVersion >= APPEARANCE_CATALOG_VERSION) : e === 'business' ? !caps.features.business : false));
}

export interface HttpProbeOptions {
  url: string;
  /** Edge-signed headers when the endpoint sits behind the ingress contract. */
  headers?: () => Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Reads capabilities from the deployed renderer over HTTP. Any error, non-200 or malformed body is `UNAVAILABLE` (never a guess). */
export class HttpCapabilityProbe implements RendererProbe {
  constructor(private readonly o: HttpProbeOptions) {}
  async probe(): Promise<RendererCapabilities | 'UNAVAILABLE'> {
    const f = this.o.fetchImpl ?? fetch;
    try {
      const res = await f(this.o.url, { headers: this.o.headers?.() ?? {}, signal: AbortSignal.timeout(this.o.timeoutMs ?? 3_000) });
      if (res.status !== 200) return 'UNAVAILABLE';
      return parseCapabilities(await res.json());
    } catch { return 'UNAVAILABLE'; }
  }
}
