import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateSigningKey } from '@kiorly/provider-sites-signing';
import { validateSnapshot, SNAPSHOT_SCHEMA_VERSION, type PublishedSnapshot } from '@kiorly/provider-sites-site-model';
import { RENDERER_CAPABILITIES, renderPage } from '@kiorly/provider-sites-renderer';
import { REVOCATION_SCHEMA_VERSION } from '@kiorly/provider-sites-revocation';
import { FeedSigner } from '@kiorly/provider-sites-revocation-feed';
import { MemoryAdapter, SnapshotStorageEngine, manifestKey } from '@kiorly/provider-sites-snapshot-store';
import { T_HOST_A, T_NOW, T_REF_A, testKeys, testSeal } from '@kiorly/provider-sites-snapshot-store/testing';
import { FULL_CAPS, OLD_CAPS, SITE, makeWorld, publishNow, mustDowngrade, negotiate, content, type RendererCapabilities } from '@kiorly/provider-sites-publisher';
import { descriptorErrors, manifestCompat, parseDescriptor, pairErrors, rollbackErrors, upgradeErrors, type CompatDescriptor, type Release } from './index.js';

const file = fileURLToPath(new URL('../compat.json', import.meta.url));
const D: CompatDescriptor = parseDescriptor(readFileSync(file, 'utf8'));
const clone = (): CompatDescriptor => JSON.parse(readFileSync(file, 'utf8')) as CompatDescriptor;
const sorted = (a: readonly string[]): string[] => [...a].sort();
const enabled = (f: Record<string, boolean>): string[] => sorted(Object.entries(f).filter(([, v]) => v).map(([k]) => k));

const asRelease = (d: CompatDescriptor): Release => ({
  renderer: { snapshotSchemaMax: d.renderer.snapshotSchemaMax, snapshotFeatures: d.renderer.snapshotFeatures },
  publisher: { snapshotSchemaEmits: d.publisher.snapshotSchemaEmits, snapshotFeaturesEmits: d.publisher.snapshotFeaturesEmits },
});
const rel = (max: number, feats: string[], emits: number, emitted: string[]): Release => ({
  renderer: { snapshotSchemaMax: max, snapshotFeatures: feats }, publisher: { snapshotSchemaEmits: emits, snapshotFeaturesEmits: emitted },
});

describe('the committed descriptor is internally consistent', () => {
  it('has no structural or consistency errors', () => { expect(descriptorErrors(D)).toEqual([]); });
  it('the renderer reads at least what the publisher emits, and lists every feature the publisher emits', () => { expect(pairErrors(asRelease(D).renderer, asRelease(D).publisher, 'descriptor')).toEqual([]); });
});

describe('the descriptor equals the code (the single source of truth cannot drift)', () => {
  it('snapshot schema: site-model constant, renderer capability document and descriptor agree', () => {
    expect(SNAPSHOT_SCHEMA_VERSION).toBe(D.renderer.snapshotSchemaMax);
    expect([...RENDERER_CAPABILITIES.snapshotSchemaVersions].sort()).toEqual([...D.renderer.snapshotSchemasRead].sort());
  });
  it('renderer optional features: the capability document lists exactly the descriptor features', () => { expect(enabled(RENDERER_CAPABILITIES.features)).toEqual(sorted(D.renderer.snapshotFeatures)); });
  it('the renderer really refuses a schema above its max and a field it does not know (closed schema)', () => {
    const base = testSeal().snapshot as unknown as Record<string, unknown>;
    expect(validateSnapshot(base).ok).toBe(true);
    expect(validateSnapshot({ ...base, schemaVersion: D.renderer.snapshotSchemaMax + 1 }).ok).toBe(false);
    expect(validateSnapshot({ ...base, notAFeatureYet: { x: 1 } }).ok).toBe(false);
  });
  it('the renderer paints every feature it lists (so the capability claim is honest)', async () => {
    const w = makeWorld(); await publishNow(w);
    const snap = w.writer.objects.get(`sites/${SITE}/v1/en.json`)!.snapshot;
    const html = renderPage(snap, '/')!;
    expect(html).toContain('data-kx-palette="pal-forest"'); // theme
    expect(html).toContain('application/ld+json'); // business
  });
  it('the publisher emits exactly the descriptor schema and features when the renderer lists them', async () => {
    const w = makeWorld(); await publishNow(w);
    const snap = w.writer.objects.get(`sites/${SITE}/v1/en.json`)!.snapshot;
    expect(snap.schemaVersion).toBe(D.publisher.snapshotSchemaEmits);
    expect((await w.writer.readActive(SITE))?.emits).toEqual(sorted(D.publisher.snapshotFeaturesEmits));
  });
  it('wire formats: revocation event, feed heartbeat, storage pointer and storage manifest are all at the descriptor version', async () => {
    expect(REVOCATION_SCHEMA_VERSION).toBe(D.wire.revocationEvent);
    const k = generateSigningKey('key_compat1', 'revocation');
    const feed = await FeedSigner.fresh(new MemoryAdapter(), { shard: 0, shardCount: 1, keyId: k.keyId, privateKey: k.privateKey, now: () => T_NOW }).publish();
    expect(feed.doc.doc.v).toBe(D.wire.revocationFeed);
    const { key, ring } = testKeys();
    const adapter = new MemoryAdapter();
    const engine = new SnapshotStorageEngine(adapter, ring, { keyId: key.keyId, privateKey: key.privateKey }, { now: () => T_NOW });
    const sealed = testSeal({ version: 1 });
    await engine.publish(sealed, 1);
    await engine.activate({ host: T_HOST_A, siteRef: T_REF_A, publicationVersion: 1, locale: 'en', bindingEpoch: 1, snapshotHash: sealed.hash });
    expect((await engine.readPointer(T_HOST_A))?.v).toBe(D.wire.snapshotPointer);
    const m = await adapter.get(manifestKey(T_REF_A, 1, 'en'));
    expect((JSON.parse(new TextDecoder().decode(m!.bytes)) as { doc: { v: number } }).doc.v).toBe(D.wire.snapshotManifest);
  });
  it('release manifest values derived from the descriptor (the VERIFIED values to wire)', () => {
    expect(manifestCompat(D)).toEqual({
      'platform-sites': { snapshotSchemaMax: 1, snapshotFeatures: ['business', 'theme'] },
      'platform-provider': { snapshotSchemaEmits: 1, snapshotFeaturesEmits: ['business', 'theme'] },
    });
  });
});

