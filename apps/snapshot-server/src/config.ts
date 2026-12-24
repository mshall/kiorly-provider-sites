import { readFileSync } from 'node:fs';
import { parseKeyring, type Keyring } from '@kiorly/provider-sites-signing';
import { fixtureModeAllowed, FIXTURE_DIR_ENV } from './fixture-store.js';
import { INGRESS_SECRETS_ENV, parseIngressSecrets } from './ingress.js';

/**
 * Runtime configuration, read once from the environment and validated up front: a doubtful configuration stops the process instead of serving with a weaker one.
 * Storage is chosen by environment, never by code: `SNAPSHOT_FS_DIR` (filesystem adapter) or `SNAPSHOT_S3_*` (S3-compatible: AWS S3, Huawei OBS, MinIO).
 * Secrets are read from a value or, preferably, from a mounted file (`*_FILE`) so rotation needs no restart of the secret store and nothing sits in the image.
 */
export type StorageConfig =
  | { kind: 'fs'; dir: string }
  | { kind: 's3'; endpoint: string; region: string; bucket: string; pathStyle: boolean; compareAndSwap: boolean; credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }> };

export interface RuntimeConfig {
  port: number;
  kxEnv: string | undefined;
  ingressSecrets: string[];
  mode: 'none' | 'fixture' | 'signed';
  fixtureDir: string | null;
  storage: StorageConfig | null;
  /** Separate failure domain for the revocation feed (own bucket); null = same store as snapshots. */
  feedStorage: StorageConfig | null;
  keyring: Keyring | null;
  feed: { shards: number; maxStalenessMs: number; pollMs: number };
  lkgMaxAgeMs: number;
}

type Env = Readonly<Record<string, string | undefined>>;
const fail = (m: string): never => { throw new Error(`configuration: ${m}`); };
const int = (env: Env, name: string, def: number, min: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fail(`${name} must be an integer ${min}..${max}`);
};
/** A secret from `NAME` or from the file named by `NAME_FILE` (trailing newline removed). Read on every call so a rotated mounted secret is picked up. */
export function secretReader(env: Env, name: string): (() => string | undefined) {
  const file = env[`${name}_FILE`];
  return () => (file ? readFileSync(file, 'utf8').replace(/\r?\n$/, '') : env[name]);
}

function storageFrom(env: Env, p: 'SNAPSHOT' | 'REVOCATION'): StorageConfig | null {
  const dir = env[`${p}_FS_DIR`];
  const bucket = env[`${p}_S3_BUCKET`];
  if (dir && bucket) return fail(`${p}_FS_DIR and ${p}_S3_BUCKET are both set`);
  if (dir) return { kind: 'fs', dir };
  if (!bucket) return null;
  const endpoint = env[`${p}_S3_ENDPOINT`], region = env[`${p}_S3_REGION`];
  if (!endpoint || !region) return fail(`${p}_S3_ENDPOINT and ${p}_S3_REGION are required with ${p}_S3_BUCKET`);
  const id = secretReader(env, `${p}_S3_ACCESS_KEY_ID`), key = secretReader(env, `${p}_S3_SECRET_ACCESS_KEY`), tok = secretReader(env, `${p}_S3_SESSION_TOKEN`);
  if (!id() || !key()) return fail(`${p}_S3_ACCESS_KEY_ID and ${p}_S3_SECRET_ACCESS_KEY (or *_FILE) are required`);
  return {
    kind: 's3', endpoint, region, bucket, pathStyle: env[`${p}_S3_PATH_STYLE`] !== 'false', compareAndSwap: env[`${p}_S3_COMPARE_AND_SWAP`] === 'true',
    credentials: async () => { const t = tok(); return { accessKeyId: id() as string, secretAccessKey: key() as string, ...(t ? { sessionToken: t } : {}) }; },
  };
}

export function loadConfig(env: Env): RuntimeConfig {
  const port = int(env, 'PORT', 4320, 1, 65535);
  const kxEnv = env['KX_ENV'];
  const fixtureDir = env[FIXTURE_DIR_ENV] ? (env[FIXTURE_DIR_ENV] as string) : null;
  if (fixtureDir !== null && !fixtureModeAllowed(kxEnv)) fail(`${FIXTURE_DIR_ENV} is refused when KX_ENV is prod or pilot`);
  const storage = storageFrom(env, 'SNAPSHOT');
  const feedOwn = storageFrom(env, 'REVOCATION');
  if (fixtureDir !== null && (storage || feedOwn)) fail('fixture mode cannot be combined with a signed store');
  const keyringRaw = env['SNAPSHOT_KEYRING'] ?? (env['SNAPSHOT_KEYRING_FILE'] ? readFileSync(env['SNAPSHOT_KEYRING_FILE'], 'utf8') : undefined);
  let keyring: Keyring | null = null;
  if (storage) {
    if (!keyringRaw) fail('a signed store needs SNAPSHOT_KEYRING (or SNAPSHOT_KEYRING_FILE): the node trusts no key it was not given');
    try { keyring = parseKeyring(JSON.parse(keyringRaw as string)); } catch (e) { fail(`keyring: ${(e as Error).message}`); }
    const now = Date.now();
    if ((keyring as Keyring).usable('snapshot', now).length === 0) fail('keyring has no usable snapshot key');
    if ((keyring as Keyring).usable('revocation', now).length === 0) fail('keyring has no usable revocation key');
  }
  const mode: RuntimeConfig['mode'] = fixtureDir !== null ? 'fixture' : storage ? 'signed' : 'none';
  return {
    port, kxEnv, ingressSecrets: parseIngressSecrets(env[INGRESS_SECRETS_ENV]), mode, fixtureDir, storage, feedStorage: feedOwn, keyring,
    feed: { shards: int(env, 'REVOCATION_FEED_SHARDS', 1, 1, 4096), maxStalenessMs: int(env, 'REVOCATION_MAX_STALENESS_MS', 10_000, 1_000, 60_000), pollMs: int(env, 'REVOCATION_POLL_MS', 2_000, 100, 4_000) },
    lkgMaxAgeMs: int(env, 'SNAPSHOT_LKG_MAX_AGE_MS', 24 * 3_600_000, 0, 7 * 24 * 3_600_000),
  };
}
