/**
 * Provider Sites compatibility descriptor (`compat.json`): the single machine-readable statement of which snapshot schema and optional features the
 * renderer reads and the publisher emits, plus the wire-format versions of the revocation event, the revocation feed and the storage pointer/manifest.
 * The release manifest values (`snapshotSchemaMax`, `snapshotSchemaEmits`, `snapshotFeatures`, `snapshotFeaturesEmits`) are taken from it; the tests in this
 * package assert it against the code constants, so it cannot drift. Pure functions only: no I/O, no clock.
 */
export const COMPAT_CONTRACT = 'kiorly.provider-sites.compat/1' as const;

export interface SchemaNote { version: number; status: string; upgrade: string; rollback: string }
export interface FeatureNote { name: string; sinceSchema: number; upgrade: string; rollback: string }
export interface CompatDescriptor {
  contract: typeof COMPAT_CONTRACT;
  renderer: { snapshotSchemaMax: number; snapshotSchemasRead: number[]; snapshotFeatures: string[] };
  publisher: { snapshotSchemaEmits: number; snapshotFeaturesEmits: string[]; featureEmission: string };
  wire: { revocationEvent: number; revocationFeed: number; snapshotPointer: number; snapshotManifest: number };
  snapshotSchemas: SchemaNote[];
  features: FeatureNote[];
  upgradePath: { order: string[]; rule: string };
  rollbackPath: { order: string[]; rule: string };
}

export interface RendererSide { snapshotSchemaMax: number; snapshotFeatures: readonly string[] }
export interface PublisherSide { snapshotSchemaEmits: number; snapshotFeaturesEmits: readonly string[] }
export interface Release { renderer: RendererSide; publisher: PublisherSide }

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1;
const isNames = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === 'string' && /^[a-z][a-z0-9-]*$/.test(x)) && new Set(a).size === a.length;
const text = (s: unknown): boolean => typeof s === 'string' && s.trim().length >= 20;

/** Structure and internal consistency of the descriptor, including the rule that every schema version and feature carries an upgrade AND a rollback note. */
export function descriptorErrors(input: unknown): string[] {
  const e: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return ['descriptor: object required'];
  const d = input as Partial<CompatDescriptor>;
  if (d['contract'] !== COMPAT_CONTRACT) e.push(`contract must be ${COMPAT_CONTRACT}`);
  const r = d.renderer, p = d.publisher, w = d.wire as Record<string, unknown> | undefined;
  if (!r || !isInt(r.snapshotSchemaMax)) e.push('renderer.snapshotSchemaMax: integer >= 1 required');
  if (!r || !Array.isArray(r.snapshotSchemasRead) || !r.snapshotSchemasRead.every(isInt)) e.push('renderer.snapshotSchemasRead: integer list required');
  if (!r || !isNames(r.snapshotFeatures)) e.push('renderer.snapshotFeatures: unique feature names required');
  if (!p || !isInt(p.snapshotSchemaEmits)) e.push('publisher.snapshotSchemaEmits: integer >= 1 required');
  if (!p || !isNames(p.snapshotFeaturesEmits)) e.push('publisher.snapshotFeaturesEmits: unique feature names required');
  for (const k of ['revocationEvent', 'revocationFeed', 'snapshotPointer', 'snapshotManifest']) if (!w || !isInt(w[k])) e.push(`wire.${k}: integer >= 1 required`);
  if (!r || !p || !w || e.length) return e;

  const reads: number[] = [...r.snapshotSchemasRead].sort((a: number, b: number) => a - b);
  if (reads.some((v, i) => v !== i + 1)) e.push('renderer.snapshotSchemasRead must be the contiguous range 1..max (no gaps: a gap cannot be rolled through)');
  if (reads[reads.length - 1] !== r.snapshotSchemaMax) e.push('renderer.snapshotSchemaMax must equal the highest schema in snapshotSchemasRead');
  e.push(...pairErrors(r, p, 'descriptor'));

  const notes: SchemaNote[] = Array.isArray(d.snapshotSchemas) ? d.snapshotSchemas : [];
  for (let v = 1; v <= Math.max(r.snapshotSchemaMax, p.snapshotSchemaEmits); v++) {
    const n = notes.find((x) => x?.version === v);
    if (!n) { e.push(`snapshotSchemas: schema ${v} has no entry (a schema bump needs an upgrade and a rollback note)`); continue; }
    if (!text(n.upgrade)) e.push(`snapshotSchemas[${v}].upgrade: a real upgrade note is required`);
    if (!text(n.rollback)) e.push(`snapshotSchemas[${v}].rollback: a real rollback note is required`);
  }
  for (const n of notes) if (n?.version > Math.max(r.snapshotSchemaMax, p.snapshotSchemaEmits)) e.push(`snapshotSchemas: schema ${n.version} is documented but neither read nor emitted`);
  const feats: FeatureNote[] = Array.isArray(d.features) ? d.features : [];
  for (const name of new Set<string>([...r.snapshotFeatures, ...p.snapshotFeaturesEmits])) {
    const n = feats.find((x) => x?.name === name);
    if (!n) { e.push(`features: ${name} has no entry (an optional feature needs an upgrade and a rollback note)`); continue; }
    if (!isInt(n.sinceSchema) || n.sinceSchema > r.snapshotSchemaMax) e.push(`features[${name}].sinceSchema: a schema the renderer reads is required`);
    if (!text(n.upgrade)) e.push(`features[${name}].upgrade: a real upgrade note is required`);
    if (!text(n.rollback)) e.push(`features[${name}].rollback: a real rollback note is required`);
  }
  for (const k of ['upgradePath', 'rollbackPath'] as const) { const x = d[k]; if (!x || !Array.isArray(x.order) || x.order.length < 2 || !text(x.rule)) e.push(`${k}: an order and a rule are required`); }
  return e;
}

