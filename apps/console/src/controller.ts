import { SiteApiError, errorKey, publishAction, canUnpublish, type DomainBinding, type Overview, type SiteClient } from '@kiorly/provider-sites-editor-sdk';

export type View =
  | { kind: 'loading' } | { kind: 'unconfigured' } | { kind: 'needSession' } | { kind: 'unavailable' }
  | { kind: 'empty' }
  | { kind: 'site'; overview: Overview; bindings: DomainBinding[]; confirmOff: boolean; busy: boolean; notice: { tone: 'ok' | 'warn'; key: string } | null };

export interface ControllerDeps { client: SiteClient; organizationId: () => string | null; onChange: (v: View) => void }

/**
 * The console flow, free of any DOM: load the first site of the organisation with its domain status, publish, unpublish. Every failure is mapped to a
 * message key; nothing the service sends is shown raw. When the service is unreachable the console says so and offers a retry; it never throws into the host.
 */
export function createController(d: ControllerDeps) {
  let view: View = { kind: 'loading' };
  let siteId: string | null = null;
  const set = (v: View) => { view = v; d.onChange(v); };
  const siteView = (s: Partial<Extract<View, { kind: 'site' }>> & { overview: Overview; bindings: DomainBinding[] }): View => ({ kind: 'site', confirmOff: false, busy: false, notice: null, ...s });
  const fail = (e: unknown): View => (e instanceof SiteApiError && e.code === 'NO_SESSION' ? { kind: 'needSession' } : { kind: 'unavailable' });

  async function load(notice: { tone: 'ok' | 'warn'; key: string } | null = null): Promise<void> {
    const org = d.organizationId();
    if (!org) return set({ kind: 'needSession' });
    if (view.kind !== 'site') set({ kind: 'loading' });
    try {
      const { sites } = await d.client.sites(org);
      const first = sites.find((s) => s.siteId === siteId) ?? sites[0];
      if (!first) return set({ kind: 'empty' });
      siteId = first.siteId;
      const overview = await d.client.overview(first.siteId);
      // Domain status is secondary: when it fails the publish view still works and shows no domains.
      const bindings = await d.client.domains(org).then((r) => r.sites.find((s) => s.site.siteId === first.siteId)?.bindings ?? []).catch(() => []);
      set(siteView({ overview, bindings, notice }));
    } catch (e) { set(fail(e)); }
  }

  async function act(run: (o: Overview) => Promise<unknown>, okKey: string): Promise<void> {
    if (view.kind !== 'site') return;
    const cur = view;
    set({ ...cur, busy: true, notice: null });
    try { await run(cur.overview); await load({ tone: 'ok', key: okKey }); }
    catch (e) {
      const key = `err.${errorKey(e)}`;
      if (e instanceof SiteApiError && e.code === 'NO_SESSION') return set({ kind: 'needSession' });
      set({ ...cur, busy: false, confirmOff: false, notice: { tone: 'warn', key } });
    }
  }
  return {
    load,
    get view() { return view; },
    /** Publishes the draft only when the SDK rule allows it (the server decides again). A second click while busy does nothing. */
    publish: () => {
      if (view.kind !== 'site' || view.busy) return Promise.resolve();
      const a = publishAction(view.overview);
      if (a.kind !== 'publish') return Promise.resolve();
      return act((o) => d.client.publish(o.site.siteId, a.revisionId), 'published');
    },
    askUnpublish: () => { if (view.kind === 'site' && canUnpublish(view.overview)) set({ ...view, confirmOff: true }); },
    cancelUnpublish: () => { if (view.kind === 'site') set({ ...view, confirmOff: false }); },
    /** Two steps: the first click only asks for confirmation. */
    unpublish: () => {
      if (view.kind !== 'site' || view.busy || !view.confirmOff || !canUnpublish(view.overview)) return Promise.resolve();
      return act((o) => d.client.unpublish(o.site.siteId), 'unpublished');
    },
  };
}
export type Controller = ReturnType<typeof createController>;
