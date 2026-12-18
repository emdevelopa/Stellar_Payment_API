/**
 * SEP-12 KYC integration.
 *
 * Stores and retrieves customer KYC records keyed by Stellar account (+ memo),
 * gated by a cryptographic signature from the account holder (issue #590).
 * Queries are single-round-trip, parameterised, and index-aligned (#591) and
 * every database interaction goes through a structured error-recovery wrapper
 * (#592). See SEP12_KYC_SECURITY_AUDIT.md for the threat model (#593).
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import client from "prom-client";
import * as StellarSdk from "stellar-sdk";
import { z } from "zod";
import { queryWithRetry, isRetryablePoolError } from "./db.js";
import { retryWithBackoff, resolveBackoffOptions } from "./backoff-retry.js";
import { RecoveryQueue } from "./recovery-queue.js";
import { logger } from "./logger.js";

/** Max age (seconds) accepted for a request signature — replay protection. */
export const SIGNATURE_MAX_AGE_SECONDS = 300;

/** Max accepted memo length; bounds stored key size. */
const MAX_MEMO_LENGTH = 64;

/** KYC lifecycle statuses (SEP-12 §Status). */
export const KYC_STATUSES = ["ACCEPTED", "PROCESSING", "NEEDS_INFO", "REJECTED"];

/**
 * Accepted KYC fields. `.strict()` rejects unknown keys so callers cannot
 * smuggle arbitrary JSON into the store (security hardening, #593).
 */
const fieldsSchema = z
  .object({
    first_name: z.string().min(1).max(100).optional(),
    last_name: z.string().min(1).max(100).optional(),
    email_address: z.string().email().max(254).optional(),
    birth_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "birth_date must be YYYY-MM-DD")
      .optional(),
    address: z.string().max(500).optional(),
    id_number: z.string().min(1).max(100).optional(),
  })
  .strict();

/**
 * Structured error type so the route layer can map failures to the right HTTP
 * status and signal retryability to clients (#592).
 */
