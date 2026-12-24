import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for S3-compatible object stores (AWS S3, Huawei OBS in its S3 mode, MinIO). Pure function, no network and no clock: the caller passes the time.
 * Written here so the adapter has no SDK dependency (the serving image holds no third-party code) and so the same signer works for every S3-compatible vendor.
 */
export interface SigV4Credentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
export interface SigV4Request {
  method: string;
  /** Host as sent (with a port when not the scheme default). */
  host: string;
  /** Absolute path, already the final form (segments encoded by {@link encodePath}). */
  path: string;
  query?: Readonly<Record<string, string>>;
  /** Extra headers to sign (names are lowercased). `host`, `x-amz-date`, `x-amz-content-sha256` are added here. */
  headers?: Readonly<Record<string, string>>;
  payload: Uint8Array;
  region: string;
  service?: string;
}

const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();
export const sha256Hex = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export const encodePath = (path: string): string => path.split('/').map(enc).join('/');

/** Returns every header to send, including `authorization`, `x-amz-date` and `x-amz-content-sha256`. */
export function signV4(req: SigV4Request, cred: SigV4Credentials, now: Date): Record<string, string> {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const service = req.service ?? 's3';
  const payloadHash = sha256Hex(req.payload);
  const headers: Record<string, string> = { host: req.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(req.headers ?? {})) headers[k.toLowerCase()] = v.trim();
  if (cred.sessionToken) headers['x-amz-security-token'] = cred.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalQuery = Object.entries(req.query ?? {}).map(([k, v]) => [enc(k), enc(v)] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [req.method, req.path, canonicalQuery, ...names.map((n) => `${n}:${headers[n]}`), '', names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${req.region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${cred.secretAccessKey}`, day), req.region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}