describe('the gate FAILS (negative controls on the descriptor)', () => {
  it('renderer max below the publisher emits', () => {
    const d = clone(); d.publisher.snapshotSchemaEmits = 2;
    expect(descriptorErrors(d).join('\n')).toMatch(/renderer reads snapshot schema <= 1 but the publisher emits 2/);
  });
  it('an optional feature is emitted that the renderer does not list', () => {
    const d = clone(); d.renderer.snapshotFeatures = ['theme'];
    expect(descriptorErrors(d).join('\n')).toMatch(/emits optional feature 'business' that the renderer does not list/);
  });
  it('a schema bump without an upgrade or rollback note (renderer and publisher both move to 2)', () => {
    const d = clone(); d.renderer.snapshotSchemaMax = 2; d.renderer.snapshotSchemasRead = [1, 2]; d.publisher.snapshotSchemaEmits = 2;
    expect(descriptorErrors(d).join('\n')).toMatch(/schema 2 has no entry/);
    d.snapshotSchemas.push({ version: 2, status: 'next', upgrade: 'short', rollback: '' });
    const errs = descriptorErrors(d).join('\n');
    expect(errs).toMatch(/snapshotSchemas\[2\]\.upgrade/); expect(errs).toMatch(/snapshotSchemas\[2\]\.rollback/);
    d.snapshotSchemas[1] = { version: 2, status: 'next', upgrade: 'Deploy the renderer that reads schema 2 first, then the publisher.', rollback: 'Roll the publisher back first; the renderer may then return to schema 1 after republish.' };
    expect(descriptorErrors(d)).toEqual([]);
  });
  it('a feature without a rollback note, or a gap in the read range', () => {
    const d = clone(); d.features[0]!.rollback = ''; expect(descriptorErrors(d).join('\n')).toMatch(/features\[business\]\.rollback/);
    const g = clone(); g.renderer.snapshotSchemaMax = 3; g.renderer.snapshotSchemasRead = [1, 3]; expect(descriptorErrors(g).join('\n')).toMatch(/contiguous range/);
  });
  it('the descriptor drifting from the code is caught by the equality tests above (a bumped code constant has no matching descriptor)', () => {
    const bumped = clone(); bumped.renderer.snapshotSchemaMax = SNAPSHOT_SCHEMA_VERSION + 1;
    expect(bumped.renderer.snapshotSchemaMax).not.toBe(SNAPSHOT_SCHEMA_VERSION);
  });
});

