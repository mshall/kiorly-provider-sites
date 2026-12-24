import { describe, expect, it } from 'vitest';
import { SiteApiError, type Overview, type SiteClient } from '@kiorly/provider-sites-editor-sdk';
import { createController, type View } from './controller.js';

const ov = (over: Partial<Overview> = {}): Overview => ({
  site: { siteId: 's1', slug: 'x', publication: 'PUBLISHED', publicationVersion: 1, entitlement: 'ACTIVE', branchId: null }, url: null, domains: [], publicationState: 'LIVE', live: null,
  draft: { revisionId: 'r1', number: 2, state: 'DRAFT', version: 1, changeCount: 1, staleBase: false }, readiness: { ready: true, blockers: [] },
  health: { registryPending: false, degradedDomains: [], suspended: false }, you: { roles: ['PUBLISHER'] }, ...over,
});
function setup(over: Partial<Record<keyof SiteClient, unknown>> = {}, org: string | null = 'o1') {
  const calls: string[] = []; const views: View[] = [];
  const client = {
    sites: async () => { calls.push('sites'); return { sites: [{ siteId: 's1', slug: 'x', branchId: null, publication: 'PUBLISHED', roles: ['PUBLISHER'] }] }; },
    overview: async () => { calls.push('overview'); return ov(); },
    domains: async () => { calls.push('domains'); return { sites: [{ site: { siteId: 's1', slug: 'x', publication: 'PUBLISHED' }, bindings: [{ bindingId: 'b', host: 'x.example', origin: 'INCLUDED', isPrimary: true, state: 'ACTIVE', lastError: null, tls: { state: 'ISSUED', notAfter: null, lastProbeOk: true } }] }] }; },
    publish: async (...a: unknown[]) => { calls.push(`publish:${a.join(',')}`); return { revision: { number: 3 }, registryApplied: true }; },
    unpublish: async (...a: unknown[]) => { calls.push(`unpublish:${a.join(',')}`); return {}; },
    probe: async () => true, ...over,
  } as unknown as SiteClient;
  const ctl = createController({ client, organizationId: () => org, onChange: (v) => views.push(v) });
  return { ctl, calls, views };
}

describe('console controller', () => {
  it('loads the site with its domain status', async () => {
    const { ctl, calls } = setup(); await ctl.load();
    expect(ctl.view.kind).toBe('site'); expect(calls).toEqual(['sites', 'overview', 'domains']);
    expect((ctl.view as { bindings: unknown[] }).bindings).toHaveLength(1);
  });
  it('without a session or organisation it asks the host and calls nothing', async () => {
    const { ctl, calls } = setup({}, null); await ctl.load();
    expect(ctl.view.kind).toBe('needSession'); expect(calls).toEqual([]);
  });
  it('service down at load: unavailable, with a working retry', async () => {
    let down = true;
    const { ctl } = setup({ sites: async () => { if (down) throw new SiteApiError(0, 'NETWORK'); return { sites: [] }; } });
    await ctl.load(); expect(ctl.view.kind).toBe('unavailable');
    down = false; await ctl.load(); expect(ctl.view.kind).toBe('empty');
  });
  it('a domain-status failure does not break the publish view', async () => {
    const { ctl } = setup({ domains: async () => { throw new SiteApiError(503, 'UNAVAILABLE'); } }); await ctl.load();
    expect(ctl.view).toMatchObject({ kind: 'site', bindings: [] });
  });
  it('publish sends the draft revision once, then reloads with a success notice', async () => {
    const { ctl, calls } = setup(); await ctl.load(); calls.length = 0;
    await ctl.publish();
    expect(calls[0]).toBe('publish:s1,r1'); expect(calls.filter((c) => c.startsWith('publish'))).toHaveLength(1);
    expect(ctl.view).toMatchObject({ kind: 'site', notice: { tone: 'ok', key: 'published' } });
  });
  it('publish does nothing when the rule says no (not ready, no role)', async () => {
    const a = setup({ overview: async () => ov({ readiness: { ready: false, blockers: [{ code: 'X' }] } }) }); await a.ctl.load(); a.calls.length = 0; await a.ctl.publish(); expect(a.calls).toEqual([]);
    const b = setup({ overview: async () => ov({ you: { roles: ['AUTHOR'] } }) }); await b.ctl.load(); b.calls.length = 0; await b.ctl.publish(); expect(b.calls).toEqual([]);
  });
  it('a failed publish keeps the screen and shows the mapped message', async () => {
    const { ctl } = setup({ publish: async () => { throw new SiteApiError(422, 'PUBLISH_BLOCKED'); } }); await ctl.load(); await ctl.publish();
    expect(ctl.view).toMatchObject({ kind: 'site', busy: false, notice: { tone: 'warn', key: 'err.PUBLISH_BLOCKED' } });
  });
  it('a lost session during a write sends the person back to the host', async () => {
    const { ctl } = setup({ publish: async () => { throw new SiteApiError(401, 'NO_SESSION'); } }); await ctl.load(); await ctl.publish();
    expect(ctl.view.kind).toBe('needSession');
  });
  it('unpublish needs two steps and can be cancelled', async () => {
    const { ctl, calls } = setup(); await ctl.load(); calls.length = 0;
    await ctl.unpublish(); expect(calls).toEqual([]);
    ctl.askUnpublish(); ctl.cancelUnpublish(); await ctl.unpublish(); expect(calls).toEqual([]);
    ctl.askUnpublish(); await ctl.unpublish();
    expect(calls[0]).toBe('unpublish:s1'); expect(ctl.view).toMatchObject({ kind: 'site', confirmOff: false, notice: { key: 'unpublished' } });
  });
  it('unpublish is never offered to a role without the right', async () => {
    const { ctl, calls } = setup({ overview: async () => ov({ you: { roles: ['AUTHOR'] } }) }); await ctl.load(); calls.length = 0;
    ctl.askUnpublish(); await ctl.unpublish(); expect(calls).toEqual([]);
  });
  it('a double click while busy publishes once', async () => {
    let release: () => void = () => {}; let n = 0;
    const { ctl } = setup({ publish: () => new Promise((res) => { n++; release = () => res({ revision: { number: 3 }, registryApplied: true }); }) }); await ctl.load();
    const first = ctl.publish(); await ctl.publish(); release(); await first;
    expect(n).toBe(1);
  });
});
