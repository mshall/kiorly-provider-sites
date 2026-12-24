# My website console (D15, V20.2 section 05, slice 1)

Evidence label: FIXTURE_TESTED (unit tests with fakes) and BUILT. Not deployed, not run against a live Provider Services, flags untouched.

## Decision

The provider "My website" console lives in this repository, as an independently built static app (`apps/console`) on top of a headless SDK (`packages/editor-sdk`). It calls Provider Services APIs only (`provider/my-website`, `provider/website`) and has no Marketplace origin, import or dependency. This follows the approved design (6.3 editor SDK and embed, P2 PR3, P5 PR2): one editor, mounted by a Business product in an iframe with a short-lived session handed over by `postMessage`. The Business UI was not chosen as the home because there is no single Business web app: five products would each carry a copy.

Slice 1 is reversible: the Marketplace routes stay untouched until the later "delete marketplace copies" step (design P5 PR5).

## What slice 1 does

| Area | Behaviour |
|---|---|
| Shell | one static page, one script, CSP without inline script; RTL for Arabic; words owned by the console (`src/i18n.ts`) |
| Publish and unpublish | publish the open draft (idempotent key per click), unpublish with a two-step confirm; the button state follows the SDK rule, the server decides again |
| Domain status | read-only list with one plain status per host; an active host with a failed certificate or probe is shown as a problem |
| Session | the host sends `{ type: "kiorly.session", token, organizationId, locale, expiresInSeconds }`; accepted only from exact allow-listed parent origins; kept in memory only, capped at one hour |
| Failure | service down or slow: "temporarily unavailable" with retry; the host app is unaffected |

Not in slice 1: draft editing, appearance, pages, access, history and rollback, connecting a domain (DNS proof, routing, activation), React views and design-system components (slice 2 moves the views onto `kiorly-ui-components`; slice 1 uses CSS variable fallbacks so it stays dependency-free).

## Deploy configuration (no secrets)

`config.json` next to `index.html`: `providerApiBase` (https, or http for localhost) and `allowedParents` (exact origins, no wildcard). The host serves `frame-ancestors` with the same origins as a response header. See `apps/console/static/config.example.json`.

## Business product wiring

Pharmacy, Lab, Radiology, Dental and Clinic already read `VITE_MY_WEBSITE_URL` (or `MY_WEBSITE_URL`) and hide the link when it is empty. Pointing them at this console is a configuration change only; no product code changes. Each product's embedding shell must send the session message above.

## Founder gates (prepared, not executed)

Hosting the static files, DNS and TLS for the console origin, the Provider Services CORS allow-list for that origin, and setting the product URL variables in any environment.
