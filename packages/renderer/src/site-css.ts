import { createHash } from 'node:crypto';
import { SITE_TOKENS_CSS } from './site-tokens.generated.js';
import { THEME_CSS } from './theme-css.js';

/** Structural rules only. Every colour, size and font comes from a canonical token (see site-tokens.generated.ts). Logical properties, so RTL needs no second sheet. */
const STRUCTURE = `
*,*::before,*::after{box-sizing:border-box}
html{font-family:var(--kx-font);font-size:100%}
:lang(ar){font-family:var(--kx-font-ar)}
body{margin:0;background:var(--kx-bg);color:var(--kx-text);font-size:var(--kx-text-base);line-height:var(--kx-leading-base)}
.kx-skip{position:absolute;inset-block-start:0;inset-inline-start:0;transform:translateY(-120%);padding:var(--kx-space-3) var(--kx-space-4);background:var(--kx-primary);color:var(--kx-on-primary);border-radius:var(--kx-radius-sm);min-block-size:var(--kx-touch-min);z-index:1}
.kx-skip:focus{transform:none}
a{color:var(--kx-primary)}
a:hover{color:var(--kx-primary-hover)}
a:focus-visible,main:focus-visible{outline:var(--kx-focus-width) solid var(--kx-focus);outline-offset:var(--kx-focus-offset)}
@media (prefers-color-scheme: dark){a,a:hover{color:var(--kx-focus)}}
.kx-header,.kx-main,.kx-footer{max-inline-size:48rem;margin-inline:auto;padding:var(--kx-space-4)}
.kx-header{border-block-end:1px solid var(--kx-border)}
.kx-site-name{margin:0;font-size:var(--kx-text-2xl);line-height:var(--kx-leading-2xl);font-weight:600}
.kx-nav ul{display:flex;flex-wrap:wrap;gap:var(--kx-space-3) var(--kx-space-6);list-style:none;margin:var(--kx-space-3) 0 0;padding:0}
.kx-nav a{display:inline-block;min-block-size:var(--kx-touch-min);line-height:var(--kx-touch-min)}
.kx-main{padding-block:var(--kx-space-8)}
.kx-main img{max-inline-size:100%;block-size:auto;border-radius:var(--kx-radius-sm)}
.kx-footer{border-block-start:1px solid var(--kx-border);color:var(--kx-text)}
.kx-details{margin-block-start:var(--kx-space-4)}
.kx-details h2{font-size:var(--kx-text-2xl);line-height:var(--kx-leading-2xl);margin-block:0 var(--kx-space-3)}
.kx-details h3{margin-block:var(--kx-space-4) var(--kx-space-2)}
.kx-address{font-style:normal}
.kx-address span{display:block}
.kx-phone a{display:inline-block;min-block-size:var(--kx-touch-min);line-height:var(--kx-touch-min)}
.kx-hours{margin:0}
.kx-hours div{display:flex;flex-wrap:wrap;gap:var(--kx-space-2) var(--kx-space-4);padding-block:var(--kx-space-2)}
.kx-hours dt{font-weight:600}
.kx-hours dd{margin:0}
`.replace(/\n/g, '');

/** Structure rules alone (no literal colour, no font name): what the stylesheet tests hold to the token-only rule. */
export const SITE_STRUCTURE_CSS = STRUCTURE;
/** Tokens, then the approved-catalogue theme layer (the only literal colours), then structure. The same bytes for every site. */
export const SITE_CSS = `${SITE_TOKENS_CSS}${THEME_CSS}${STRUCTURE}\n`;
const HASH = createHash('sha256').update(SITE_CSS).digest('hex').slice(0, 12);
/** Content-hashed, so the `STATIC_ASSET` immutable cache policy is safe: a changed sheet is a new URL. The same for every site (no tenant data). */
export const SITE_CSS_PATH = `/_kx/site.${HASH}.css`;
