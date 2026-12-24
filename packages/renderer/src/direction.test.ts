import { describe, expect, it } from 'vitest';
import { directionOf } from './direction.js';

describe('directionOf', () => {
  it.each(['ar', 'ar-EG', 'AR', 'he', 'fa', 'ur', 'ps', 'ar-Arab'])('%s is rtl', (l) => expect(directionOf(l)).toBe('rtl'));
  it.each(['en', 'en-GB', 'fr', 'es', 'de', 'zh-Hans', 'ar-Latn'])('%s is ltr', (l) => expect(directionOf(l)).toBe('ltr'));
  it('unknown or malformed locales are ltr, never a throw', () => {
    for (const l of ['', 'xx', '???', 'not a tag', 'a'.repeat(200)]) expect(directionOf(l)).toBe('ltr');
  });
  it('extension point: overrides win over runtime data, ltr over rtl, and need no code change for a new language', () => {
    expect(directionOf('xx', { rtl: ['xx'] })).toBe('rtl');
    expect(directionOf('xx-YY', { rtl: ['xx'] })).toBe('rtl');
    expect(directionOf('ar', { ltr: ['ar'] })).toBe('ltr');
    expect(directionOf('xxx', { rtl: ['xx'] })).toBe('ltr');
  });
});
