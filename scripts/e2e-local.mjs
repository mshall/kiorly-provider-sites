#!/usr/bin/env node
/* global console, process, fetch, setTimeout, setInterval, clearInterval */
// Local end-to-end for the snapshot data plane: publish (real sealSnapshot) -> store -> signed request -> render -> theme -> structured-data parity,
// against the REAL container image (run read-only, no capabilities, like the compose service) on a private loopback port. Synthetic data only; nothing leaves this machine; the container and the temp store are deleted afterwards.
//   npm run build && node scripts/e2e-local.mjs [--image <name:tag>]        (builds the image from this checkout when --image is not given)
// Two containers run: the fixture-store container (unsigned directory store, the original checks) and the SIGNED container (signed store + signed revocation feed, the production code path):
// readiness, serving, measured revocation propagation, fail-closed on a stalled feed, key rotation without a denial, tamper and cross-tenant denials, spoofed headers, last-known-good.
// Needs: docker, Node 24, the workspace built (`npm run build`).
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { sealSnapshot } = await import(join(root, 'packages/site-model/dist/index.js'));
const { signIngressHeaders } = await import(join(root, 'packages/edge-signer/dist/index.js'));
const { generateSigningKey, Keyring } = await import(join(root, 'packages/signing/dist/index.js'));
const { FilesystemAdapter, SnapshotStorageEngine, hostKey, objectKey } = await import(join(root, 'packages/snapshot-store/dist/index.js'));
const { FeedSigner } = await import(join(root, 'packages/revocation-feed/dist/index.js'));

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const SECRET = 'synthetic-e2e-ingress-secret';
const PORT = 43000 + Math.floor(Math.random() * 900);
const NAME = `kx-sites-e2e-${process.pid}`;
const image = arg('--image') ?? `kx-sites-e2e:${process.pid}`;
const store = mkdtempSync(join(tmpdir(), 'kx-sites-e2e-'));
const store2 = mkdtempSync(join(tmpdir(), 'kx-sites-e2e-signed-'));
// W445: mkdtemp creates 0700 owned by the CI runner user (uid 1001 on GitHub runners), the image runs as `node` (uid 1000) with every capability dropped, so a 0700 store is unreadable and every
// request answers 503 on a runner (it passed on macOS, where Docker Desktop maps ownership). Synthetic data on a private loopback port: world-readable (0755) is fine; the mounts stay read-only.
chmodSync(store, 0o755); chmodSync(store2, 0o755);
const docker = (...a) => execFileSync('docker', a, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const results = [];
const check = (name, fn) => Promise.resolve().then(fn).then(() => results.push([name, 'PASS']), (e) => results.push([name, `FAIL: ${e.message.split('\n')[0]}`]));

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const now = Date.now();
const put = (rel, v) => { mkdirSync(dirname(join(store, rel)), { recursive: true }); writeFileSync(join(store, rel), typeof v === 'string' ? v : JSON.stringify(v)); };

// Publisher stand-in: seal with the real contract, write the object, its binding epoch, and the host entry (what the registry writes on publication).
function publish({ ref, host, locale, theme, business, blocks = [], state = 'ACTIVE', epoch = 1 }) {
  const sealed = sealSnapshot({
    schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: ref, publicationVersion: 1, locale, canonicalHost: host,
    publishedAt: iso(now - 3600e3), validUntil: iso(now + 24 * 3600e3), entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] },
    title: locale === 'ar' ? 'عيادة الاختبار' : 'Test Clinic', description: locale === 'ar' ? 'وصف اختبار' : 'A synthetic test clinic',
    ...(theme ? { theme } : {}), ...(business ? { business } : {}),
    pages: [{ path: '/', title: locale === 'ar' ? 'الرئيسية' : 'Home', blocks: [{ type: 'heading', level: 1, text: locale === 'ar' ? 'أهلا' : 'Welcome' }, ...blocks] }],
  });
  put(sealed.objectKey, sealed.snapshot);
  put(sealed.objectKey.replace(/\.json$/, '.meta.json'), { bindingEpoch: epoch });
  put(`hosts/${host}.json`, { host, siteRef: ref, publicationVersion: 1, locale, bindingEpoch: epoch, state, snapshotHash: sealed.hash });
  return sealed;
}
const BIZ = { vertical: 'CLINIC', telephone: '+20 2 5555 0100', address: { street: '1 Sample Street', city: 'Cairo', region: 'Cairo Governorate', postalCode: '11511', country: 'EG' },
  openingHours: [{ days: ['Sunday', 'Monday', 'Tuesday'], opens: '09:00', closes: '17:00' }, { days: ['Friday'], opens: '10:00', closes: '14:00' }] };
