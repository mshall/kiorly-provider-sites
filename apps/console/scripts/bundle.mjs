// Bundles the console into one static script (browsers cannot resolve workspace package names) and copies the static shell. Output: dist/, plain static files.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { URL } from 'node:url';

const out = new URL('../dist/', import.meta.url);
mkdirSync(out, { recursive: true });
await build({ entryPoints: [new URL('../src/main.tsx', import.meta.url).pathname], bundle: true, format: 'esm', target: 'es2023', platform: 'browser', outfile: new URL('main.js', out).pathname, minify: true, sourcemap: false, legalComments: 'none', define: { 'process.env.NODE_ENV': '"production"' } });
// The stylesheet is bundled too (the shared design-system CSS is imported by it); the CSP allows only same-origin style files.
await build({ entryPoints: [new URL('../src/console.css', import.meta.url).pathname], bundle: true, outfile: new URL('console.css', out).pathname, minify: true, legalComments: 'none' });
for (const f of ['index.html', 'config.example.json']) copyFileSync(new URL(`../static/${f}`, import.meta.url), new URL(f, out));
