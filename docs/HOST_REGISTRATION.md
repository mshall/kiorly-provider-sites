# Host registration and domain lifecycle (W276, D-AG P4)

Package `packages/host-registry` (`@kiorly/provider-sites-host-registry`). Labels: FIXTURE_TESTED with in-memory adapters; hosted DNS, certificates and edge are UNVERIFIED (nothing was run against a cloud).

## 1. Contract
`domain-lifecycle v1` (`contract.ts`): the V5-A binding states and the one transition table, same names as Provider Services' registry contract so both can run `contract.test.ts` vectors. Only DETACHED releases a name; only ACTIVE and DEGRADED serve; RESUME always restarts from fresh proof.

## 2. Kiorly-hosted subdomain
| Operation | Behaviour |
|---|---|
| availability | `AVAILABLE, INVALID, RESERVED_NAME, REVIEW_REQUIRED, TAKEN, TEMPORARILY_HELD, YOURS, HELD_BY_YOU`; a taken name never reveals the holder; suggestions are policy-clean and free |
| reservation | 24 h, extend twice, never beyond 72 h from creation; server clock; idempotent per key; choosing another name releases the previous hold |
| register | claim (atomic, unique across tenants) -> DNS CNAME in the included zone -> edge attach -> ACTIVE. A failure leaves the host held and NOT serving; the sweeper repairs it |
| rename | new host fully up first, then the primary switches, old host stays an alias for the redirect period (30 days), old name quarantined 90 days (the previous holder may take it back), then released |
| unpublish | tombstone host entries UNPUBLISHED and purge; name and binding kept |
| release | see 4 |
Redirect rendering for aliases (302) belongs to the snapshot server (REQUEST to the storage lane); until it exists the alias keeps serving the previous snapshot during the redirect period and is then removed.

## 3. Provider-owned custom domain
Entitlement and host-syntax checks (wildcards, schemes, ports, IPs, single labels, numeric and reserved TLDs, platform zones, public-suffix-only, mixed scripts) -> claim -> TXT `_kiorly-challenge.<host>` = `kiorly-verify=<HMAC-SHA256>` over operation, environment, site, exact host, host epoch, nonce and expiry (72 h). The proof is bound to one site and one claim, survives secret rotation (previous version accepted), and a secret read failure fails closed. Resolver failures are not evidence and never count against the provider; not-found backs off (1 min doubling to 1 h, 12 tries). Routing (CNAME to the regional target) is checked only after proof; then the certificate is requested (idempotent per binding and epoch); `activate` re-checks fresh proof (24 h), certificate issued and unexpired, entitlement and an edge TLS probe.
Drift: ACTIVE -> DEGRADED (still serves, flagged) -> RECOVERED; DEGRADED past 7 days -> SUSPENDED with the host entry tombstoned.

## 4. Takeover prevention
Release stops serving first (SUSPEND + tombstone + delete host entry), removes the edge mapping, purges, deletes every DNS record it created and the certificate, then VERIFIES nothing is left; only then the host is freed. If any step fails the host stays held and unserved and the sweeper retries (tests inject DNS failure and a lying `remove`). A new claim gets a higher epoch, so an earlier TXT value, snapshot or cached binding cannot be replayed onto the new holder. Included names are quarantined 90 days against everyone but the previous holder. The sweeper's dangling scan removes CNAMEs in OUR zone that point at the edge for a host nobody holds, detaches edge mappings nobody holds, and reports (event `host.dangling_external`) released custom hosts whose own zone still points at us (we cannot edit a provider's zone; the edge no longer serves them).

## 5. Certificates
Behind `CertificateAdapter`: request, status, renew, delete (idempotent). The sweeper renews inside 30 days, raises each expiry alarm once (30, 14, 7 days; event `certificate.expiring`), and suspends a host whose certificate expired rather than serve a broken one.

## 6. Region and residency
`RegionRegistry` maps a market to exactly one region; a registry instance serves one region and refuses a tenant of another (`REGION_MISMATCH`). Each region has its own zones, edge, secrets and adapters.

## 7. Limits
The default name policy is syntax plus injected lists; the shared reserved registry and confusable rules should come from one source in `kiorly-contracts` (REQUEST to Provider Services). The public-suffix list is a short built-in heuristic. Host entries cannot be listed through the writer port, so the dangling scan does not enumerate them (release deletes them explicitly).