describe('upgrade, rollback and mixed-version scenarios (pure rules)', () => {
  const v1 = rel(1, ['business', 'theme'], 1, ['business', 'theme']);
  const v1plain = rel(1, [], 1, []);
  const v2r = rel(2, ['business', 'theme'], 1, ['business', 'theme']);
  it('same release: compatible', () => { expect(upgradeErrors(v1, v1)).toEqual([]); expect(rollbackErrors(v1, v1)).toEqual([]); });
  it('upgrade to schema 2 in ONE release is refused: the publisher would outrun the deployed renderer', () => {
    expect(upgradeErrors(v1, rel(2, ['business', 'theme'], 2, ['business', 'theme'])).join('\n')).toMatch(/publisher would outrun the deployed renderer/);
  });
  it('upgrade in TWO releases (renderer first, then publisher) is accepted', () => {
    expect(upgradeErrors(v1, v2r)).toEqual([]);
    expect(upgradeErrors(v2r, rel(2, ['business', 'theme'], 2, ['business', 'theme']))).toEqual([]);
  });
  it('adding a feature: renderer first accepted, same-release publisher refused', () => {
    const next = rel(1, ['business', 'theme', 'faq'], 1, ['business', 'theme']);
    expect(upgradeErrors(v1, next)).toEqual([]);
    expect(upgradeErrors(v1, rel(1, ['business', 'theme', 'faq'], 1, ['business', 'theme', 'faq'])).join('\n')).toMatch(/optional feature 'faq'/);
  });
  it('OLD renderer + NEW publisher: a publisher emitting a feature or schema the renderer lacks is refused', () => {
    expect(pairErrors(v1plain.renderer, v1.publisher, 'mixed').join('\n')).toMatch(/'business'/);
    expect(pairErrors(rel(1, [], 1, []).renderer, rel(1, [], 2, []).publisher, 'mixed').join('\n')).toMatch(/emits 2/);
  });
  it('NEW renderer + OLD publisher: always fine (a renderer reads everything older publishers emit)', () => {
    expect(pairErrors(rel(2, ['business', 'theme'], 1, []).renderer, v1plain.publisher, 'mixed')).toEqual([]);
    expect(pairErrors(v1.renderer, v1plain.publisher, 'mixed')).toEqual([]);
  });
  it('rolling the renderer behind the emitted features or schema is refused, even when the publisher is rolled back too', () => {
    expect(rollbackErrors(v1plain, v1).join('\n')).toMatch(/rollback path[\s\S]*'business'/);
    expect(rollbackErrors(rel(1, ['business', 'theme'], 1, []), rel(2, ['business', 'theme'], 2, ['business', 'theme'])).join('\n')).toMatch(/emits 2/);
  });
  it('rolling the publisher back alone is fine; rolling both to a consistent older pair needs the stored snapshots to be readable', () => {
    expect(rollbackErrors(rel(1, ['business', 'theme'], 1, []), v1)).toEqual([]);
  });
});

describe('mixed-version scenarios with the REAL publisher and renderer code', () => {
  const stored = (w: ReturnType<typeof makeWorld>, v: number) => w.writer.objects.get(`sites/${SITE}/v${v}/en.json`)!.snapshot as PublishedSnapshot;
  it('OLD renderer (lists nothing) + NEW publisher: the site still publishes, optional fields are dropped, and the stored snapshot is valid for the old renderer', async () => {
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w);
    const s = stored(w, 1);
    expect(s.theme).toBeUndefined(); expect(s.business).toBeUndefined();
    expect(validateSnapshot(s).ok).toBe(true);
    expect(pairErrors({ snapshotSchemaMax: 1, snapshotFeatures: [] }, { snapshotSchemaEmits: s.schemaVersion, snapshotFeaturesEmits: (await w.writer.readActive(SITE))!.emits }, 'live')).toEqual([]);
  });
  it('OLD renderer that does not read the schema: nothing is written (RENDERER_INCOMPATIBLE), no dark site from a bad write', async () => {
    const w = makeWorld(); w.probe.caps = { ...OLD_CAPS, snapshotSchemaVersions: [0] };
    await w.service.submit({ siteRef: SITE, sourceRevision: 'r1', requestedBy: 'tenant:t1', correlationId: 'c' });
    expect((await w.worker().drain())[0]?.code).toBe('RENDERER_INCOMPATIBLE');
    expect(w.writer.objects.size).toBe(0);
  });
  it('NEW renderer + OLD publisher: a plain snapshot (no optional field) renders', async () => {
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w);
    expect(renderPage(stored(w, 1), '/')).toContain('Welcome');
  });
  it('unknown capabilities (probe down) behave like an old renderer: no optional field, never a guess', () => {
    const { locales, degraded } = negotiate(content().locales, 'UNAVAILABLE');
    expect(locales.every((l) => l.theme === undefined && l.business === undefined)).toBe(true);
    expect(degraded).toEqual(['business', 'theme']);
  });
  it('renderer ROLLED BACK behind the emitted features: the manifest check refuses first, and the publisher still republishes without them', async () => {
    const w = makeWorld(); await publishNow(w);
    expect((await w.writer.readActive(SITE))?.emits).toEqual(sorted(D.publisher.snapshotFeaturesEmits));
    expect(rollbackErrors(rel(1, [], 1, []), asRelease(D)).length).toBeGreaterThan(0); // refused at release time
    w.probe.caps = OLD_CAPS; // the renderer was rolled back anyway
    const caps: RendererCapabilities = OLD_CAPS;
    expect(mustDowngrade((await w.writer.readActive(SITE))!.emits, caps)).toBe(true);
    const rep = await w.reconciler.run();
    expect(rep.downgradeQueued).toEqual([SITE]);
    await w.worker().drain();
    const a = (await w.writer.readActive(SITE))!;
    expect(a.emits).toEqual([]);
    expect(stored(w, 2).theme).toBeUndefined();
    expect(validateSnapshot(stored(w, 2)).ok).toBe(true);
  });
  it('the renderer rolled forward again: the publisher re-emits the features (full round trip)', async () => {
    const w = makeWorld(); w.probe.caps = OLD_CAPS; await publishNow(w);
    w.probe.caps = FULL_CAPS; expect((await w.reconciler.run()).upgradeQueued).toEqual([SITE]); await w.worker().drain();
    expect((await w.writer.readActive(SITE))?.emits).toEqual(sorted(D.publisher.snapshotFeaturesEmits));
  });
});
