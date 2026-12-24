import { describe, expect, it } from 'vitest';
import type { DomainBinding, Overview } from '@kiorly/provider-sites-editor-sdk';
import type { View } from './controller.js';
import { translator } from './i18n.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderView } from './views.js';

const render = (v: View, t: (k: string) => string): string => renderToStaticMarkup(renderView(v, t));

const t = translator('en'); const tAr = translator('ar');
const ov = (over: Partial<Overview> = {}): Overview => ({
  site: { siteId: 's', slug: 'x', publication: 'PUBLISHED', publicationVersion: 1, entitlement: 'ACTIVE', branchId: null }, url: 'https://x.example', domains: [], publicationState: 'LIVE', live: null,
  draft: { revisionId: 'r1', number: 2, state: 'DRAFT', version: 1, changeCount: 1, staleBase: false }, readiness: { ready: true, blockers: [] },
  health: { registryPending: false, degradedDomains: [], suspended: false }, you: { roles: ['PUBLISHER'] }, ...over,
});
const bind = (over: Partial<DomainBinding> = {}): DomainBinding => ({ bindingId: 'b', host: 'x.example', origin: 'INCLUDED', isPrimary: true, state: 'ACTIVE', lastError: null, tls: { state: 'ISSUED', notAfter: null, lastProbeOk: true }, ...over });
const site = (o: Overview, bindings: DomainBinding[] = [], over: Record<string, unknown> = {}): View => ({ kind: 'site', overview: o, bindings, confirmOff: false, busy: false, notice: null, tab: 'publish', history: { state: 'idle' }, access: { state: 'idle' }, confirmRollback: null, ...over } as View);