export class KycError extends Error {
  constructor(code, message, httpStatus = 400, { retryable = false, cause } = {}) {
    super(message);
    this.name = "KycError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// Signature verification (#590)
// ---------------------------------------------------------------------------

/** Deterministic JSON with sorted keys so client and server hash identically. */
function canonicalJson(obj) {
  const sorted = {};
  for (const key of Object.keys(obj || {}).sort()) {
    sorted[key] = obj[key];
  }
  return JSON.stringify(sorted);
}

/**
 * The canonical message a client signs to authorise a KYC write. Binds the
 * account, memo, a unix `timestamp` (replay window), and a hash of the field
 * payload so a captured signature cannot be replayed against different data.
 * An optional `operation` (e.g. "get", "delete") is appended so a signature
 * issued for one operation cannot be replayed for another.
 */
export function buildSignaturePayload({ account, memo = "", timestamp, fields, operation }) {
  const fieldsHash = createHash("sha256").update(canonicalJson(fields)).digest("hex");
  const base = `${account}:${memo}:${timestamp}:${fieldsHash}`;
  return operation ? `${base}:${operation}` : base;
}

/**
 * Verify a customer's signature over {@link buildSignaturePayload}.
 * Returns `{ valid: true }` or `{ valid: false, reason }` — never throws.
 */
export function verifyCustomerSignature(
  { account, memo = "", timestamp, fields, signature, operation },
  { maxAgeSeconds = SIGNATURE_MAX_AGE_SECONDS, now = Date.now() } = {},
) {
  if (!account || typeof signature !== "string" || signature.length === 0 || !timestamp) {
    return { valid: false, reason: "missing_signature_fields" };
  }

  const ts = Number(timestamp);
  const ageSeconds = Math.abs(Math.floor(now / 1000) - ts);
  if (!Number.isFinite(ts) || ageSeconds > maxAgeSeconds) {
    return { valid: false, reason: "stale_or_invalid_timestamp" };
  }

  let keypair;
  try {
    keypair = StellarSdk.Keypair.fromPublicKey(account);
  } catch {
    return { valid: false, reason: "invalid_account" };
  }

  let signatureBuffer;
  try {
    signatureBuffer = Buffer.from(signature, "base64");
  } catch {
    return { valid: false, reason: "invalid_signature_encoding" };
  }
  if (signatureBuffer.length === 0) {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  const payload = buildSignaturePayload({ account, memo, timestamp: ts, fields, operation });
  const hash = createHash("sha256").update(payload).digest();

  let ok = false;
  try {
    ok = keypair.verify(hash, signatureBuffer);
  } catch {
    ok = false;
  }
  return ok ? { valid: true } : { valid: false, reason: "signature_mismatch" };
}

// ---------------------------------------------------------------------------
// Metrics, retry and dead-letter recovery (#1696)
// ---------------------------------------------------------------------------

/** Isolated registry so SEP-12 metrics can be merged into /metrics safely. */
export const sep12KycRegister = new client.Registry();
sep12KycRegister.setDefaultLabels({ app: "stellar-payment-api" });

export const sep12KycRetriesTotal = new client.Counter({
  name: "sep12_kyc_retries_total",
  help: "Retried transient SEP-12 KYC store operations",
  labelNames: ["operation"],
  registers: [sep12KycRegister],
});

export const sep12KycOperationsTotal = new client.Counter({
  name: "sep12_kyc_operations_total",
  help: "SEP-12 KYC store operations by operation and outcome",
  labelNames: ["operation", "outcome"],
  registers: [sep12KycRegister],
});

export const sep12KycDlqDepth = new client.Gauge({
  name: "sep12_kyc_dlq_depth",
  help: "Current number of SEP-12 KYC operations in the dead-letter queue",
  registers: [sep12KycRegister],
});

export const sep12KycDlqOperationsTotal = new client.Counter({
  name: "sep12_kyc_dlq_operations_total",
  help: "SEP-12 KYC dead-letter queue operations by action and status",
  labelNames: ["action", "status"],
  registers: [sep12KycRegister],
});

export function resetSep12KycMetrics() {
  sep12KycRetriesTotal.reset();
  sep12KycOperationsTotal.reset();
  sep12KycDlqDepth.reset();
  sep12KycDlqOperationsTotal.reset();
}

const RETRY_SPEC = Object.freeze({
  envPrefix: "SEP12_KYC_RETRY",
  defaults: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 },
  maxAttemptsCeiling: 5,
  maxDelayCeilingMs: 5_000,
});

const RECOVERY_MIN_INTERVAL_MS = 15_000;

/**
 * Transient DB failures are safe to retry. Explicit opt-outs always win, and
 * validation/auth/constraint errors are never retried.
 */
export function isSep12KycRetryable(err) {
  if (!err || typeof err !== "object") return false;
  if (err.retryable === false) return false;
  if (err.retryable === true) return true;
  return isRetryablePoolError(err);
}

/**
 * Bounded dead-letter queue for failed KYC writes. Entries are keyed by
 * operation + account + memo so repeated failures coalesce, and the payload is
 * encrypted in memory because KYC fields contain PII. `list()` never exposes
 * payloads, and logs only include the hashed key.
 */
export const sep12KycDlq = new RecoveryQueue({
  name: "sep12_kyc",
  maxCapacity: 500,
  maxAttempts: 5,
  baseDelayMs: 2_000,
  maxDelayMs: 60_000,
  metrics: {
    onDepth: (n) => sep12KycDlqDepth.set(n),
    onOperation: (action, status) => sep12KycDlqOperationsTotal.inc({ action, status }),
  },
});

// Friendly aliases for callers and tests.
export const kycDlq = sep12KycDlq;
export const sep12Dlq = sep12KycDlq;

const DLQ_ENCRYPTION_KEY = (() => {
  const raw = process.env.SEP12_KYC_DLQ_KEY;
  if (raw) {
    try {
      const key = Buffer.from(raw, raw.length === 64 ? "hex" : "base64");
      if (key.length === 32) return key;
    } catch {
      // Fall through to an ephemeral key; never log the configured value.
    }
  }
  return randomBytes(32);
})();

function encryptDlqPayload(payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", DLQ_ENCRYPTION_KEY, iv);
  const data = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

function decryptDlqPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw Object.assign(new Error("Invalid SEP-12 DLQ payload"), { retryable: false });
  }
  if (!payload.enc) return payload;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      DLQ_ENCRYPTION_KEY,
      Buffer.from(payload.enc.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(payload.enc.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.enc.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plain);
  } catch {
    throw Object.assign(new Error("SEP-12 DLQ payload could not be decrypted"), {
      retryable: false,
    });
  }
}

/** Stable queue key for one KYC write operation; memo is hashed, not logged. */
export function sep12DlqKey(operation, account, memo = "") {
  const memoDigest = createHash("sha256")
    .update(String(memo))
    .digest("hex")
    .slice(0, 16);
  return `sep12:${operation}:${account}:${memoDigest}`;
}

let lastRecoveryStartedAt = null;

export function resetSep12KycRecoveryForTests() {
  sep12KycDlq.clear();
  lastRecoveryStartedAt = null;
}

export const resetKycRecoveryForTests = resetSep12KycRecoveryForTests;

function enqueueKycDlq(operation, payload, error, deps = {}) {
  const key = sep12DlqKey(operation, payload.account, payload.memo);
  sep12KycDlq.enqueue(
    key,
    { operation, enc: encryptDlqPayload(payload) },
    error,
  );
  sep12KycOperationsTotal.inc({ operation: `sep12_${operation}`, outcome: "dead_lettered" });
  if (deps.scheduleRecovery !== false) {
    scheduleSep12KycRecovery({
      query: deps.query || queryWithRetry,
      now: typeof deps.recoveryNow === "function" ? deps.recoveryNow : Date.now,
      logger: deps.logger || logger,
    });
  }
}

/**
 * Run a DB operation with bounded full-jitter retries, translating low-level
 * failures into {@link KycError}. Retryable failures that remain after the
 * in-request budget become a retryable 503; non-retryable failures become a
 * non-leaky 500. Field values are never logged (#593).
 */
const SLOW_QUERY_THRESHOLD_MS = 500;

async function withRecovery(fn, label, deps = {}) {
  const start = Date.now();
  const retryOptions = {
    ...(deps.retryOptions || {}),
    ...(deps.maxAttempts !== undefined ? { maxAttempts: deps.maxAttempts } : {}),
    ...(deps.baseDelayMs !== undefined ? { baseDelayMs: deps.baseDelayMs } : {}),
    ...(deps.maxDelayMs !== undefined ? { maxDelayMs: deps.maxDelayMs } : {}),
  };
  try {
    const result = await retryWithBackoff(fn, {
      resolved: resolveBackoffOptions(retryOptions, process.env, RETRY_SPEC),
      label,
      shouldRetry: isSep12KycRetryable,
      onRetry: () => sep12KycRetriesTotal.inc({ operation: label }),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.random ? { random: deps.random } : {}),
      logger: deps.logger || logger,
    });
    const elapsed = Date.now() - start;
    if (elapsed > SLOW_QUERY_THRESHOLD_MS) {
      logger.warn({ label, elapsed }, "sep12 kyc slow query");
    }
    sep12KycOperationsTotal.inc({ operation: label, outcome: "success" });
    return result;
  } catch (err) {
    const elapsed = Date.now() - start;
    if (err instanceof KycError) throw err;
    if (isSep12KycRetryable(err)) {
      logger.warn({ label, code: err.code, elapsed }, "sep12 kyc store temporarily unavailable");
      sep12KycOperationsTotal.inc({ operation: label, outcome: "retryable_failure" });
      throw new KycError(
        "SERVICE_UNAVAILABLE",
        "KYC store temporarily unavailable, please retry",
        503,
        { retryable: true, cause: err },
      );
    }
    logger.error({ label, code: err.code, elapsed }, "sep12 kyc store error");
    sep12KycOperationsTotal.inc({ operation: label, outcome: "error" });
    throw new KycError("DB_ERROR", "KYC store error", 500, { cause: err });
  }
}

