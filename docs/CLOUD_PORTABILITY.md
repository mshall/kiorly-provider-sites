# Cloud portability: adapters (W276, D-AG)

Infrastructure-level AWS (TEST) to Huawei Cloud Cairo equivalence, modules, gaps and migration path: workspace `infra/tofu/docs/PROVIDER_SITES_CLOUD_PORTABILITY.md` (W277). Not repeated here. This page is the CODE seam.

`packages/cloud-adapters` holds one port per cloud concern, an in-memory double with failure injection for each, and `RegionRegistry`. Nothing in `publisher` or `host-registry` imports a cloud SDK.

| Port | AWS (TEST) | Huawei Cloud Cairo | Notes |
|---|---|---|---|
| `ManagedDnsAdapter` (write our zones) | Route 53 `ChangeResourceRecordSets` UPSERT/DELETE | DNS record set API | idempotent; never writes a provider's zone |
| `DnsResolverPort` (read public DNS) | any recursive resolver | any recursive resolver | read only; failure is TRANSIENT, never "absent" |
| `CdnAdapter` (attach host, purge by tag, probe) | CloudFront | CDN (domain management, cache refresh by directory) | tags expanded to directories where the vendor lacks tag purge; ordering is `purge-order` |
| `CertificateAdapter` | ACM | SCM, or an ACME client behind the same port | idempotency key per request; no key material crosses the port |
| `SecretsAdapter` (read only) | Secrets Manager (current + previous stage) | DEW CSMS | rotation window = several versions, newest first |
| storage (`SnapshotWriter`, W275) | S3 | OBS (S3 API) | OBS lacks guaranteed conditional writes: the activation pointer needs an explicit compare-and-swap (see W277 doc) |

`RegionConfig` carries market list, zones, DNS target and origin handle; regions deploy independently, and a market belongs to exactly one region (data residency). A new cloud is a new set of adapters plus a conformance run: the doubles define the semantics each real adapter must satisfy (create-if-absent, CAS, idempotent delete, transient vs permanent errors via `AdapterError`).