describe('console views', () => {
  it('shows publish and unpublish for a publisher of a live site with a ready draft', () => {
    const html = render(site(ov()), t);
    expect(html).toContain('data-action="publish"'); expect(html).toContain('data-action="ask-unpublish"'); expect(html).toContain('Live');
  });
  it('asks for confirmation before offering the destructive button', () => {
    const html = render(site(ov(), [], { confirmOff: true }), t);
    expect(html).toContain('data-action="unpublish"'); expect(html).toContain('data-action="cancel-unpublish"'); expect(html).not.toContain('data-action="ask-unpublish"');
  });
  it('hides publish for a role that cannot publish, with the reason; no buttons at all for an author on a draft site', () => {
    const html = render(site(ov({ you: { roles: ['AUTHOR'] }, publicationState: 'NOT_PUBLISHED' })), t);
    expect(html).not.toContain('data-action="publish"'); expect(html).not.toContain('ask-unpublish'); expect(html).toContain('Only a publisher can publish.');
  });
  it('lists readiness blockers by their own words and never prints an unknown code or markup from the service', () => {
    const html = render(site(ov({ readiness: { ready: false, blockers: [{ code: 'PROFILE_MISSING' }, { code: '<img src=x onerror=alert(1)>' }] } })), t);
    expect(html).not.toContain('data-action="publish"'); expect(html).not.toContain('<img'); expect(html).not.toContain('onerror');
    expect(html).toContain('Something needs fixing before you can publish.');
  });
  it('escapes every service string (host, url) and refuses a non-https address as a link', () => {
    const evil = '"><script>alert(1)</script>';
    const html = render(site(ov({ url: `javascript:${evil}` }), [bind({ host: evil })]), t);
    expect(html).not.toContain('<script>'); expect(html).not.toContain('href="javascript');
    expect(render(site(ov({ url: `https://a.example/${evil}` })), t)).not.toContain('<script>');
  });
  it('domain status: healthy, waiting and problem are separate, and a failed certificate is not shown as active', () => {
    const html = render(site(ov(), [bind(), bind({ host: 'w.example', state: 'PENDING_PROOF', isPrimary: false }), bind({ host: 'f.example', isPrimary: false, tls: { state: 'FAILED', notAfter: null, lastProbeOk: false } })]), t);
    expect(html).toContain('data-tone="success"'); expect(html).toContain('Active'); expect(html).toContain('Waiting for the ownership record'); expect(html).toContain('Problem detected · Needs attention');
  });
  it('service down: one plain message with retry; not configured and missing session are distinct', () => {
    expect(render({ kind: 'unavailable' }, t)).toContain('data-action="retry"');
    expect(render({ kind: 'unavailable' }, t)).toContain('keeps working');
    expect(render({ kind: 'unconfigured' }, t)).toContain('not configured');
    expect(render({ kind: 'needSession' }, t)).toContain('Open My website from your Kiorly app');
  });
  it('arabic words are used, and a missing translation falls back to english, never a raw key', () => {
    expect(render(site(ov()), tAr)).toContain('نشر');
    expect(tAr('domain.TLS_PENDING')).toBe('Securing the connection');
    expect(t('nope.nothing')).toBe('nope.nothing');
  });
  it('a notice is rendered as status text', () => {
    expect(render(site(ov(), [], { notice: { tone: 'warn', key: 'err.PUBLISH_BLOCKED' } }), t)).toContain('The site is not ready to publish.');
  });

  describe('history and access', () => {
    const rev = (number: number, state: string, extra: Record<string, unknown> = {}) => ({ revisionId: `r${number}`, number, state, kind: 'EDIT', rollbackOfNumber: null, publishedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z', ...extra });
    const history = { live: { revisionId: 'r3', revisionNumber: 3, publishedAt: 'p' }, revisions: [rev(3, 'PUBLISHED'), rev(2, 'SUPERSEDED', { kind: 'ROLLBACK', rollbackOfNumber: 1 }), rev(1, 'SUPERSEDED')], events: [{ event: 'PUBLISHED', createdAt: '2026-12-02T00:00:00Z' }, { event: '<img src=x onerror=alert(1)>', createdAt: null }] };
    const tab = (extra: Record<string, unknown>, o = ov()) => site(o, [], { tab: 'history', history: { state: 'ready', data: history }, ...extra });
    it('shows the tab bar with the open tab marked', () => {
      const html = render(site(ov()), t);
      expect(html).toContain('data-tab="history"'); expect(html).toContain('data-tab="access"'); expect(html).toContain('aria-current="page"');
    });
    it('lists versions: the live one is marked, earlier ones can be restored, rollbacks say where they came from', () => {
      const html = render(tab({}), t);
      expect(html).toContain('Live now'); expect(html).toContain('data-action="ask-rollback" data-number="2"'); expect(html).toContain('data-action="ask-rollback" data-number="1"');
      expect(html).not.toContain('data-number="3"'); expect(html).toContain('Restored from version 1'); expect(html).toContain('2026-12-01');
    });
    it('asks for confirmation on the chosen version only', () => {
      const html = render(tab({ confirmRollback: 2 }), t);
      expect(html).toContain('data-action="rollback"'); expect(html).toContain('data-action="cancel-rollback"'); expect(html).toContain('data-number="1"'); expect(html).not.toContain('data-number="2"');
    });
    it('a role that cannot restore sees the reason and no restore buttons', () => {
      const html = render(tab({}, ov({ you: { roles: ['AUTHOR'] } })), t);
      expect(html).not.toContain('ask-rollback'); expect(html).toContain('Only a publisher can restore an earlier version.');
    });
    it('activity uses the console words and never prints an unknown event or markup from the service', () => {
      const html = render(tab({}), t);
      expect(html).toContain('Recent activity'); expect(html).toContain('Published'); expect(html).toContain('Activity'); expect(html).not.toContain('<img'); expect(html).not.toContain('onerror');
    });
    it('loading, failure and empty history are plain states', () => {
      expect(render(site(ov(), [], { tab: 'history', history: { state: 'loading' } }), t)).toContain('Loading');
      const failed = render(site(ov(), [], { tab: 'history', history: { state: 'failed' } }), t);
      expect(failed).toContain('The history could not be loaded.'); expect(failed).toContain('data-action="reload-panel"');
      expect(render(site(ov(), [], { tab: 'history', history: { state: 'ready', data: { live: null, revisions: [], events: [] } } }), t)).toContain('No versions yet.');
    });
    const access = (roles: string[], grants: unknown[], sod = false) => site(ov({ you: { roles } as Overview['you'] }), [], { tab: 'access', access: { state: 'ready', data: { grants, policy: { separationOfDuties: sod } } } });
    it('owners see members with their roles (id shortened, never a name the API does not send); others only the policy', () => {
      const html = render(access(['OWNER'], [{ sub: 'user-abcdef-123456', roles: ['AUTHOR', 'PUBLISHER'], branchIds: [] }], true), t);
      expect(html).toContain('…123456'); expect(html).not.toContain('user-abcdef'); expect(html).toContain('Author'); expect(html).toContain('Publisher'); expect(html).toContain('A second person must approve every change.');
      const other = render(access(['AUTHOR'], []), t);
      expect(other).toContain('Only owners can see the list of members.'); expect(other).toContain('One person can publish their own changes.');
    });
    it('access has no write controls (granting stays in the Business app)', () => {
      const html = render(access(['OWNER'], [{ sub: 'u', roles: ['AUTHOR'], branchIds: [] }]), t);
      expect(html).not.toContain('data-action="grant"'); expect(html).toContain('use the access settings in your Kiorly app');
    });
    it('arabic: tabs, restore and roles have words; right-to-left is set by the page, not here', () => {
      expect(render(tab({}), tAr)).toContain('استعادة'); expect(render(access(['OWNER'], [{ sub: 'u1', roles: ['OWNER'], branchIds: [] }]), tAr)).toContain('مالك');
      expect(tAr('tab.history')).toBe('السجل');
    });
  });
});