/**
 * Re-drive due dead-lettered KYC writes. Each entry is decrypted only inside
 * the handler; failures back off or become isolated poison pills. Stale puts
 * and already-applied deletes are treated as successful no-ops.
 */
export async function recoverSep12KycDlq({
  query = queryWithRetry,
  maxBatch = 10,
  now,
} = {}) {
  if (typeof query !== "function") {
    throw new TypeError("recoverSep12KycDlq requires a query function");
  }
  const previousNow = sep12KycDlq.now;
  if (typeof now === "function") sep12KycDlq.now = now;
  try {
    return await sep12KycDlq.recover(
    async (entry) => {
      const payload = decryptDlqPayload(entry.payload);
      const operation = payload.operation || (payload.fields ? "put" : null);
      if (operation === "put") {
        const parsed = fieldsSchema.safeParse(payload.fields ?? {});
        if (
          !parsed.success ||
          typeof payload.account !== "string" ||
          typeof payload.memo !== "string" ||
          !Number.isFinite(payload.signedAt) ||
          !KYC_STATUSES.includes(payload.status)
        ) {
          throw Object.assign(new Error("Invalid SEP-12 put DLQ payload"), {
            retryable: false,
          });
        }
        try {
          await query(
            `
    INSERT INTO sep12_kyc_customers (stellar_account, memo, fields, status, signed_at, updated_at)
    VALUES ($1, $2, $3::jsonb, $4, $5, now())
    ON CONFLICT (stellar_account, memo)
    DO UPDATE SET fields = EXCLUDED.fields, status = EXCLUDED.status,
                  signed_at = EXCLUDED.signed_at, updated_at = now()
    WHERE sep12_kyc_customers.signed_at < EXCLUDED.signed_at
    RETURNING id`,
            [
              payload.account,
              payload.memo,
              JSON.stringify(parsed.data),
              payload.status,
              payload.signedAt,
            ],
            { label: "sep12_dlq_put" },
          );
        } catch (err) {
          if (!isSep12KycRetryable(err)) {
            try {
              err.retryable = false;
            } catch {
              // Ignore frozen error objects; RecoveryQueue still backs off.
            }
          }
          throw err;
        }
        return;
      }
      if (operation === "delete") {
        if (
          typeof payload.account !== "string" ||
          typeof payload.memo !== "string" ||
          !Number.isFinite(payload.signedAt)
        ) {
          throw Object.assign(new Error("Invalid SEP-12 delete DLQ payload"), {
            retryable: false,
          });
        }
        try {
          await query(
            `
    DELETE FROM sep12_kyc_customers
    WHERE stellar_account = $1 AND memo = $2 AND signed_at <= $3
    RETURNING id`,
            [payload.account, payload.memo, payload.signedAt],
            { label: "sep12_dlq_delete" },
          );
        } catch (err) {
          if (!isSep12KycRetryable(err)) {
            try {
              err.retryable = false;
            } catch {
              // Ignore frozen error objects; RecoveryQueue still backs off.
            }
          }
          throw err;
        }
        return;
      }
      throw Object.assign(new Error("Unknown SEP-12 DLQ operation"), {
        retryable: false,
      });
    },
    { maxBatch },
    );
  } finally {
    sep12KycDlq.now = previousNow;
  }
}