const EN = 'clinic-en.example.test', AR = 'clinic-ar.example.test', SUSP = 'suspended.example.test', IMG = 'imaging.example.test', BARE = 'bare.example.test', TAMP = 'tampered.example.test';
publish({ ref: 'pub_e2een00001', host: EN, locale: 'en', theme: { template: 'tpl-clinic-calm-v1', palette: 'pal-forest', fontPair: 'fp-humanist-v1', radius: 'MD' }, business: BIZ });
publish({ ref: 'pub_e2ear00002', host: AR, locale: 'ar', theme: { template: 'tpl-center-v1', palette: 'pal-night', fontPair: 'fp-system-v1', radius: 'LG' }, business: BIZ });
publish({ ref: 'pub_e2esu00003', host: SUSP, locale: 'en', state: 'SUSPENDED' });
publish({ ref: 'pub_e2eim00004', host: IMG, locale: 'en', blocks: [{ type: 'image', mediaHandle: 'med_e2eimage01', src: 'https://media.example.test/a.jpg', alt: 'Reception desk', consent: 'GRANTED' }] });
publish({ ref: 'pub_e2eba00005', host: BARE, locale: 'en' });
const tamp = publish({ ref: 'pub_e2eta00006', host: TAMP, locale: 'en' });
put(tamp.objectKey, { ...tamp.snapshot, title: 'Tampered after sealing' });

const get = async (host, path = '/', init = {}) => {
  const headers = host ? signIngressHeaders({ secrets: [init.secret ?? SECRET], host, edgeId: 'e2e-edge', nowMs: Date.now() }) : {};
  return fetch(`http://127.0.0.1:${PORT}${path}`, { redirect: 'manual', method: init.method ?? 'GET', headers: { ...headers, ...(init.headers ?? {}) } });
};
const visible = (html) => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');
const ldOf = (html) => JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)[1].replace(/\\u003c/g, '<').replace(/\\u003e/g, '>').replace(/\\u0026/g, '&'));

