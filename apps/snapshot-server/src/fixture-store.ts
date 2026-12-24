import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RevocationEvent } from '@kiorly/provider-sites-revocation';
import type { HostEntry, RevocationSource, SnapshotRecord, SnapshotStore, Unavailable } from './ports.js';

/**
 * Read-only directory store for LOCAL end-to-end runs and a private TEST rehearsal. It is NOT the production store (that is object storage, design 5.2).
 * It implements the same two ports the handler already uses, so everything after the port (tombstones, hash check, validation, revocations, rendering) is the real code path.
 * Layout (the publisher stand-in in `scripts/e2e-local.mjs` writes it with the real `sealSnapshot`):
 *   hosts/<canonicalHost>.json                       HostEntry
 *   sites/<publicRef>/v<N>/<locale>.json             the sealed snapshot object (`SealedSnapshot.objectKey`)
 *   sites/<publicRef>/v<N>/<locale>.meta.json        { "bindingEpoch": number }
 *   revocations/<publicRef>.json                     RevocationEvent[]   (a missing file means none, which is only acceptable for a fixture)
 * Every path part is checked against a closed pattern before it touches the file system (no traversal). A missing file is `null`; any other read or parse problem is UNAVAILABLE.
 */
export const FIXTURE_DIR_ENV = 'SNAPSHOT_FIXTURE_DIR';
/** The fixture store is refused when the environment says it is pilot or production. */
export const fixtureModeAllowed = (kxEnv: string | undefined): boolean => kxEnv !== 'prod' && kxEnv !== 'pilot';

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const REF = /^pub_[a-z0-9]{8,32}$/;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const STATES = ['ACTIVE', 'SUSPENDED', 'UNPUBLISHED', 'LAPSED'] as const;

type Read = { kind: 'ok'; value: unknown } | { kind: 'missing' } | { kind: 'error' };
async function readJson(path: string): Promise<Read> {
  try { return { kind: 'ok', value: JSON.parse(await readFile(path, 'utf8')) as unknown }; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' }; }
}

const isEntry = (v: unknown): v is HostEntry => {
  if (v === null || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o['host'] === 'string' && typeof o['siteRef'] === 'string' && REF.test(o['siteRef']) && Number.isInteger(o['publicationVersion']) && (o['publicationVersion'] as number) >= 1
    && typeof o['locale'] === 'string' && LOCALE.test(o['locale']) && Number.isInteger(o['bindingEpoch']) && STATES.includes(o['state'] as never) && typeof o['snapshotHash'] === 'string';
};

export function createFixtureStore(dir: string): SnapshotStore & RevocationSource {
  return {
    async getHostEntry(host: string): Promise<HostEntry | null | Unavailable> {
      if (!HOST.test(host)) return null;
      const r = await readJson(join(dir, 'hosts', `${host}.json`));
      if (r.kind === 'missing') return null;
      return r.kind === 'ok' && isEntry(r.value) ? r.value : 'UNAVAILABLE';
    },
    async getSnapshot(siteRef: string, publicationVersion: number, locale: string): Promise<SnapshotRecord | null | Unavailable> {
      if (!REF.test(siteRef) || !Number.isInteger(publicationVersion) || publicationVersion < 1 || !LOCALE.test(locale)) return null;
      const base = join(dir, 'sites', siteRef, `v${publicationVersion}`, locale);
      const [obj, meta] = [await readJson(`${base}.json`), await readJson(`${base}.meta.json`)];
      if (obj.kind === 'missing' || meta.kind === 'missing') return null;
      const epoch = meta.kind === 'ok' && meta.value !== null && typeof meta.value === 'object' ? (meta.value as Record<string, unknown>)['bindingEpoch'] : undefined;
      if (obj.kind !== 'ok' || typeof epoch !== 'number' || !Number.isInteger(epoch)) return 'UNAVAILABLE';
      return { object: obj.value, bindingEpoch: epoch };
    },
    async activeFor(siteRef: string): Promise<readonly RevocationEvent[] | Unavailable> {
      if (!REF.test(siteRef)) return 'UNAVAILABLE';
      const r = await readJson(join(dir, 'revocations', `${siteRef}.json`));
      if (r.kind === 'missing') return [];
      return r.kind === 'ok' && Array.isArray(r.value) ? (r.value as RevocationEvent[]) : 'UNAVAILABLE';
    },
  };
}
