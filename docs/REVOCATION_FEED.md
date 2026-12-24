# Signed revocation feed

Code: `packages/revocation-feed`. Design: Clinic `PROVIDER_SITES_REVOCATION_DESIGN_2026-12-24.md`. The feed turns "no news" into "unknown": a node serves only while a verified heartbeat is fresh.

## Wire
Per shard `revocation/s<N>/doc.json`: a signed heartbeat `{v, seq, prevHash, issuedAt, validUntil, stateRoot, shard, keyId}` (Ed25519, domain prefix `kiorly.revocation-doc.v1`) and `state-<root>.json` holding the full revocation state it commits to. The signer writes the state create-only first, then the heartbeat (every 2 s, valid 8 s).

## Client rules (`RevocationFeedClient`)
- Verifies signature, key window and purpose; rejects seq regression, replay, a broken prevHash chain, a state that does not match `stateRoot`, a slow clock (500 ms alarm) and a heartbeat already expired on arrival.
- Authoritative only while the newest verified heartbeat is within `min(validUntil - 1 s reserve, REVOCATION_MAX_STALENESS_MS from first arrival)`. An idempotent re-read does not renew freshness.
- Missing, invalid or stale state: `activeFor` answers `UNAVAILABLE`, the node answers 503 (never content), `/readyz` is 503.
- The 24 h stale window never overrides a revocation; it applies only under a fresh heartbeat.

## Propagation SLA (measured)
Per applied event the node records commit-to-enforce time in `revocation_propagation_<class>_ms` (histogram plus max); events already in force at start are not counted. Targets: security class at most 10 s, normal at most 60 s. A breach increments `revocation_sla_violations_total{class}`. Also exposed: `revocation_feed_authoritative`, `revocation_feed_age_ms`, `revocation_feed_max_staleness_ms`, `revocation_feed_rejected_total{reason}`. Local MEASURED (e2e, 500 ms poll, one container): about 0.45 to 0.55 s propagation; a stalled feed fails closed after about 5.8 s. Production polling is 2 s, so expect up to about 2.5 s plus store latency.

## Rotation and operations
Put both revocation keys in the keyring (new one `retiring` or `active`), switch the signer (`FeedSigner.resume` continues the chain under the new key), later drop the old key. Metrics carry no tenant labels. Shard count is fixed per deployment; changing it is a migration.
