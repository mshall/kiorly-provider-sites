import { domainStatus, publishAction, canUnpublish, type DomainBinding, type Overview } from '@kiorly/provider-sites-editor-sdk';
import { escapeHtml as h } from '@kiorly/provider-sites-renderer';
import type { View } from './controller.js';

type T = (key: string) => string;
const card = (title: string, body: string) => `<section class="card"><h2>${h(title)}</h2>${body}</section>`;
const msg = (text: string, extra = '') => `<section class="card"><p>${h(text)}</p>${extra}</section>`;
const SAFE_BLOCKER = /^[A-Z0-9_]{2,60}$/;

function publishCard(o: Overview, t: T, v: Extract<View, { kind: 'site' }>): string {
  const a = publishAction(o);
  const state = `<p>${h(t('status'))}: <span class="pill ${o.publicationState === 'LIVE' ? 'ok' : o.publicationState === 'SUSPENDED' ? 'warn' : 'off'}">${h(t(`state.${o.publicationState}`))}</span></p>`;
  const url = `<p>${h(t('address'))}: ${o.url && /^https:\/\//.test(o.url) ? `<a href="${h(o.url)}" target="_blank" rel="noreferrer noopener" dir="ltr">${h(o.url)}</a>` : `<span class="muted">${h(t('none'))}</span>`}</p>`;
  const blockers = o.readiness && !o.readiness.ready ? `<ul data-testid="blockers">${o.readiness.blockers.map((b) => `<li>${h(SAFE_BLOCKER.test(b.code) ? t(`blocker.${b.code}`) : t('blocker.default'))}</li>`).join('')}</ul>` : '';
  const why = a.kind === 'none' && a.reason !== 'NO_DRAFT' ? `<p class="muted" data-testid="why">${h(t(`why.${a.reason}`))}</p>` : '';
  const publishBtn = a.kind === 'publish' ? `<button type="button" data-action="publish"${v.busy ? ' disabled' : ''}>${h(t('publish'))}</button>` : '';
  const off = !canUnpublish(o) ? '' : v.confirmOff
    ? `<button type="button" class="danger" data-action="unpublish"${v.busy ? ' disabled' : ''}>${h(t('confirmUnpublish'))}</button> <button type="button" class="secondary" data-action="cancel-unpublish">${h(t('cancel'))}</button>`
    : `<button type="button" class="secondary" data-action="ask-unpublish"${v.busy ? ' disabled' : ''}>${h(t('unpublish'))}</button>`;
  const notice = v.notice ? `<p role="status" class="pill ${v.notice.tone}" data-testid="notice">${h(t(v.notice.key))}</p>` : '';
  return card(t('title'), `${state}${url}${blockers}${why}<div class="row">${publishBtn}${off}</div>${notice}`);
}

function domainsCard(bindings: readonly DomainBinding[], t: T): string {
  if (!bindings.length) return card(t('domains'), `<p class="muted">${h(t('noDomains'))}</p>`);
  const rows = bindings.map((b) => {
    const s = domainStatus(b);
    return `<li class="row"><span dir="ltr">${h(b.host)}${b.isPrimary ? ` <span class="muted">· ${h(t('primary'))}</span>` : ''}</span><span class="pill ${s.tone}">${h(t(`domain.${s.key}`))}${s.attention ? ` · ${h(t('attention'))}` : ''}</span></li>`;
  }).join('');
  return card(t('domains'), `<ul data-testid="domains">${rows}</ul>`);
}

/** The whole screen as escaped markup. Every string from the service goes through `escapeHtml`; status words come from the console's own table. */
export function renderView(v: View, t: T): string {
  switch (v.kind) {
    case 'loading': return msg(t('loading'));
    case 'unconfigured': return msg(t('notConfigured'));
    case 'needSession': return msg(t('needSession'));
    case 'unavailable': return msg(t('unavailable'), `<button type="button" data-action="retry">${h(t('retry'))}</button>`);
    case 'empty': return msg(t('noSites'));
    case 'site': return publishCard(v.overview, t, v) + domainsCard(v.bindings, t);
  }
}
