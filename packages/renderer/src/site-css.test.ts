import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SITE_CSS, SITE_CSS_PATH } from './site-css.js';
import { SITE_TOKENS_CSS, SITE_TOKENS_SOURCE } from './site-tokens.generated.js';

const pkg = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const repo = resolve(pkg, '../..');
const canonical = execFileSync('tar', ['-xzOf', resolve(repo, 'vendor/kiorly-ui-components-0.5.1.tgz'), 'package/dist/tokens.css'], { encoding: 'utf8' });

/** name -> value for every declaration of a CSS fragment (last one wins within a fragment). */
const decls = (css: string): Map<string, string> => new Map([...css.matchAll(/(--kx-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
const section = (css: string, header: string): string => { const s = css.indexOf(`\n${header} {`); return css.slice(s, css.indexOf('\n}', s + 1)); };

describe('site tokens: drift against canonical @kiorly/ui-components', () => {
  it('the committed generated file equals what the generator produces from the vendored release', () => {
    const r = spawnSync('node', [resolve(pkg, 'scripts/gen-site-tokens.mjs'), '--check'], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
  it('every light token value is identical to the canonical :root value', () => {
    const canon = decls(section(canonical, ':root'));
    const mine = decls(SITE_TOKENS_CSS.slice(0, SITE_TOKENS_CSS.indexOf('@media')));
    expect(mine.size).toBeGreaterThan(20);
    for (const [k, v] of mine) { if (k === '--kx-color-scheme') continue; expect(canon.get(k), k).toBe(v); }
  });
  it('every dark token value is identical to the canonical dark theme value', () => {
    const canon = decls(section(canonical, ':root[data-theme="dark"], .dark'));
    const mine = decls(SITE_TOKENS_CSS.slice(SITE_TOKENS_CSS.indexOf('@media')));
    expect(mine.size).toBeGreaterThanOrEqual(8);
    for (const [k, v] of mine) expect(canon.get(k), k).toBe(v);
  });
  it('records the pinned source release and its hash', () => {
    expect(SITE_TOKENS_SOURCE.version).toBe('0.5.1');
    expect(SITE_TOKENS_SOURCE.tarballSha256).toMatch(/^108e63d75c14a4bb/);
  });
});

describe('site stylesheet', () => {
  const structure = SITE_CSS.slice(SITE_TOKENS_CSS.length);
  it('uses only tokens it defines and no literal colours, imports, urls or scripts', () => {
    const defined = decls(SITE_TOKENS_CSS);
    for (const m of structure.matchAll(/var\((--kx-[a-z0-9-]+)\)/g)) expect(defined.has(m[1]!), m[1]).toBe(true);
    expect(structure).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(|@import|url\(|expression\(|javascript:/i);
  });
  it('is RTL-safe: no physical left/right properties', () => {
    expect(structure).not.toMatch(/(margin|padding|border)-(left|right)|\b(left|right):|text-align:\s*(left|right)/);
  });
  it('has a visible focus style and a skip link that appears on focus', () => {
    expect(structure).toMatch(/:focus-visible\{outline:/);
    expect(structure).toMatch(/\.kx-skip:focus\{transform:none\}/);
  });
  it('the URL is content-hashed: it names the content', () => {
    expect(SITE_CSS_PATH).toContain('.css');
    expect(SITE_CSS_PATH).not.toBe('/_kx/site.css');
  });
});
