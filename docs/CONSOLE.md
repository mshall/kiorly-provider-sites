# My website console (D15, V20.2 section 05, slices 1 and 2)

Evidence label: FIXTURE_TESTED (unit tests with fakes, plus one manual run of the built bundle against a local stub API in a browser, Arabic and English) and BUILT. Not deployed, not run against a live Provider Services, flags untouched.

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

Not in slice 1: draft editing, appearance, pages, access, history and rollback, connecting a domain (DNS proof, routing, activation), and the shared design-system components (done in slice 2).

## Deploy configuration (no secrets)

`config.json` next to `index.html`: `providerApiBase` (https, or http for localhost) and `allowedParents` (exact origins, no wildcard). The host serves `frame-ancestors` with the same origins as a response header. See `apps/console/static/config.example.json`.

## Business product wiring

Pharmacy, Lab, Radiology, Dental and Clinic already read `VITE_MY_WEBSITE_URL` (or `MY_WEBSITE_URL`) and hide the link when it is empty. Pointing them at this console is a configuration change only; no product code changes. Each product's embedding shell must send the session message above.

## Founder gates (prepared, not executed)

Hosting the static files, DNS and TLS for the console origin, the Provider Services CORS allow-list for that origin, and setting the product URL variables in any environment.

## Slice 2 (W175): shared components, history and restore, access (read only)

### Shared components (shared-components rule)
The views are React and use `@kiorly/ui-components` 0.5.1 (`Button`, `StatusPill`, `EmptyState`, `ErrorState`, `LoadingState` from `/react`; `Card`, `CardLabel`, `CardList`, `ListRow` from `/cards`) with its tokens and styles. The library was searched first: nothing was missing, so nothing was added upstream. Pin: the release tarball `vendor/kiorly-ui-components-0.5.1.tgz` (SHA-256 `108e63d7...57c1d`, equal to the release's `SHA256SUMS.txt`), recorded in `apps/console/package.json` and the lockfile; CI runs the library's `consumer-check` (no copied file). The controller stays free of any DOM and framework; only `views.tsx` and `main.tsx` know React. The page keeps its strict CSP (no inline script, same-origin script and style files): the bundler emits one script and one stylesheet. Words stay owned by the console (`src/i18n.ts`); the library's built-in wording is not used for visible text because every string is passed in.

### What the screen does now
| Tab | Behaviour | Provider Services API used |
|---|---|---|
| Publish | unchanged from slice 1 (publish, take offline with two-step confirm, domain status) | `GET sites`, `GET sites/:id`, `GET provider/website/sites`, `POST publish`, `POST unpublish` |
| History | release list (newest first), the live version marked, recent activity; owners and publishers can restore an earlier published version (two-step confirm, one call per confirmation, idempotency key, the open panel is read again afterwards) | `GET sites/:id/history`, `POST sites/:id/rollback` |
| Access | the review policy for everyone; the list of members with their roles for owners; no write controls | `GET sites/:id/access` |

Rules kept: the screen only decides what is shown (SDK `rollbackAction`: owner or publisher, not suspended, only published/superseded/withdrawn versions other than the live one); the server is the authority and re-checks the role, refuses a restore while a draft is open (shown as a plain message), and re-checks entitlements and consents before anything goes live. The SDK reduces the history and access responses to the fields shown (no author, publisher, reviewer, note or content model reaches the console); activity and status words come from the console's own table and an unknown code shows a generic word, never the raw value. No Marketplace import or origin; the session handover and the exact-origin allow-list are unchanged.

### Contract requests to Provider Services (not built; no endpoint was invented)
1. A published `providerSitesAdmin` OpenAPI contract in `kiorly-contracts`. Today every `provider/my-website` response is declared as a free object, so the SDK shapes are hand-written subsets guarded by tests, not generated.
2. Display names for members in `GET .../access` (it returns opaque ids only; the console shows the last six characters until names are available).
3. Draft editing needs a stable, documented schema of the typed edit operations of `POST .../draft/edit` (the `ops` body is validated server side but not described in OpenAPI), then a form per operation. Not started.
4. Appearance (`GET .../appearance` exists and returns templates, palettes, fonts, theme, issues) has no write route of its own: changing the theme goes through `draft/edit`, so it follows item 3.
5. Access changes (`POST access/grant`, `access/revoke`, `policy`) exist and are owner-only; the console keeps them read only until a Business-side decision on where members are chosen (the grant needs a member's `sub`, which the console cannot look up). Candidate: a members lookup that returns display names.
6. Connecting a domain (DNS proof, routing, activation) is under `provider/website`; the status read is used, the write flow is the next slice.

### Founder gates (unchanged, prepared not executed)
Hosting the static files, DNS and TLS for the console origin, the Provider Services CORS allow-list for that origin, and the product URL variables in any environment.
