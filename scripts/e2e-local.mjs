#!/usr/bin/env node
/* global console, process, fetch, setTimeout */
// Local end-to-end for the snapshot data plane: publish (real sealSnapshot) -> store -> signed request -> render -> theme -> structured-data parity,
// against the REAL container image (run read-only, no capabilities, like the compose service) on a private loopback port. Synthetic data only; nothing leaves this machine; the container and the temp store are deleted afterwards.
//   npm run build && node scripts/e2e-local.mjs [--image <name:tag>]        (builds the image from this checkout when --image is not given)
// Needs: docker, Node 24, the workspace built (`npm run build`).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { sealSnapshot } = await import(join(root, 'packages/site-model/dist/index.js'));
const { signIngressHeaders } = await import(join(root, 'packages/edge-signer/dist/index.js'));

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const SECRET = 'synthetic-e2e-ingress-secret';
const PORT = 43000 + Math.floor(Math.random() * 900);
const NAME = `kx-sites-e2e-${process.pid}`;
const image = arg('--image') ?? `kx-sites-e2e:${process.pid}`;
const store = mkdtempSync(join(tmpdir(), 'kx-sites-e2e-'));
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
} finally {
  try { docker('rm', '-f', NAME); } catch { /* already gone */ }
  rmSync(store, { recursive: true, force: true });
  if (!arg('--image')) { try { docker('rmi', image); } catch { /* in use or gone */ } }
}
const failed = results.filter(([, s]) => s !== 'PASS');
for (const [n, s] of results) console.log(`${s === 'PASS' ? 'PASS' : 'FAIL'}  ${n}${s === 'PASS' ? '' : `\n      ${s}`}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed (synthetic data, private loopback port ${PORT}, container and store removed)`);
process.exit(failed.length || results.length === 0 ? 1 : 0);
