import { SiteApiError, errorKey, publishAction, canUnpublish, rollbackAction, type AccessView, type DomainBinding, type History, type Overview, type SiteClient } from '@kiorly/provider-sites-editor-sdk';

export type Tab = 'publish' | 'history' | 'access';
/** A secondary panel loads on its own: when it fails the rest of the console keeps working. */
export type Panel<T> = { state: 'idle' } | { state: 'loading' } | { state: 'ready'; data: T } | { state: 'failed' };
export type SiteView = {
  kind: 'site'; overview: Overview; bindings: DomainBinding[]; confirmOff: boolean; busy: boolean; notice: { tone: 'ok' | 'warn'; key: string } | null;
  tab: Tab; history: Panel<History>; access: Panel<AccessView>; confirmRollback: number | null;
};
export type View =
  | { kind: 'loading' } | { kind: 'unconfigured' } | { kind: 'needSession' } | { kind: 'unavailable' }
  | { kind: 'empty' }
  | SiteView;

export interface ControllerDeps { client: SiteClient; organizationId: () => string | null; onChange: (v: View) => void }

/**
 * The console flow, free of any DOM: load the first site of the organisation with its domain status, publish, unpublish. Every failure is mapped to a
 * message key; nothing the service sends is shown raw. When the service is unreachable the console says so and offers a retry; it never throws into the host.
 */
export function createController(d: ControllerDeps) {
  let view: View = { kind: 'loading' };
  let siteId: string | null = null;
  const set = (v: View) => { view = v; d.onChange(v); };
  const siteView = (s: Partial<SiteView> & { overview: Overview; bindings: DomainBinding[] }): View => ({ kind: 'site', confirmOff: false, busy: false, notice: null, tab: 'publish', history: { state: 'idle' }, access: { state: 'idle' }, confirmRollback: null, ...s });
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
      const tab = view.kind === 'site' ? view.tab : 'publish';
      set(siteView({ overview, bindings, notice, tab }));
      // A reload (after publish, unpublish or restore) clears the secondary panels: the open one is read again, a closed one is read when it is opened.
      if (tab !== 'publish') await loadPanel(tab);
    } catch (e) { set(fail(e)); }
  }

  async function loadPanel(tab: Exclude<Tab, 'publish'>): Promise<void> {
    if (view.kind !== 'site') return;
    const id = view.overview.site.siteId;
    const key = tab === 'history' ? 'history' : 'access';
    if (view[key].state !== 'ready') set({ ...view, [key]: { state: 'loading' } } as SiteView);
    try {
      const data = tab === 'history' ? await d.client.history(id) : await d.client.access(id);
      if (view.kind === 'site' && view.overview.site.siteId === id) set({ ...view, [key]: { state: 'ready', data } } as SiteView);
    } catch (e) {
      if (e instanceof SiteApiError && e.code === 'NO_SESSION') return set({ kind: 'needSession' });
      if (view.kind === 'site') set({ ...view, [key]: { state: 'failed' } } as SiteView);
    }
  }

  async function act(run: (o: Overview) => Promise<unknown>, okKey: string): Promise<void> {
    if (view.kind !== 'site') return;
    const cur = view;
    set({ ...cur, busy: true, notice: null });
    try { await run(cur.overview); await load({ tone: 'ok', key: okKey }); }
    catch (e) {
      const key = `err.${errorKey(e)}`;
      if (e instanceof SiteApiError && e.code === 'NO_SESSION') return set({ kind: 'needSession' });
      set({ ...cur, busy: false, confirmOff: false, confirmRollback: null, notice: { tone: 'warn', key } });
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
    /** Opens a tab. History and access are read the first time they are opened and again on request. */
    selectTab: (tab: Tab): Promise<void> => {
      if (view.kind !== 'site' || view.busy) return Promise.resolve();
      set({ ...view, tab, confirmOff: false, confirmRollback: null, notice: null });
      return tab === 'publish' ? Promise.resolve() : loadPanel(tab);
    },
    reloadPanel: (): Promise<void> => (view.kind === 'site' && view.tab !== 'publish' ? loadPanel(view.tab) : Promise.resolve()),
    /** Only a version the SDK rule offers can be asked for; the first click only asks for confirmation. */
    askRollback: (toNumber: number) => {
      if (view.kind !== 'site' || view.busy || view.history.state !== 'ready') return;
      const a = rollbackAction(view.overview, view.history.data);
      if (a.kind === 'rollback' && a.targets.some((r) => r.number === toNumber)) set({ ...view, confirmRollback: toNumber });
    },
    cancelRollback: () => { if (view.kind === 'site') set({ ...view, confirmRollback: null }); },
    /** One restore per confirmation: a second click while busy, or without a confirmation, does nothing. */
    rollback: () => {
      if (view.kind !== 'site' || view.busy || view.confirmRollback === null || view.history.state !== 'ready') return Promise.resolve();
      const a = rollbackAction(view.overview, view.history.data); const n = view.confirmRollback;
      if (a.kind !== 'rollback' || !a.targets.some((r) => r.number === n)) return Promise.resolve();
      return act((o) => d.client.rollback(o.site.siteId, n), 'restored');
    },
  };
}
export type Controller = ReturnType<typeof createController>;
