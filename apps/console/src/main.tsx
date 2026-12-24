import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { KiorlyUIProvider } from '@kiorly/ui-components/react';
import { createSessionStore, createSiteClient } from '@kiorly/provider-sites-editor-sdk';
import { parseConfig } from './config.js';
import { createController, type View } from './controller.js';
import { dirOf, translator, type Lang } from './i18n.js';
import { renderView, type Actions } from './views.js';

/** Browser entry. All logic is in the controller and views (tested without a browser); this file only wires them to React and to the host's session message. */
async function boot(): Promise<void> {
  const root = createRoot(document.getElementById('app')!);
  let lang: Lang = 'en';
  let actions: Actions | null = null;
  const paint = (v: View) => {
    const t = translator(lang); const dir = dirOf(lang);
    document.documentElement.lang = lang; document.documentElement.dir = dir; document.title = t('title');
    root.render(<StrictMode><KiorlyUIProvider lang={lang} dir={dir}>{renderView(v, t, actions ?? undefined)}</KiorlyUIProvider></StrictMode>);
  };
  const cfg = await fetch('./config.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null).then(parseConfig);
  if (!cfg) return paint({ kind: 'unconfigured' });
  const session = createSessionStore(cfg.allowedParents);
  const client = createSiteClient({ baseUrl: cfg.providerApiBase, getToken: () => session.token() });
  const ctl = createController({ client, organizationId: () => session.get()?.organizationId ?? null, onChange: paint });
  actions = {
    retry: () => void ctl.load(), publish: () => void ctl.publish(), askUnpublish: ctl.askUnpublish, cancelUnpublish: ctl.cancelUnpublish, unpublish: () => void ctl.unpublish(),
    selectTab: (tab) => void ctl.selectTab(tab), askRollback: ctl.askRollback, cancelRollback: ctl.cancelRollback, rollback: () => void ctl.rollback(), reloadPanel: () => void ctl.reloadPanel(),
  };
  window.addEventListener('message', (ev: MessageEvent) => { if (session.accept(ev.origin, ev.data)) { lang = (session.get()?.locale as Lang) ?? 'en'; void ctl.load(); } });
  paint({ kind: 'needSession' });
  // Tell the embedding host that the console is ready for the session handshake (the host answers with `kiorly.session`).
  if (window.parent !== window) for (const o of cfg.allowedParents) window.parent.postMessage({ type: 'kiorly.console.ready' }, o);
}
void boot();
