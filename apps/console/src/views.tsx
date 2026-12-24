import type { ReactElement, ReactNode } from 'react';
import { Button, EmptyState, ErrorState, LoadingState, StatusPill } from '@kiorly/ui-components/react';
import { Card, CardLabel, CardList, ListRow } from '@kiorly/ui-components/cards';
import { domainStatus, publishAction, canUnpublish, rollbackAction, type AccessView, type DomainBinding, type History, type Overview, type RevisionSummary } from '@kiorly/provider-sites-editor-sdk';
import type { Panel, SiteView, Tab, View } from './controller.js';

type T = (key: string) => string;
/** What a click does. The views never call the service; the controller does. Tests render without handlers. */
export interface Actions {
  retry(): void; publish(): void; askUnpublish(): void; cancelUnpublish(): void; unpublish(): void;
  selectTab(tab: Tab): void; askRollback(n: number): void; cancelRollback(): void; rollback(): void; reloadPanel(): void;
}
const noop = () => undefined;
export const noActions: Actions = { retry: noop, publish: noop, askUnpublish: noop, cancelUnpublish: noop, unpublish: noop, selectTab: noop, askRollback: noop, cancelRollback: noop, rollback: noop, reloadPanel: noop };

const SAFE_BLOCKER = /^[A-Z0-9_]{2,60}$/;
type PillTone = 'success' | 'warning' | 'danger' | 'neutral';
const TONE: Record<string, PillTone> = { ok: 'success', wait: 'warning', warn: 'danger', off: 'neutral' };
/** The service sends strings, but only the console's own words and plain text reach the screen; React escapes every interpolation. */
const day = (iso: string | null): string => { const d = iso ? new Date(iso) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : ''; };
const Section = ({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) => (
  <Card data-testid={testId}><CardLabel as="h2">{title}</CardLabel>{children}</Card>
);
const Message = ({ text, action }: { text: string; action?: ReactNode }) => <Card><p>{text}</p>{action}</Card>;

function PublishCard({ o, t, v, a }: { o: Overview; t: T; v: SiteView; a: Actions }) {
  const pa = publishAction(o);
  const stateTone: PillTone = o.publicationState === 'LIVE' ? 'success' : o.publicationState === 'SUSPENDED' ? 'warning' : 'neutral';
  const url = o.url && /^https:\/\//.test(o.url)
    ? <a href={o.url} target="_blank" rel="noreferrer noopener" dir="ltr">{o.url}</a> : <span className="muted">{t('none')}</span>;
  return (
    <Section title={t('title')}>
      <p>{t('status')}: <StatusPill tone={stateTone}>{t(`state.${o.publicationState}`)}</StatusPill></p>
      <p>{t('address')}: {url}</p>
      {o.readiness && !o.readiness.ready ? <ul data-testid="blockers">{o.readiness.blockers.map((b, i) => <li key={i}>{t(SAFE_BLOCKER.test(b.code) ? `blocker.${b.code}` : 'blocker.default')}</li>)}</ul> : null}
      {pa.kind === 'none' && pa.reason !== 'NO_DRAFT' ? <p className="muted" data-testid="why">{t(`why.${pa.reason}`)}</p> : null}
      <div className="row">
        {pa.kind === 'publish' ? <Button data-action="publish" disabled={v.busy} loading={v.busy} loadingLabel={t('loading')} onClick={a.publish}>{t('publish')}</Button> : null}
        {!canUnpublish(o) ? null : v.confirmOff
          ? <><Button variant="danger" data-action="unpublish" disabled={v.busy} onClick={a.unpublish}>{t('confirmUnpublish')}</Button> <Button variant="secondary" data-action="cancel-unpublish" onClick={a.cancelUnpublish}>{t('cancel')}</Button></>
          : <Button variant="secondary" data-action="ask-unpublish" disabled={v.busy} onClick={a.askUnpublish}>{t('unpublish')}</Button>}
      </div>
      {v.notice ? <p role="status" data-testid="notice"><StatusPill tone={v.notice.tone === 'ok' ? 'success' : 'danger'}>{t(v.notice.key)}</StatusPill></p> : null}
    </Section>
  );
}

function DomainsCard({ bindings, t }: { bindings: readonly DomainBinding[]; t: T }) {
  if (!bindings.length) return <Section title={t('domains')}><p className="muted">{t('noDomains')}</p></Section>;
  return (
    <Section title={t('domains')}>
      <CardList data-testid="domains">
        {bindings.map((b, i) => {
          const s = domainStatus(b);
          return <ListRow key={b.bindingId} order={i}
            title={<span dir="ltr">{b.host}</span>} sub={b.isPrimary ? t('primary') : undefined}
            end={<StatusPill tone={TONE[s.tone] ?? 'neutral'}>{`${t(`domain.${s.key}`)}${s.attention ? ` · ${t('attention')}` : ''}`}</StatusPill>} />;
        })}
      </CardList>
    </Section>
  );
}

const revisionLabel = (r: RevisionSummary, t: T): string => `${t('version')} ${r.number}${r.kind === 'ROLLBACK' && r.rollbackOfNumber !== null ? ` · ${t('restoredFrom')} ${r.rollbackOfNumber}` : ''}`;

function HistoryPanel({ o, p, v, t, a }: { o: Overview; p: Panel<History>; v: SiteView; t: T; a: Actions }) {
  if (p.state === 'idle' || p.state === 'loading') return <LoadingState label={t('loading')} />;
  if (p.state === 'failed') return <ErrorState title={t('historyFailed')} description={t('err.UNAVAILABLE')} action={<Button data-action="reload-panel" onClick={a.reloadPanel}>{t('retry')}</Button>} />;
  const h = p.data; const ra = rollbackAction(o, h);
  const targets = new Set(ra.kind === 'rollback' ? ra.targets.map((r) => r.number) : []);
  return (
    <>
      <Section title={t('history')} testId="history">
        {ra.kind === 'none' && ra.reason !== 'NOTHING_TO_RESTORE' ? <p className="muted" data-testid="rollback-why">{t(`rollback.${ra.reason}`)}</p> : null}
        {h.revisions.length === 0 ? <p className="muted">{t('historyEmpty')}</p> : (
          <CardList>
            {h.revisions.map((r, i) => {
              const live = r.number === h.live?.revisionNumber;
              const asked = v.confirmRollback === r.number;
              const end = live ? <StatusPill tone="success">{t('current')}</StatusPill>
                : asked ? <span className="row"><Button variant="danger" data-action="rollback" disabled={v.busy} onClick={a.rollback}>{t('confirmRestore')}</Button> <Button variant="secondary" data-action="cancel-rollback" onClick={a.cancelRollback}>{t('cancel')}</Button></span>
                : targets.has(r.number) ? <Button variant="secondary" size="sm" data-action="ask-rollback" data-number={r.number} disabled={v.busy} onClick={() => a.askRollback(r.number)}>{t('restore')}</Button> : null;
              return <ListRow key={r.revisionId} order={i} title={revisionLabel(r, t)} sub={`${t(`revision.${r.state}`)}${day(r.publishedAt ?? r.createdAt) ? ` · ${day(r.publishedAt ?? r.createdAt)}` : ''}`} end={end} />;
            })}
          </CardList>
        )}
        {v.notice ? <p role="status" data-testid="notice"><StatusPill tone={v.notice.tone === 'ok' ? 'success' : 'danger'}>{t(v.notice.key)}</StatusPill></p> : null}
      </Section>
      <Section title={t('events')} testId="events">
        {h.events.length === 0 ? <p className="muted">{t('noEvents')}</p> : (
          <CardList>{h.events.map((e, i) => <ListRow key={i} order={i} title={t(`event.${/^[A-Z_]{2,40}$/.test(e.event) ? e.event : 'default'}`)} sub={day(e.createdAt) || undefined} />)}</CardList>
        )}
      </Section>
    </>
  );
}

function AccessPanel({ o, p, t, a }: { o: Overview; p: Panel<AccessView>; t: T; a: Actions }) {
  if (p.state === 'idle' || p.state === 'loading') return <LoadingState label={t('loading')} />;
  if (p.state === 'failed') return <ErrorState title={t('accessFailed')} description={t('err.UNAVAILABLE')} action={<Button data-action="reload-panel" onClick={a.reloadPanel}>{t('retry')}</Button>} />;
  const isOwner = o.you.roles.includes('OWNER');
  return (
    <>
      <Section title={t('policy')}><p data-testid="policy">{t(p.data.policy.separationOfDuties ? 'policy.on' : 'policy.off')}</p></Section>
      <Section title={t('access')} testId="access">
        {!isOwner ? <p className="muted">{t('ownersOnly')}</p> : p.data.grants.length === 0 ? <EmptyState title={t('noGrants')} headingLevel={3} /> : (
          <CardList>
            {p.data.grants.map((g, i) => <ListRow key={g.sub} order={i}
              title={<span>{t('member')} <span dir="ltr" className="muted">…{g.sub.slice(-6)}</span></span>}
              end={<span className="row">{g.roles.map((r) => <StatusPill key={r} tone="neutral" dot={false}>{t(`role.${r}`)}</StatusPill>)}</span>} />)}
          </CardList>
        )}
        <p className="muted">{t('accessNote')}</p>
      </Section>
    </>
  );
}

function Tabs({ v, t, a }: { v: SiteView; t: T; a: Actions }) {
  const tabs: Tab[] = ['publish', 'history', 'access'];
  return (
    <nav aria-label={t('tab')} className="tabs">
      {tabs.map((k) => <Button key={k} variant={v.tab === k ? 'primary' : 'ghost'} size="sm" aria-current={v.tab === k ? 'page' : undefined} data-action="tab" data-tab={k} disabled={v.busy} onClick={() => a.selectTab(k)}>{t(`tab.${k}`)}</Button>)}
    </nav>
  );
}

/** The whole screen. Every string from the service is rendered as text by React; status words come from the console's own table. */
export function renderView(v: View, t: T, a: Actions = noActions): ReactElement {
  switch (v.kind) {
    case 'loading': return <LoadingState label={t('loading')} />;
    case 'unconfigured': return <Message text={t('notConfigured')} />;
    case 'needSession': return <Message text={t('needSession')} />;
    case 'unavailable': return <Message text={t('unavailable')} action={<Button data-action="retry" onClick={a.retry}>{t('retry')}</Button>} />;
    case 'empty': return <Message text={t('noSites')} />;
    case 'site': return (
      <>
        <Tabs v={v} t={t} a={a} />
        {v.tab === 'publish' ? <><PublishCard o={v.overview} t={t} v={v} a={a} /><DomainsCard bindings={v.bindings} t={t} /></>
          : v.tab === 'history' ? <HistoryPanel o={v.overview} p={v.history} v={v} t={t} a={a} />
          : <AccessPanel o={v.overview} p={v.access} t={t} a={a} />}
      </>
    );
  }
}
