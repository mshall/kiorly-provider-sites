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

## Accessibility checks (W215, 25 Dec 2026)
- `src/axe.test.ts`: axe-core 4.14.1 on rendered synthetic pages in jsdom 31.3.0 (devDependencies of `packages/renderer` only, pinned, no runtime dependency). Fixtures: ar (rtl), en, fr, es (ltr), each as home, second page (`aria-current`) and single page (no nav). Tags: wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa, best-practice. Zero violations required.
- Cannot run without real layout and a loaded stylesheet, so NOT claimed by axe: `color-contrast`, `color-contrast-enhanced`, `target-size`. jsdom also leaves `skip-link` inapplicable and `landmark-one-main` / `page-has-heading-one` incomplete; the test allows exactly those two incompletes and asserts the same facts on the parsed DOM (one `main`, one `h1`, first focusable is `#main`).
- `src/contrast.test.ts`: deterministic WCAG 2.2 maths over the generated tokens, light and dark. Every colour pair the sheet uses is in a table tied to the CSS declaration that creates it; a guard fails when the sheet starts using a colour token the table does not cover. Text 4.5:1 (SC 1.4.3), focus indicator 3:1 (SC 1.4.11). Border and surface tokens are declared decorative. Target size (`--kx-touch-min` 44px) is UNMEASURED on a rendered page.
- Found and fixed by this check: the dark-scheme link hover used `--kx-primary-hover` (3.98:1 on the dark background); dark links now keep `--kx-focus` on hover (9.25:1).

## Visual baselines: not added, plan
Not done because the repo has no Playwright (or equivalent) and its CI has no browser step, so adding one is a new dependency plus a new job, not zero-cost reuse. The ubuntu runner is free, but a deterministic baseline also needs fixed fonts: the tokens name Jost and Tajawal, which the sheet never loads (no `@font-face`), so glyphs fall back to whatever the runner image has and the pixels would drift with the image.
Plan (follow `kiorly-ui-components` PR 9, `visual-update-baselines` workflow on the CI image):
1. Decide fonts first: ship the two fonts as hashed same-origin assets (adds `font-src 'self'`), or pin a container image that carries them. Otherwise baselines are not reproducible.
2. Add `@playwright/test` (exact pin) as a root devDependency; a `visual` job (cached browser, not in `ci-required` until two stable weeks) that writes `renderPage` output for 4 synthetic fixtures (ar rtl, en, fr, es ltr) plus `SITE_CSS` to a temp dir and screenshots each with `colorScheme` light and dark: 8 images (direction follows the locale, so LTR/RTL are not separate switches).
3. A `workflow_dispatch` `visual-update-baselines` job generates PNGs on the same runner image and opens a PR with only `visual/baselines/*.png`; comparisons fail on a missing or changed image (`maxDiffPixels: 0` after fonts are fixed).
4. Review the images in the PR, then merge; touching `.github/workflows/*` needs the workflow-scope push noted in the common rules.

## Not done (follow-ups)
- Visual baselines (plan above); fr and es shell wording (needs qualified review; fixtures use the English fallback shell strings and pass axe); the console (F05) a11y; rendered target-size measurement.
