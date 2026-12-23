import type { PublishedSnapshot, SnapshotBlock } from '@kiorly/provider-sites-site-model';
import { escapeHtml } from './escape.js';

export interface RenderOptions {
  /** Media handles that must not appear (consent withdrawn or unknown). The image is dropped, the rest of the page is served. */
  deniedMedia?: readonly string[];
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

/** Server-rendered HTML for one page of a snapshot. Returns null when the page does not exist. No script, no inline style, every text escaped. */
export function renderPage(snapshot: PublishedSnapshot, path: string, opts: RenderOptions = {}): string | null {
  const page = snapshot.pages.find((p) => p.path === path);
  if (!page) return null;
  const denied = new Set(opts.deniedMedia ?? []);
  const desc = page.description ?? snapshot.description;
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(snapshot.locale)}"><head><meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(page.title)} | ${escapeHtml(snapshot.title)}</title>`,
    desc ? `<meta name="description" content="${escapeHtml(desc)}">` : '',
    '</head><body><main>',
    page.blocks.map((b) => block(b, denied)).join(''),
    '</main></body></html>',
  ].join('');
}
