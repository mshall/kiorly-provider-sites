import type { PublishedSnapshot, SnapshotBlock } from '@kiorly/provider-sites-site-model';
import { templateById } from '@kiorly/provider-sites-site-model';
import { renderDetails, safeJson, structuredData } from './details.js';
import { directionOf, type DirectionOverrides } from './direction.js';
import { escapeHtml } from './escape.js';
import { SITE_CSS_PATH } from './site-css.js';
import { shellStrings, type ShellStrings } from './strings.js';

export interface RenderOptions {
  /** Media handles that must not appear (consent withdrawn or unknown). The image is dropped, the rest of the page is served. */
  deniedMedia?: readonly string[];
  /** Extension point for text direction: languages the runtime does not know (see `directionOf`). */
  direction?: DirectionOverrides;
  /** Extension point for shell wording (skip link, nav label) in a language that has no built-in table. */
  strings?: Partial<ShellStrings>;
}

/** Only https URLs and site paths reach an attribute; anything else renders as nothing. Snapshot validation already enforces this; this is the second line. */
function safeUrl(u: string): string | null {
  return /^https:\/\/[^\s"'<>]+$/.test(u) || /^\/[A-Za-z0-9\-._~/?=&#]*$/.test(u) ? u : null;
}

function block(b: SnapshotBlock, denied: ReadonlySet<string>): string {
  switch (b.type) {
    case 'heading': return `<h${b.level}>${escapeHtml(b.text)}</h${b.level}>`;
    case 'text': return `<p>${escapeHtml(b.text)}</p>`;
    case 'hours': return `<ul>${b.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`;
    case 'cta': {
      const href = safeUrl(b.href);
      return href ? `<p><a href="${escapeHtml(href)}">${escapeHtml(b.label)}</a></p>` : '';
    }
    case 'image': {
      const src = safeUrl(b.src);
      if (!src || denied.has(b.mediaHandle) || b.consent !== 'GRANTED') return '';
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(b.alt)}">`;
    }
    default: return '';
  }
}

/** `data-kx-*` attributes of the provider's theme. Values come from the approved catalogue (the snapshot validator enforces it) and are escaped anyway; an id the catalogue does not know paints nothing. */
function themeAttributes(snapshot: PublishedSnapshot): string {
  const t = snapshot.theme;
  if (!t) return '';
  const layout = templateById(t.template)?.layout;
  return [
    layout ? ` data-kx-template="${layout}"` : '',
    ` data-kx-palette="${escapeHtml(t.palette)}"`,
    ` data-kx-font="${escapeHtml(t.fontPair)}"`,
    ` data-kx-radius="${escapeHtml(t.radius)}"`,
  ].join('');
}

/** Server-rendered HTML for one page of a snapshot. Returns null when the page does not exist. No script, no inline style, every text escaped. */
export function renderPage(snapshot: PublishedSnapshot, path: string, opts: RenderOptions = {}): string | null {
  const page = snapshot.pages.find((p) => p.path === path);
  if (!page) return null;
  const denied = new Set(opts.deniedMedia ?? []);
  const desc = page.description ?? snapshot.description;
  const dir = directionOf(snapshot.locale, opts.direction);
  const words = { ...shellStrings(snapshot.locale), ...opts.strings };
  const links = snapshot.pages.flatMap((p) => {
    const href = safeUrl(p.path);
    return href ? [`<li><a href="${escapeHtml(href)}"${p.path === path ? ' aria-current="page"' : ''}>${escapeHtml(p.title)}</a></li>`] : [];
  });
  const canonical = `https://${snapshot.canonicalHost}${page.path}`;
  const pageTitle = `${page.title} | ${snapshot.title}`;
  const details = renderDetails(snapshot, words);
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(snapshot.locale)}" dir="${dir}"${themeAttributes(snapshot)}><head><meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(pageTitle)}</title>`,
    desc ? `<meta name="description" content="${escapeHtml(desc)}">` : '',
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    `<meta property="og:type" content="website"><meta property="og:url" content="${escapeHtml(canonical)}"><meta property="og:title" content="${escapeHtml(pageTitle)}"><meta property="og:site_name" content="${escapeHtml(snapshot.title)}">`,
    desc ? `<meta property="og:description" content="${escapeHtml(desc)}">` : '',
    `<script type="application/ld+json">${safeJson(structuredData(snapshot))}</script>`,
    `<link rel="stylesheet" href="${SITE_CSS_PATH}">`,
    '</head><body>',
    `<a class="kx-skip" href="#main">${escapeHtml(words.skipToContent)}</a>`,
    `<header class="kx-header"><p class="kx-site-name">${escapeHtml(snapshot.title)}</p>`,
    links.length > 1 ? `<nav class="kx-nav" aria-label="${escapeHtml(words.siteNavigation)}"><ul>${links.join('')}</ul></nav>` : '',
    '</header>',
    '<main class="kx-main" id="main" tabindex="-1">',
    page.blocks.map((b) => block(b, denied)).join(''),
    `</main><footer class="kx-footer"><p>${escapeHtml(snapshot.title)}</p>${details ?? ''}</footer></body></html>`,
  ].join('');
}
