import { createSessionStore, createSiteClient } from '@kiorly/provider-sites-editor-sdk';
import { parseConfig } from './config.js';
import { createController, type View } from './controller.js';
import { dirOf, translator, type Lang } from './i18n.js';
import { renderView } from './views.js';

/** Browser entry. All logic is in the controller and views (tested without a DOM); this file only wires events. */
async function boot(): Promise<void> {
  const root = document.getElementById('app')!;
  let lang: Lang = 'en';
  const paint = (v: View) => { const t = translator(lang); document.documentElement.lang = lang; document.documentElement.dir = dirOf(lang); document.title = t('title'); root.innerHTML = renderView(v, t); };
  const cfg = await fetch('./config.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null).then(parseConfig);
  if (!cfg) return paint({ kind: 'unconfigured' });
  const session = createSessionStore(cfg.allowedParents);
  const client = createSiteClient({ baseUrl: cfg.providerApiBase, getToken: () => session.token() });
  const ctl = createController({ client, organizationId: () => session.get()?.organizationId ?? null, onChange: paint });
  window.addEventListener('message', (ev: MessageEvent) => { if (session.accept(ev.origin, ev.data)) { lang = (session.get()?.locale as Lang) ?? 'en'; void ctl.load(); } });
  root.addEventListener('click', (ev) => {
    const a = (ev.target as HTMLElement).closest('[data-action]')?.getAttribute('data-action');
    if (a === 'publish') void ctl.publish(); else if (a === 'ask-unpublish') ctl.askUnpublish(); else if (a === 'cancel-unpublish') ctl.cancelUnpublish();
    else if (a === 'unpublish') void ctl.unpublish(); else if (a === 'retry') void ctl.load();
  });
  paint({ kind: 'needSession' });
  // Tell the embedding host that the console is ready for the session handshake (the host answers with `kiorly.session`).
  if (window.parent !== window) for (const o of cfg.allowedParents) window.parent.postMessage({ type: 'kiorly.console.ready' }, o);
}
void boot();