export const recoverKycDlq = recoverSep12KycDlq;

/**
 * Throttled, fire-and-forget background recovery. At most one run starts per
 * window, and no timer exists until a failure occurs.
 */
export function scheduleSep12KycRecovery({
  query = queryWithRetry,
  now = Date.now,
  logger: log = logger,
} = {}) {
  const current = now();
  if (lastRecoveryStartedAt !== null && current - lastRecoveryStartedAt < RECOVERY_MIN_INTERVAL_MS) {
    return false;
  }
  lastRecoveryStartedAt = current;
  const timer = setTimeout(() => {
    recoverSep12KycDlq({ query, now }).catch((err) => {
      log.error?.({ err: err?.message }, "SEP-12 KYC DLQ recovery run failed");
    });
  }, 0);
  timer.unref?.();
  return true;
}

export const scheduleKycRecovery = scheduleSep12KycRecovery;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assertValidAccount(account) {
  try {
    StellarSdk.Keypair.fromPublicKey(account);
  } catch {
    throw new KycError("INVALID_ACCOUNT", "A valid Stellar account is required", 400);
  }
}

/** Coerce a missing memo to "" and reject non-string/oversized values. */
function normalizeMemo(memo) {
  if (memo === undefined || memo === null) return "";
  if (typeof memo !== "string" || memo.length > MAX_MEMO_LENGTH) {
    throw new KycError("INVALID_MEMO", "memo must be a string of at most 64 characters", 400);
  }
  return memo;
}

/** Derive a KYC status from the supplied fields. */
function deriveStatus(fields) {
  const hasCore = fields.first_name && fields.last_name && fields.email_address;
  return hasCore ? "ACCEPTED" : "NEEDS_INFO";
}

