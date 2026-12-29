# kiorly-provider-sites

Independent, multi-tenant, multi-region website platform for all Kiorly Business verticals
(Clinic, Nursing, Pharmacy, Lab, Dental, Radiology, Physiotherapy and future ones).

Status: bootstrap (founder approval 24 Dec 2026). **On AWS TEST the snapshot-server image is released with the route off** (`PLATFORM_SITES_TAG=3cb372dc-sites`; origin `sites-origin.test.kiorly.com` and its API edge applied as S10); nothing is served — `KX_SITES_ROUTE` is unset, the `/kx/test/sites` ingress secret does not exist and the tenant edge/wildcard DNS are not applied. `PROVIDER_SITES_ENABLED` is off. See `docs/DEPLOY.md` for the image/workflow/rollback and the Q-448 validation note in `kiorly-clinic` `_docs/provider-domains/` for MEASURED evidence.

## Scope
- Published-snapshot site renderer, site model, domains, entitlements gate, revocation and invalidation.
- Runs with Kiorly Marketplace unavailable; Kiorly for Business runs with this platform unavailable.
- Private data (patients, bookings, clinical records, credentials, internal ids) never enters a public snapshot.

## Design and decisions
- Design: `_docs/architecture-hardening/PROVIDER_SITES_PLATFORM_DESIGN_2026-12-24.md` in `mshall/kiorly-clinic`.
- ADR-213 (same repo). Phases P0 to P7; P7 destructive steps need separate explicit founder approval.

## Rules
Public repo: no secrets, no real data, no licensed third-party assets. Kiorly names only.
See `AGENTS.md`.
