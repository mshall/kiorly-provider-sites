# Public site renderer: language, direction, structure, stylesheet

Owner: `packages/renderer` (HTML emitter) and `apps/snapshot-server` (serves it). W207 finding F04 (25 Dec 2026).

## What a rendered page guarantees
- `<html lang="<snapshot.locale>" dir="rtl|ltr">`. The direction comes from the **snapshot locale**, never from the request. `directionOf(locale, overrides)` (`src/direction.ts`) asks the runtime's locale data first (`Intl.Locale#getTextInfo`), then the script subtag, then a small fallback set; unknown or malformed locales are `ltr`.
- Landmarks: skip link (first focusable element, targets `#main`), `header` (site name as a paragraph, so the page's own `h1` stays the only `h1`), `nav` (labelled, only when the site has more than one page, `aria-current="page"`), `main#main[tabindex=-1]`, `footer`.
- No script, no `<style>`, no `style=` attribute, no event handler. One external stylesheet link.

## Extension points (no fork needed)
- New RTL language the runtime does not know: pass `RenderOptions.direction = { rtl: ['xx'] }` (or `ltr` to force). No code change otherwise.
- New shell wording (skip link, nav label): add a table in `src/strings.ts` or pass `RenderOptions.strings`. Built in: `en`, `ar`. fr and es fall back to English until reviewed wording exists.

## Stylesheet
- `SITE_CSS_PATH` is `/_kx/site.<12 hex>.css`, content-hashed, same for every site, no tenant data. `snapshot-server` answers it to a trusted edge only (untrusted ingress is still an empty 421), with the `STATIC_ASSET` cache policy (immutable) and an ETag. It never reads the snapshot, host entry or revocation source.
- The page CSP gained exactly one directive: `style-src 'self'`. `default-src 'none'`, no `unsafe-inline`, no script source.
- Colours, sizes, fonts and focus come only from canonical `@kiorly/ui-components` tokens. The renderer must not import that package (it ships React). Instead `scripts/gen-site-tokens.mjs` copies a named subset of `tokens.css` from the vendored release (`vendor/kiorly-ui-components-0.5.1.tgz`, same pin as the console) into `src/site-tokens.generated.ts`. To add or bump: edit the token lists in the script (or the tarball pin), run `node packages/renderer/scripts/gen-site-tokens.mjs`, commit. `src/site-css.test.ts` fails when the committed file drifts from the vendored canonical values.
- Structure rules use logical properties only (RTL needs no second sheet); a test forbids physical left/right.

## Not done (follow-ups)
- axe: the repo has no axe or DOM dependency; `src/a11y.test.ts` proves the structural subset (landmarks, skip link order, alt, names, unique ids, CSP-safe markup). Add `axe-core` plus a DOM in a dependency PR, then run it on these fixtures.
- Visual baselines (RTL and LTR, light and dark) and a measured contrast check on the rendered page.
- fr and es shell wording (needs qualified review); the fixtures use synthetic data only.
