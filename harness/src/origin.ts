/** Content channel: the snapshot store. It never decides authorization of a revoked site; the revocation channel does. */
export interface SiteRec { siteId: string; tenantTag: string; version: number; live: boolean; entitled: boolean; media: string[] }
export type OriginResult = { kind: 'OK'; rec: SiteRec } | { kind: 'NOT_FOUND' } | { kind: 'DOWN' };

export class Origin {
  readonly sites = new Map<string, SiteRec>();
  /** host to site; `null` means unbound (NOT_SERVED). */
  readonly bindings = new Map<string, string | null>();
  down = false;

  fetch(host: string): OriginResult {
    if (this.down) return { kind: 'DOWN' };
    const id = this.bindings.get(host);
    if (!id) return { kind: 'NOT_FOUND' };
    const rec = this.sites.get(id);
    if (!rec || !rec.live) return { kind: 'NOT_FOUND' };
    return { kind: 'OK', rec: { ...rec, media: [...rec.media] } };
  }
}
