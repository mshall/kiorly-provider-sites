import { describe, expect, it } from 'vitest';
import type { DomainBinding, Overview } from '@kiorly/provider-sites-editor-sdk';
import type { View } from './controller.js';
import { translator } from './i18n.js';
import { renderView } from './views.js';

const t = translator('en'); const tAr = translator('ar');
const ov = (over: Partial<Overview> = {}): Overview => ({
  site: { siteId: 's', slug: 'x', publication: 'PUBLISHED', publicationVersion: 1, entitlement: 'ACTIVE', branchId: null }, url: 'https://x.example', domains: [], publicationState: 'LIVE', live: null,
  draft: { revisionId: 'r1', number: 2, state: 'DRAFT', version: 1, changeCount: 1, staleBase: false }, readiness: { ready: true, blockers: [] },
  health: { registryPending: false, degradedDomains: [], suspended: false }, you: { roles: ['PUBLISHER'] }, ...over,
});
const bind = (over: Partial<DomainBinding> = {}): DomainBinding => ({ bindingId: 'b', host: 'x.example', origin: 'INCLUDED', isPrimary: true, state: 'ACTIVE', lastError: null, tls: { state: 'ISSUED', notAfter: null, lastProbeOk: true }, ...over });
const site = (o: Overview, bindings: DomainBinding[] = [], over: Record<string, unknown> = {}): View => ({ kind: 'site', overview: o, bindings, confirmOff: false, busy: false, notice: null, ...over } as View);

describe('console views', () => {
  it('shows publish and unpublish for a publisher of a live site with a ready draft', () => {
    const html = renderView(site(ov()), t);
    expect(html).toContain('data-action="publish"'); expect(html).toContain('data-action="ask-unpublish"'); expect(html).toContain('Live');
  });
  it('asks for confirmation before offering the destructive button', () => {
    const html = renderView(site(ov(), [], { confirmOff: true }), t);
    expect(html).toContain('data-action="unpublish"'); expect(html).toContain('data-action="cancel-unpublish"'); expect(html).not.toContain('data-action="ask-unpublish"');
  });
  it('hides publish for a role that cannot publish, with the reason; no buttons at all for an author on a draft site', () => {
    const html = renderView(site(ov({ you: { roles: ['AUTHOR'] }, publicationState: 'NOT_PUBLISHED' })), t);
    expect(html).not.toContain('data-action="publish"'); expect(html).not.toContain('ask-unpublish'); expect(html).toContain('Only a publisher can publish.');
  });
  it('lists readiness blockers by their own words and never prints an unknown code or markup from the service', () => {
    const html = renderView(site(ov({ readiness: { ready: false, blockers: [{ code: 'PROFILE_MISSING' }, { code: '<img src=x onerror=alert(1)>' }] } })), t);
    expect(html).not.toContain('data-action="publish"'); expect(html).not.toContain('<img'); expect(html).not.toContain('onerror');
    expect(html).toContain('Something needs fixing before you can publish.');
  });
  it('escapes every service string (host, url) and refuses a non-https address as a link', () => {
    const evil = '"><script>alert(1)</script>';
    const html = renderView(site(ov({ url: `javascript:${evil}` }), [bind({ host: evil })]), t);
    expect(html).not.toContain('<script>'); expect(html).not.toContain('href="javascript');
    expect(renderView(site(ov({ url: `https://a.example/${evil}` })), t)).not.toContain('<script>');
  });
  it('domain status: healthy, waiting and problem are separate, and a failed certificate is not shown as active', () => {
    const html = renderView(site(ov(), [bind(), bind({ host: 'w.example', state: 'PENDING_PROOF', isPrimary: false }), bind({ host: 'f.example', isPrimary: false, tls: { state: 'FAILED', notAfter: null, lastProbeOk: false } })]), t);
    expect(html).toContain('pill ok">Active'); expect(html).toContain('Waiting for the ownership record'); expect(html).toContain('Problem detected · Needs attention');
  });
  it('service down: one plain message with retry; not configured and missing session are distinct', () => {
    expect(renderView({ kind: 'unavailable' }, t)).toContain('data-action="retry"');
    expect(renderView({ kind: 'unavailable' }, t)).toContain('keeps working');
    expect(renderView({ kind: 'unconfigured' }, t)).toContain('not configured');
    expect(renderView({ kind: 'needSession' }, t)).toContain('Open My website from your Kiorly app');
  });
  it('arabic words are used, and a missing translation falls back to english, never a raw key', () => {
    expect(renderView(site(ov()), tAr)).toContain('نشر');
    expect(tAr('domain.TLS_PENDING')).toBe('Securing the connection');
    expect(t('nope.nothing')).toBe('nope.nothing');
  });
  it('a notice is rendered as status text', () => {
    expect(renderView(site(ov(), [], { notice: { tone: 'warn', key: 'err.PUBLISH_BLOCKED' } }), t)).toContain('The site is not ready to publish.');
  });
});
