/** Shared harness types. All identifiers are synthetic (`pub_`, `med_`, `evt_` handles, `*.synthetic.test` hosts). */
export interface Req { host: string; path: string; etag?: string }

export interface Resp {
  /** 200 content, 304 not modified (renderer to edge only), 404 generic not found, 503 generic unavailable (fail closed). */
  status: 200 | 304 | 404 | 503;
  body?: { tenantTag: string; version: number; media: string[] };
  etag?: string;
  /** What the renderer asks the CDN to do. */
  cache?: 'NO_CACHE' | { sMaxageS: number; swrS: number };
  /** Test-only headers (the design's black-box tenant tag and a diagnostic reason). Never shown to a real visitor. */
  meta: { node: string; reason: string; siteId?: string; authUntilMs?: number; stale?: boolean; edgeHit?: boolean };
}

export type Respond = (r: Resp) => void;
export interface ServingNode { id: string; kind: 'edge' | 'renderer'; handle(req: Req, cb: Respond): void }

export type EventClass = 'SEC' | 'ENT' | 'CONTENT';
export type EventKind = 'suspend' | 'takedown' | 'consent' | 'reassign' | 'lapse' | 'unpublish' | 'edit' | 'restore';
