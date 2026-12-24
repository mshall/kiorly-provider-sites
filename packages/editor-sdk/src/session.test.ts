import { describe, expect, it } from 'vitest';
import { createSessionStore } from './session.js';

const good = { type: 'kiorly.session', token: 't1', organizationId: 'o1', locale: 'ar', expiresInSeconds: 60 };
describe('session store', () => {
  it('accepts a handshake only from an allow-listed origin', () => {
    const s = createSessionStore(['https://app.example']);
    expect(s.accept('https://evil.example', good)).toBe(false);
    expect(s.token()).toBeNull();
    expect(s.accept('https://app.example', good)).toBe(true);
    expect(s.get()).toMatchObject({ token: 't1', organizationId: 'o1', locale: 'ar' });
  });
  it('an empty allow-list accepts nothing', () => { expect(createSessionStore([]).accept('https://app.example', good)).toBe(false); });
  it('rejects malformed messages and keeps the previous session', () => {
    const s = createSessionStore(['https://a.example']);
    s.accept('https://a.example', good);
    for (const bad of [null, 'x', {}, { ...good, type: 'other' }, { ...good, token: '' }, { ...good, token: 5 }, { ...good, organizationId: '' }]) expect(s.accept('https://a.example', bad)).toBe(false);
    expect(s.token()).toBe('t1');
  });
  it('expires, caps the lifetime at one hour, defaults the locale', () => {
    let t = 1_000;
    const s = createSessionStore(['https://a.example'], () => t);
    s.accept('https://a.example', { ...good, locale: 'xx', expiresInSeconds: 999_999 });
    expect(s.get()!.locale).toBe('en');
    t += 3_599_000; expect(s.token()).toBe('t1');
    t += 2_000; expect(s.token()).toBeNull();
    s.accept('https://a.example', { ...good, expiresInSeconds: undefined });
    s.clear(); expect(s.get()).toBeNull();
  });
});