function mapRow(row) {
  return {
    id: row.id,
    account: row.stellar_account,
    memo: row.memo,
    fields: row.fields ?? {},
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * Create or update a customer's KYC record (SEP-12 `PUT /customer`).
 *
 * Steps: validate account → verify signature (#590) → validate fields → upsert
 * in a single parameterised round trip (#591) under error recovery (#592).
 *
 * `deps` allows injecting `query` / `verifySignature` for testing.
 */
export async function putCustomer(rawInput, deps = {}) {
  const input = { ...(rawInput ?? {}), memo: normalizeMemo(rawInput?.memo) };
  const query = deps.query || queryWithRetry;
  const verifySignature = deps.verifySignature || verifyCustomerSignature;
  const now = deps.now;

  assertValidAccount(input.account);

  const signatureResult = verifySignature(input, now ? { now } : undefined);
  if (!signatureResult.valid) {
    throw new KycError(
      "SIGNATURE_INVALID",
      `Signature verification failed: ${signatureResult.reason}`,
      401,
    );
  }

  const parsed = fieldsSchema.safeParse(input.fields ?? {});
  if (!parsed.success) {
    throw new KycError("VALIDATION_ERROR", "Invalid KYC fields", 400, {
      cause: parsed.error,
    });
  }
  const fields = parsed.data;
  const memo = input.memo;
  const status = deriveStatus(fields);

  // Single-round-trip parameterised upsert (#591, #593). The ON CONFLICT
  // target matches the sep12_kyc_account_memo_uidx unique index. The WHERE
  // guard only lets a strictly newer signed request overwrite a record, so
  // concurrent or replayed older writes cannot clobber newer data.
  const sql = `
    INSERT INTO sep12_kyc_customers (stellar_account, memo, fields, status, signed_at, updated_at)
    VALUES ($1, $2, $3::jsonb, $4, $5, now())
    ON CONFLICT (stellar_account, memo)
    DO UPDATE SET fields = EXCLUDED.fields, status = EXCLUDED.status,
                  signed_at = EXCLUDED.signed_at, updated_at = now()
    WHERE sep12_kyc_customers.signed_at < EXCLUDED.signed_at
    RETURNING id, status`;

  const signedAt = Math.floor(Number(input.timestamp));
  let result;
  try {
    result = await withRecovery(
      () =>
        query(sql, [input.account, memo, JSON.stringify(fields), status, signedAt], {
          label: "sep12_put",
        }),
      "sep12_put",
      deps,
    );
  } catch (err) {
    if (err instanceof KycError && err.retryable) {
      enqueueKycDlq(
        "put",
        { operation: "put", account: input.account, memo, fields, status, signedAt },
        err,
        { ...deps, query },
      );
    }
    throw err;
  }

  if (result.rows.length === 0) {
    throw new KycError(
      "STALE_REQUEST",
      "A newer KYC update already exists for this customer",
      409,
    );
  }
  return { id: result.rows[0].id, status: result.rows[0].status };
}

/**
 * Fetch a customer's KYC record (SEP-12 `GET /customer`). Requires a valid
 * signature from the account holder. Uses the unique
 * (stellar_account, memo) index and selects only the needed columns (#591).
 */
export async function getCustomer(
  { account, memo, timestamp, signature } = {},
  deps = {},
) {
  const query = deps.query || queryWithRetry;
  const verifySignature = deps.verifySignature || verifyCustomerSignature;
  const now = deps.now;

  assertValidAccount(account);
  memo = normalizeMemo(memo);

  // KYC records contain PII, so reads require proof of account ownership.
  const signatureResult = verifySignature(
    { account, memo, timestamp, signature, fields: {}, operation: "get" },
    now ? { now } : undefined,
  );
  if (!signatureResult.valid) {
    throw new KycError(
      "SIGNATURE_INVALID",
      `Signature verification failed: ${signatureResult.reason}`,
      401,
    );
  }

  const sql = `
    SELECT id, stellar_account, memo, fields, status, created_at, updated_at
    FROM sep12_kyc_customers
    WHERE stellar_account = $1 AND memo = $2
    LIMIT 1`;

  const result = await withRecovery(
    () => query(sql, [account, memo], { label: "sep12_get" }),
    "sep12_get",
    deps,
  );

  if (result.rows.length === 0) {
    throw new KycError("NOT_FOUND", "Customer not found", 404);
  }
  return mapRow(result.rows[0]);
}

/**
 * Delete a customer's KYC record (SEP-12 `DELETE /customer`).
 * Requires a valid signature from the account holder (#739).
 */
export async function deleteCustomer(
  { account, memo, timestamp, signature } = {},
  deps = {},
) {
  const query = deps.query || queryWithRetry;
  const verifySignature = deps.verifySignature || verifyCustomerSignature;
  const now = deps.now;

  assertValidAccount(account);
  memo = normalizeMemo(memo);

  const signatureResult = verifySignature(
    { account, memo, timestamp, signature, fields: {}, operation: "delete" },
    now ? { now } : undefined,
  );
  if (!signatureResult.valid) {
    throw new KycError(
      "SIGNATURE_INVALID",
      `Signature verification failed: ${signatureResult.reason}`,
      401,
    );
  }

  const sql = `
    DELETE FROM sep12_kyc_customers
    WHERE stellar_account = $1 AND memo = $2
    RETURNING id`;

  const signedAt = Math.floor(Number(timestamp));
  let result;
  try {
    result = await withRecovery(
      () => query(sql, [account, memo], { label: "sep12_delete" }),
      "sep12_delete",
      deps,
    );
  } catch (err) {
    if (err instanceof KycError && err.retryable) {
      enqueueKycDlq(
        "delete",
        { operation: "delete", account, memo, signedAt },
        err,
        { ...deps, query },
      );
    }
    throw err;
  }

  if (result.rows.length === 0) {
    throw new KycError("NOT_FOUND", "Customer not found", 404);
  }
  return { id: result.rows[0].id, deleted: true };
}
