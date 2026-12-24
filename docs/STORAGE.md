# Snapshot storage engine

Signed, immutable, versioned site snapshots behind a replaceable object-store adapter. Code: `packages/snapshot-store` (adapters, engine, serving store), `packages/signing` (keys, signed envelopes, metrics). Evidence labels: FIXTURE_TESTED unless stated; nothing here is DEPLOYED by this document.

## Adapter contract (`ObjectStoreAdapter`)
`get(key)`, `put(key, bytes, {ifNoneMatch?, ifMatch?})`, `delete(key)`, `list(prefix, cursor)`, `health()`, and `capabilities {compareAndSwap, kind}`.
- `get` of an absent key returns `null`; any other failure (network, 5xx, permission, timeout) throws `StoreUnavailableError`. Absent and unavailable are never confused.
- `put` with `ifNoneMatch` is create-if-absent and throws `PreconditionFailedError` when the key exists. This is the ONLY conditional write the engine requires. `ifMatch` (compare-and-swap) is optional and used only when `capabilities.compareAndSwap` is true.
- A put is atomic to readers: a reader sees the old object or the new one, never a partial one.
- Keys are validated (`assertSafeKey`): no traversal, no empty segments, bounded length.
- Executable contract: `packages/snapshot-store/src/adapter.contract.ts`. Run it against any new adapter, including a real service, before trusting it.
Adapters: `MemoryAdapter` (tests, failure injection), `FilesystemAdapter` (temp file plus rename or link), `S3Adapter` (hand-written SigV4, no SDK, no cloud lock-in; endpoint, region, bucket, path-style, credentials provider, timeout, `redirect: error`). Huawei OBS: UNVERIFIED. It speaks the S3 API but conditional create (`If-None-Match: *`) support has not been proven here; the gate is the adapter contract suite against the real service in TEST.

## Layout
`hosts/<host>.json` signed activation pointer; `hosts-log/<host>/<generation>.json` create-only log (arbiter and audit trail); `sites/<ref>/v<N>/<locale>.json` immutable sealed snapshot; `.meta.json` signed manifest binding path, hash and binding epoch; `revocation/s<shard>/...` feed.

## Guarantees
- Immutable versions: re-publishing the same version with different bytes is refused (`ImmutableConflictError`).
- Activation order: objects, manifest, log entry at generation+1, pointer. The create-only log decides concurrent activations; `settle()` completes a pointer after a crash and rebuilds a missing, corrupt or foreign pointer from the signed log.
- Readers keep a per-host generation high-water mark and refuse a pointer rollback. Residual risk: a restarted node forgets the mark; the revocation feed's 8 s heartbeat validity bounds replay of old revocation state, and a regressed pointer is only a previously valid one.
- Everything is verified on read: signature and key window, path binding (a valid pointer or manifest copied to another host or ref is refused), content hash. Failures are uniform denials (the same empty 404 as an unknown host) and counted in `snapshot_store_integrity_failures_total{kind,reason}`. Outages and an absent object that a pointer references answer 503.
- Last-known-good: `createResilientStore` serves a verified in-memory copy only when the store is unavailable AND the revocation feed is provably fresh AND the copy is inside the window. A revocation evicts the copy. `engine.recoverLastKnownGood` re-activates an older version as a NEW generation, refuses when revocation state is unavailable or the site is revoked, and never steps over a tombstone, a binding-epoch change, withdrawn media or an inactive entitlement.
- Keys: Ed25519, keyring with purpose, status (`active`, `retiring`, `revoked`) and a validity window. Rotation overlaps two keys; revoking a key invalidates everything it signed.
- Purge hook: `CdnPurgeHook.purge(request)` is called after a revocation is enforced (never for state already in force at start). Correctness never depends on it: HTML is revalidate-always with a strong ETag and a 304 is decided only after the serve checks. The CDN adapter is another lane.

## Moving to another provider
Implement the adapter (run the contract suite), point the config at it, keep the keyring. Objects are plain files; `hosts-log` and manifests are portable as they are.
