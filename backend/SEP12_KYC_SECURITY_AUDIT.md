# SEP-12 KYC Integration — Security Audit

Scope: `src/lib/sep12-kyc.js`, `src/routes/sep12.js`, and the
`sep12_kyc_customers` table (migration `20260527000000`).

## Threat model & controls

| Threat | Control | Where |
| --- | --- | --- |
| **Unauthorized writes** (anyone updating another account's KYC) | Every `PUT` must carry a signature from the account's own Stellar key, verified with `Keypair.verify` | `verifyCustomerSignature` (#590) |
| **Replay** of a captured request | Signature binds a unix `timestamp`; requests older than `SIGNATURE_MAX_AGE_SECONDS` (300s) are rejected | `verifyCustomerSignature` |
| **Signature reuse against different data** | The signed payload includes a SHA-256 of the canonical (sorted-key) field set, so a signature is valid only for the exact fields submitted | `buildSignaturePayload` |
| **SQL injection** | All queries are parameterised (`$1..$n`); no string interpolation of user input | `putCustomer` / `getCustomer` / `deleteCustomer` |
| **Mass-assignment / junk data** | `zod` schema with `.strict()` rejects unknown keys and validates types/lengths/email/date | `fieldsSchema` |
| **Invalid account identifiers** | `Keypair.fromPublicKey` validates the account before any DB access | `assertValidAccount` |
| **PII leakage via logs** | Field values are never logged; only operation labels and error codes are recorded | `withRecovery`, route `handleError` |
| **Information leakage on errors** | Internal errors are surfaced as a generic 500/`INTERNAL_ERROR`; structured `KycError` codes are deliberate and non-sensitive | `handleError` |
| **Race / stale overwrite** (concurrent or replayed older PUTs clobbering newer data) | Upsert only updates when the request's signed timestamp is strictly newer than the stored `signed_at`; otherwise `409 STALE_REQUEST` | `putCustomer` |
| **Memory growth / bad input** (huge account keys in the limiter, non-string memos) | Rate-limit account key truncated to 56 chars; memo must be a string of at most 64 chars | `buildSep12RateLimitKey`, `normalizeMemo` |
| **Availability under DB stress** | Transient pool failures are retried with bounded full-jitter backoff, then surfaced as a retryable `503`; failed writes are queued for automated recovery | `withRecovery` (#592), `retryWithBackoff`, `sep12KycDlq` (#1696) |
| **PII in recovery queue / logs** | DLQ payloads are AES-256-GCM encrypted in memory; queue keys are SHA-256 digests; `list()` omits payloads; logs never include fields or memos | `encryptDlqPayload`, `sep12DlqKey`, `RecoveryQueue` (#1696) |
| **Stale delete recovery** | DLQ delete replay only removes a row whose `signed_at` is not newer than the signed delete request | `recoverSep12KycDlq` (#1696) |
| **Poison-pill / queue flooding** | Queue is bounded, coalesces duplicate account+memo operations, backs off, and isolates non-retryable or repeatedly failing entries | `RecoveryQueue` (#1696) |

## Residual risks / recommendations

- **Rate limiting:** route-level throttling is enabled for all SEP-12 endpoints
  at `50 requests / 15 minutes` per `account + IP` key to blunt brute-force and
  enumeration attacks. Redis-backed enforcement can still be layered in front
  of the route if stronger distributed limits are required.
- **PII at rest:** `fields` is stored as `jsonb` in plaintext. For regulated
  deployments, consider column-level encryption or a dedicated KYC vault.
- **Right to erasure:** `DELETE /sep12/customer/:account` supports hard
  deletion; retention policy should be defined by compliance.
- **Signature algorithm:** verification is Ed25519 over a SHA-256 digest of the
  canonical payload, matching Stellar account keys.

## Dead-letter queue recovery (#1696)

- `putCustomer` and `deleteCustomer` retry transient store failures with
  full-jitter backoff (`SEP12_KYC_RETRY_*`, bounded to 5 attempts / 5s).
- If retries are exhausted, the write is encrypted and enqueued in the bounded
  `sep12KycDlq` queue; the client still receives the retryable `503` so it can
  back off. Reads are never dead-lettered because there is no response to
  replay.
- `scheduleSep12KycRecovery` runs throttled background recovery after a
  failure; `recoverSep12KycDlq` is exported for scheduled jobs and tests.
- Recovery replays puts with the same `signed_at` guard (stale puts are
  successful no-ops) and deletes only rows with `signed_at <=` the signed
  delete timestamp. Non-retryable failures and repeated failures are isolated
  as poison pills.
- Metrics: `sep12_kyc_retries_total`, `sep12_kyc_operations_total`,
  `sep12_kyc_dlq_depth`, `sep12_kyc_dlq_operations_total` (isolated registry
  merged into `/metrics`).
- Optional `SEP12_KYC_DLQ_KEY` (64 hex chars or base64-encoded 32 bytes)
  supplies a stable encryption key across restarts; otherwise an ephemeral
  per-process key is used. Queue entries are in-memory only and are lost on
  restart; this absorbs transient outages, not durable storage.

## Test coverage

`src/lib/sep12-kyc.test.js` covers: valid/forged/stale/wrong-key/missing
signatures, parameterised upsert shape, field validation, invalid account,
status derivation, get/delete hit & miss, both error-recovery branches
(retryable 503 vs non-leaky 500), retry-then-success, DLQ enqueue/recovery,
poison-pill isolation, encrypted payloads, and background recovery throttling.