try {
  if (!arg('--image')) docker('build', '-q', '-f', 'apps/snapshot-server/Dockerfile', '-t', image, root);
  docker('run', '-d', '--rm', '--name', NAME, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '-p', `127.0.0.1:${PORT}:4320`, '-v', `${store}:/data:ro`, '-e', 'SNAPSHOT_FIXTURE_DIR=/data', '-e', 'KX_ENV=test', '-e', `PROVIDER_SITE_INGRESS_SECRETS=${SECRET}`, image);
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }

  await check('health and readiness (fixture store configured)', async () => {
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/healthz`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/readyz`)).status, 200);
  });
  await check('/__capabilities answers the capability document internally and is a plain 404 for an edge-signed visitor request', async () => {
    const c = await fetch(`http://127.0.0.1:${PORT}/__capabilities`);
    assert.equal(c.status, 200); assert.equal(c.headers.get('cache-control'), 'no-cache');
    const doc = await c.json(); assert.equal(doc.snapshotSchemaMax, 1); assert.ok(doc.features.theme && doc.features.business);
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/__capabilities`, { headers: { 'if-none-match': c.headers.get('etag') } })).status, 304);
    const v = await get(EN, '/__capabilities'); assert.equal(v.status, 404); assert.equal(await v.text(), '');
  });
  await check('unsigned, wrongly signed and stale requests answer an empty 421', async () => {
    for (const r of [await get(null), await get(EN, '/', { secret: 'synthetic-other-secret' })]) { assert.equal(r.status, 421); assert.equal(await r.text(), ''); }
    const stale = await fetch(`http://127.0.0.1:${PORT}/`, { headers: signIngressHeaders({ secrets: [SECRET], host: EN, edgeId: 'e', nowMs: Date.now() - 600e3 }) });
    assert.equal(stale.status, 421);
  });
  await check('a visitor Host header never selects the site (only the signed host does)', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/`, { headers: { host: EN, 'x-forwarded-host': EN } });
    assert.equal(r.status, 421);
  });

  let enHtml = '', arHtml = '';
  await check('published English site renders with security headers and revalidate-always cache policy', async () => {
    const r = await get(EN); enHtml = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'.*style-src 'self'/);
    assert.match(r.headers.get('cache-control'), /no-cache/);
    assert.match(enHtml, /<html lang="en" dir="ltr"/);
    assert.match(enHtml, new RegExp(`<link rel="canonical" href="https://${EN}/">`));
    assert.match(enHtml, /<link rel="stylesheet" href="\/_kx\/site\.[0-9a-f]{12}\.css">/);
  });
  await check('published Arabic site renders right-to-left from the snapshot locale', async () => {
    const r = await get(AR); arHtml = await r.text();
    assert.equal(r.status, 200);
    assert.match(arHtml, /<html lang="ar" dir="rtl"/);
  });
  await check('theme: catalogue ids reach the page and the one shared sheet carries their rules (no tenant text in CSS)', async () => {
    assert.match(enHtml, /data-kx-template="calm" data-kx-palette="pal-forest" data-kx-font="fp-humanist-v1" data-kx-radius="MD"/);
    assert.match(arHtml, /data-kx-template="center" data-kx-palette="pal-night" data-kx-font="fp-system-v1" data-kx-radius="LG"/);
    const href = /href="(\/_kx\/site\.[0-9a-f]{12}\.css)"/.exec(enHtml)[1];
    assert.equal(/href="(\/_kx\/site\.[0-9a-f]{12}\.css)"/.exec(arHtml)[1], href, 'same stylesheet bytes and URL for every site');
    const css = await get(EN, href);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('cache-control'), /immutable/);
    const body = await css.text();
    for (const needle of ['data-kx-palette="pal-forest"', 'data-kx-palette="pal-night"', 'data-kx-template="calm"', 'data-kx-template="center"', '#166534']) assert.ok(body.includes(needle), `sheet lacks ${needle}`);
    assert.ok(!body.includes('Test Clinic') && !body.includes(EN), 'no tenant text in the sheet');
    assert.equal((await get(null, href)).status, 421, 'the sheet is only answered to a trusted edge');
  });
  for (const [label, host, locale, html] of [['en', EN, 'en', () => enHtml], ['ar', AR, 'ar', () => arHtml]]) {
    await check(`structured data parity (${label}): every JSON-LD fact is visible, only displayed facts are emitted`, async () => {
      const page = html(), text = visible(page), ld = ldOf(page);
      assert.deepEqual(Object.keys(ld).sort(), ['@context', '@id', '@type', 'address', 'inLanguage', 'name', 'openingHoursSpecification', 'telephone', 'url']);
      assert.equal(ld['@type'], 'MedicalClinic');
      assert.equal(ld.url, `https://${host}/`);
      assert.equal(ld.inLanguage, locale);
      for (const v of [ld.name, ld.telephone, ld.address.streetAddress, ld.address.addressLocality, ld.address.addressRegion, ld.address.postalCode]) assert.ok(text.includes(v), `not visible: ${v}`);
      assert.ok(text.includes(new Intl.DisplayNames([locale], { type: 'region' }).of(ld.address.addressCountry)), 'country not visible');
      const rows = [...page.matchAll(/<dl class="kx-hours"[\s\S]*?<\/dl>/g)][0][0].match(/<div>/g).length;
      assert.equal(rows, ld.openingHoursSpecification.length);
      for (const s of ld.openingHoursSpecification) { assert.ok(text.includes(s.opens) && text.includes(s.closes)); }
      assert.equal((page.match(/application\/ld\+json/g) ?? []).length, 1);
    });
  }
  await check('a site without business details emits no JSON-LD facts it does not show', async () => {
    const page = await (await get(BARE)).text();
    const ld = ldOf(page);
    for (const k of ['telephone', 'address', 'openingHoursSpecification']) assert.ok(!(k in ld), `${k} emitted without being shown`);
  });
  await check('conditional request: strong ETag and 304 only after the serve decision', async () => {
    const first = await get(EN); const etag = first.headers.get('etag'); assert.ok(etag);
    assert.equal((await get(EN, '/', { headers: { 'if-none-match': etag } })).status, 304);
    assert.equal((await get(SUSP, '/', { headers: { 'if-none-match': etag } })).status, 404);
  });
  await check('denials are empty and indistinguishable: unknown host, suspended host entry, tampered object, unknown path', async () => {
    for (const r of [await get('unknown.example.test'), await get(SUSP), await get(TAMP), await get(EN, '/no-such-page')]) { assert.equal(r.status, 404); assert.equal(await r.text(), ''); assert.equal(r.headers.get('cache-control'), 'no-store'); }
  });
  await check('consent withdrawal filed in the store removes the image without taking the page down (read per request)', async () => {
    const before = await (await get(IMG)).text();
    assert.match(before, /<img /);
    put('revocations/pub_e2eim00004.json', [{ schemaVersion: 1, eventRef: 'evt_e2eevent0001', type: 'media.consent.withdrawn', siteRef: 'pub_e2eim00004', occurredAt: iso(Date.now() - 1000), mediaHandle: 'med_e2eimage01' }]);
    const r = await get(IMG); const after = await r.text();
    assert.equal(r.status, 200);
    assert.ok(!after.includes('<img '), 'image still served after consent withdrawal');
  });
  await check('a site suspension filed in the store denies the next request', async () => {
    put('revocations/pub_e2een00001.json', [{ schemaVersion: 1, eventRef: 'evt_e2eevent0002', type: 'site.suspended', siteRef: 'pub_e2een00001', occurredAt: iso(Date.now() - 1000), reason: 'POLICY' }]);
    assert.equal((await get(EN)).status, 404);
    assert.equal((await get(AR)).status, 200, 'other sites are unaffected');
  });
  await check('methods other than GET and HEAD are refused', async () => {
    assert.equal((await get(AR, '/', { method: 'POST' })).status, 405);
    assert.equal((await get(AR, '/', { method: 'HEAD' })).status, 200);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------
  // SIGNED container: the production code path (signed store + signed revocation feed on a filesystem adapter; the S3 adapter is covered by its own tests).
  // ---------------------------------------------------------------------------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const snapKeyA = generateSigningKey('key_e2esnapa', 'snapshot'), snapKeyB = generateSigningKey('key_e2esnapb', 'snapshot');
  const revKeyA = generateSigningKey('key_e2erevaa', 'revocation'), revKeyB = generateSigningKey('key_e2erevbb', 'revocation');
  // Both keys of each purpose are in the node's keyring from the start (the rotation overlap); A signs first, B takes over later.
  const keyring = { keys: [snapKeyA.entry, { ...snapKeyB.entry, status: 'retiring' }, revKeyA.entry, { ...revKeyB.entry, status: 'retiring' }] };
  const ring = new Keyring(keyring.keys);
  const adapter = new FilesystemAdapter(store2);
  const engineA = new SnapshotStorageEngine(adapter, ring, { keyId: snapKeyA.keyId, privateKey: snapKeyA.privateKey });
  const engineB = new SnapshotStorageEngine(adapter, ring, { keyId: snapKeyB.keyId, privateKey: snapKeyB.privateKey });
  const feedCfg = (k) => ({ shard: 0, shardCount: 1, keyId: k.keyId, privateKey: k.privateKey });
  let feed = FeedSigner.fresh(adapter, feedCfg(revKeyA));
  let chain = Promise.resolve();
  const beat = () => (chain = chain.then(() => feed.publish()).catch(() => undefined));
  let beating = null;
  const SA = 'signed-a.example.test', SB = 'signed-b.example.test', SC = 'signed-c.example.test';
  const REFA = 'pub_e2esgn0001', REFB = 'pub_e2esgn0002', REFC = 'pub_e2esgn0003';
  const sealFor = (ref, host, version, title, media) => sealSnapshot({
    schemaVersion: 1, kind: 'kiorly.provider-site.snapshot', publicRef: ref, publicationVersion: version, locale: 'en', canonicalHost: host,
    publishedAt: iso(now - 3600e3), validUntil: iso(now + 24 * 3600e3), entitlement: { state: 'ACTIVE', capabilities: ['site.basic'] }, title,
    pages: [{ path: '/', title: 'Home', blocks: [{ type: 'heading', level: 1, text: title }, ...(media ? [{ type: 'image', mediaHandle: media, src: 'https://media.example.test/a.jpg', alt: 'Desk', consent: 'GRANTED' }] : [])] }],
  });
  const activate = async (engine, ref, host, version, title, media) => {
    const sealed = sealFor(ref, host, version, title, media);
    await engine.publish(sealed, 1);
    await engine.activate({ host, siteRef: ref, publicationVersion: version, locale: 'en', bindingEpoch: 1, snapshotHash: sealed.hash });
    return sealed;
  };
  await activate(engineA, REFA, SA, 1, 'Signed Tenant A', 'med_e2esgn0001');
  await activate(engineA, REFB, SB, 1, 'Signed Tenant B');
  await activate(engineA, REFC, SC, 1, 'Signed Tenant C');

  const PORT2 = PORT + 1;
  const NAME2 = `${NAME}-signed`;
  const base2 = `http://127.0.0.1:${PORT2}`;
  docker('run', '-d', '--rm', '--name', NAME2, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '-p', `127.0.0.1:${PORT2}:4320`, '-v', `${store2}:/data:ro`,
    '-e', 'SNAPSHOT_FS_DIR=/data', '-e', `SNAPSHOT_KEYRING=${JSON.stringify(keyring)}`, '-e', 'KX_ENV=test', '-e', `PROVIDER_SITE_INGRESS_SECRETS=${SECRET}`, '-e', 'REVOCATION_POLL_MS=500', image);
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${base2}/healthz`)).ok) break; } catch { /* starting */ } await sleep(250); }
  const get2 = (host, path = '/', init = {}) => fetch(`${base2}${path}`, { redirect: 'manual', method: init.method ?? 'GET', headers: { ...(host ? signIngressHeaders({ secrets: [SECRET], host, edgeId: 'e2e-edge', nowMs: Date.now() }) : {}), ...(init.headers ?? {}) } });
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return Date.now() - t0; await sleep(100); } throw new Error(`condition not met within ${ms} ms`); };
  const metric = async (name) => Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(await (await fetch(`${base2}/metrics`)).text())?.[1] ?? NaN);
  const withheld = {};

  await check('SIGNED: readiness is 503 until the first verified heartbeat (fail closed on missing revocation state), site requests are 503', async () => {
    const r = await fetch(`${base2}/readyz`);
    assert.equal(r.status, 503); assert.match(await r.text(), /revocation_not_authoritative/);
    assert.equal((await get2(SA)).status, 503);
  });
  await check('SIGNED: after heartbeats start, readiness turns 200 and the signed snapshot is served with revalidate-always headers', async () => {
    beating = setInterval(beat, 2000); await beat();
    await until(async () => (await fetch(`${base2}/readyz`)).status === 200, 8000);
    const r = await get2(SA); const html = await r.text();
    assert.equal(r.status, 200); assert.match(html, /Signed Tenant A/); assert.match(html, /<img /);
    assert.match(r.headers.get('cache-control'), /no-cache/); assert.doesNotMatch(r.headers.get('cache-control'), /s-maxage=[1-9]|immutable/);
    withheld.etag = r.headers.get('etag');
  });
  await check('SIGNED: a revocation event reaches the node within the 10 s security SLA (measured), the held validator never wins, the metric records it', async () => {
    const t0 = Date.now();
    feed.add({ schemaVersion: 1, eventRef: 'evt_e2esuspend1', type: 'site.suspended', siteRef: REFA, occurredAt: iso(t0), reason: 'POLICY' });
    await beat();
    const ms = await until(async () => (await get2(SA, '/', { headers: { 'if-none-match': withheld.etag } })).status === 404, 10_000);
    console.log(`      measured revocation propagation (commit to first denial): ${Date.now() - t0} ms (budget 10000 ms; poll interval 500 ms in this run)`);
    assert.ok(ms <= 10_000);
    assert.equal((await get2(SB)).status, 200, 'other tenants unaffected');
    assert.ok((await metric('revocation_propagation_security_ms_max')) <= 10_000);
    assert.doesNotMatch(await (await fetch(`${base2}/metrics`)).text(), /revocation_sla_violations_total/, 'zero SLA violations (the counter does not exist until one happens)');
  });
  await check('SIGNED: consent withdrawal drops the image on the next request without taking the page down', async () => {
    const t0 = Date.now();
    feed.add({ schemaVersion: 1, eventRef: 'evt_e2econsent1', type: 'media.consent.withdrawn', siteRef: REFC, occurredAt: iso(t0), mediaHandle: 'med_e2esgn0003' });
    const sealed = sealFor(REFC, SC, 2, 'Signed Tenant C v2', 'med_e2esgn0003');
    await engineA.publish(sealed, 1); await engineA.activate({ host: SC, siteRef: REFC, publicationVersion: 2, locale: 'en', bindingEpoch: 1, snapshotHash: sealed.hash });
    await beat();
    await until(async () => { const h = await (await get2(SC)).text(); return h.includes('Signed Tenant C v2') && !h.includes('<img '); }, 10_000);
  });
  await check('SIGNED: a scoped suspension (upToVersion) denies the covered version within the SLA and a deliberately published newer version serves again with no feed lift', async () => {
    const t0 = Date.now();
    feed.add({ schemaVersion: 1, eventRef: 'evt_e2escoped01', type: 'site.suspended', siteRef: REFC, occurredAt: iso(t0), reason: 'POLICY', upToVersion: 2 });
    await beat();
    const ms = await until(async () => (await get2(SC)).status === 404, 10_000);
    console.log(`      measured scoped suspension (commit to first denial): ${ms} ms`);
    const v3 = sealFor(REFC, SC, 3, 'Signed Tenant C v3');
    await engineA.publish(v3, 1); await engineA.activate({ host: SC, siteRef: REFC, publicationVersion: 3, locale: 'en', bindingEpoch: 1, snapshotHash: v3.hash }); await beat();
    await until(async () => { const r = await get2(SC); return r.status === 200 && (await r.text()).includes('Signed Tenant C v3'); }, 10_000);
    const old = sealFor(REFC, SC, 2, 'Signed Tenant C v2', 'med_e2esgn0003');
    await engineA.activate({ host: SC, siteRef: REFC, publicationVersion: 2, locale: 'en', bindingEpoch: 1, snapshotHash: old.hash }); await beat();
    await sleep(1200);
    assert.equal((await get2(SC)).status, 404, 'the revoked version never serves again, even when the pointer goes back to it');
    await engineA.activate({ host: SC, siteRef: REFC, publicationVersion: 3, locale: 'en', bindingEpoch: 1, snapshotHash: v3.hash }); await beat();
    await until(async () => (await get2(SC)).status === 200, 10_000);
  });
  await check('SIGNED: tamper and cross-tenant attempts all answer the same empty 404 as an unknown host', async () => {
    const unknown = await get2('nobody.example.test'); assert.equal(unknown.status, 404); assert.equal(await unknown.text(), '');
    // object edited after signing
    const ok = await (await get2(SB)).text(); assert.match(ok, /Signed Tenant B/);
    const objB = join(store2, objectKey(REFB, 1, 'en'));
    const orig = (await import('node:fs')).readFileSync(objB, 'utf8');
    writeFileSync(objB, orig.replace('Signed Tenant B', 'Edited by an attacker'));
    for (const r of [await get2(SB)]) { assert.equal(r.status, 404); assert.equal(await r.text(), ''); }
    writeFileSync(objB, orig);
    assert.equal((await get2(SB)).status, 200, 'restored object serves again');
    // tenant B pointer replaced by tenant C pointer (valid signature, wrong host)
    const ptrB = join(store2, hostKey(SB)); const origPtr = (await import('node:fs')).readFileSync(ptrB, 'utf8');
    writeFileSync(ptrB, (await import('node:fs')).readFileSync(join(store2, hostKey(SC)), 'utf8'));
    assert.equal((await get2(SB)).status, 404);
    writeFileSync(ptrB, origPtr);
    // flipped signature
    const doc = JSON.parse(origPtr); doc.sig = (doc.sig[0] === 'A' ? 'B' : 'A') + doc.sig.slice(1); writeFileSync(ptrB, JSON.stringify(doc));
    assert.equal((await get2(SB)).status, 404);
    writeFileSync(ptrB, origPtr);
    assert.equal((await get2(SB)).status, 200);
      });
  await check('SIGNED: spoofed Host / X-Forwarded-Host / Forwarded / service headers are refused; the signed host alone decides', async () => {
    const spoof = { host: SA, 'x-forwarded-host': SB, forwarded: `host=${SB}`, 'x-original-host': SB, 'x-kiorly-service': 'snapshot' };
    const none = await fetch(`${base2}/`, { headers: spoof }); assert.equal(none.status, 421); assert.equal(await none.text(), '');
    const r = await get2(SB, '/', { headers: { 'x-forwarded-host': SC, forwarded: `host=${SC}` } });
    assert.match(await r.text(), /Signed Tenant B/);
    const dup = await fetch(`${base2}/`, { headers: { ...signIngressHeaders({ secrets: [SECRET], host: SB, edgeId: 'e', nowMs: Date.now() }), 'x-kiorly-edge-host': `${SB}, ${SC}` } });
    assert.equal(dup.status, 421);
  });
  await check('SIGNED: key rotation under load: the snapshot and revocation signers both switch keys with no denied request and no readiness drop', async () => {
    const codes = []; let run = true;
    const probe = (async () => { while (run) { codes.push((await get2(SB)).status, (await fetch(`${base2}/readyz`)).status); await sleep(150); } })();
    await sleep(1000);
    clearInterval(beating); await chain;                                                       // one signer at a time while the key changes
    feed = await FeedSigner.resume(adapter, feedCfg(revKeyB), ring); await beat(); beating = setInterval(beat, 2000); // revocation signer: A to B, the chain continues
    await activate(engineB, REFB, SB, 2, 'Signed Tenant B v2');                               // snapshot signer: B signs the new pointer and manifest
    await sleep(5000);
    run = false; await probe;
    assert.ok(codes.length > 20);
    assert.deepEqual([...new Set(codes)].sort(), [200], `non-200 during rotation: ${[...new Set(codes)].join(',')} ${(await (await fetch(`${base2}/metrics`)).text()).split('\n').filter((l) => /integrity|rollback|rejected|requests/.test(l)).join(' | ')}`);
    assert.match(await (await get2(SB)).text(), /Signed Tenant B v2/);
    assert.match(await (await get2(SB, '/')).text(), /Signed Tenant B v2/);
  });
  // Last-known-good while the store is unreadable is pinned in-process on a real directory (apps/snapshot-server/src/lkg-fs.test.ts): a bind-mounted file turned into a directory is reported as missing, not unreadable, by some container runtimes, so it cannot prove the case here.
  await check('SIGNED: a stalled feed fails closed within the dead-man window (site 503 and readiness 503), and recovers on the next heartbeat', async () => {
    clearInterval(beating); beating = null; await chain;
    const t0 = Date.now();
    const ms = await until(async () => (await get2(SB)).status === 503, 10_000);
    console.log(`      stalled-feed fail-closed after ${Date.now() - t0} ms (heartbeat validity 8 s, 1 s reserve)`);
    assert.ok(ms <= 8_000);
    const rz = await fetch(`${base2}/readyz`); assert.equal(rz.status, 503); assert.match(await rz.text(), /revocation_not_authoritative/);
    await until(async () => (await metric('revocation_feed_authoritative')) === 0, 3000); // the gauge refreshes on the next poll (500 ms here)
    beating = setInterval(beat, 2000); await beat();
    await until(async () => (await get2(SB)).status === 200, 8000);
  });
} finally {
  try { docker('rm', '-f', NAME); } catch { /* already gone */ }
  try { docker('rm', '-f', `${NAME}-signed`); } catch { /* already gone */ }
  rmSync(store, { recursive: true, force: true });
  rmSync(store2, { recursive: true, force: true });
  if (!arg('--image')) { try { docker('rmi', image); } catch { /* in use or gone */ } }
}
const failed = results.filter(([, s]) => s !== 'PASS');
for (const [n, s] of results) console.log(`${s === 'PASS' ? 'PASS' : 'FAIL'}  ${n}${s === 'PASS' ? '' : `\n      ${s}`}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed (synthetic data, private loopback port ${PORT}, container and store removed)`);
process.exit(failed.length || results.length === 0 ? 1 : 0);