/** The pair rule of the closed snapshot schema: what a publisher emits (schema integer and optional features) must be read by the renderer it meets. */
export function pairErrors(renderer: RendererSide, publisher: PublisherSide, label: string): string[] {
  const e: string[] = [];
  if (Number(renderer.snapshotSchemaMax) < Number(publisher.snapshotSchemaEmits)) e.push(`${label}: renderer reads snapshot schema <= ${renderer.snapshotSchemaMax} but the publisher emits ${publisher.snapshotSchemaEmits}`);
  const have = new Set(renderer.snapshotFeatures);
  for (const f of publisher.snapshotFeaturesEmits) if (!have.has(f)) e.push(`${label}: the publisher emits optional feature '${f}' that the renderer does not list`);
  return e;
}

/** Candidate release against the one running. The renderer that reads a schema or feature must be deployed BEFORE the publisher that emits it, so the candidate publisher is checked against the DEPLOYED renderer as well as against the candidate renderer. */
export function upgradeErrors(current: Release, candidate: Release): string[] {
  return [
    ...pairErrors(candidate.renderer, candidate.publisher, 'candidate release'),
    ...pairErrors(current.renderer, candidate.publisher, 'upgrade path (publisher would outrun the deployed renderer; ship the renderer first, the publisher in the next release)'),
  ];
}

/** Rolling back to `target` from `current`. Snapshots already stored carry what the CURRENT publisher emitted, so the target renderer must read all of it even if the publisher is rolled back too. */
export function rollbackErrors(target: Release, current: Release): string[] {
  return [
    ...pairErrors(target.renderer, current.publisher, 'rollback path (stored snapshots were emitted by the running publisher)'),
    ...pairErrors(target.renderer, target.publisher, 'rollback target release'),
  ];
}

/** The release manifest compat keys derived from the descriptor (what the manifest of THIS code revision must carry). */
export function manifestCompat(d: CompatDescriptor): { 'platform-sites': { snapshotSchemaMax: number; snapshotFeatures: string[] }; 'platform-provider': { snapshotSchemaEmits: number; snapshotFeaturesEmits: string[] } } {
  return {
    'platform-sites': { snapshotSchemaMax: d.renderer.snapshotSchemaMax, snapshotFeatures: [...d.renderer.snapshotFeatures].sort() },
    'platform-provider': { snapshotSchemaEmits: d.publisher.snapshotSchemaEmits, snapshotFeaturesEmits: [...d.publisher.snapshotFeaturesEmits].sort() },
  };
}

export function parseDescriptor(json: string): CompatDescriptor {
  const d: unknown = JSON.parse(json);
  const errs = descriptorErrors(d);
  if (errs.length) throw new Error(`invalid compat descriptor: ${errs.join('; ')}`);
  return d as CompatDescriptor;
}
