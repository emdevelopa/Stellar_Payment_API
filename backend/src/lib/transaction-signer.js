/**
 * Transaction Signer — Issues #912 (rate limiting), #913 (crypto signature
 * verification), #1075 (verification caching), #1077 (refactoring)
 *
 * Provides a hardened wrapper around the core `verifyTransactionSignature`
 * function from stellar.js with:
 *
 * - Replay attack prevention via a two-tier cache:
 *     • In-process LRU for sub-millisecond local checks.
 *     • Redis-backed distributed store (VULN-06 fix) so replay protection
 *       holds across multiple Node.js pods behind a load balancer.
 * - Verification result caching (in-memory LRU + optional Redis) to reduce
 *   redundant Horizon API calls.
 * - XDR / txHash format validation before touching the network.
 * - Rate-limit middleware factory wired to `transaction-signer-rate-limit.js`.
 * - Structured audit logging and Prometheus metrics on every outcome.
 * - Express middleware factory and route handler for `POST /api/verify-signature`.
 */

import {
  createTransactionSignerRateLimit,
  createTransactionSignerBurstRateLimit,
  createTransactionSignerRedisStore,
} from "./transaction-signer-rate-limit.js";
import {
  getTransactionSignerCache,
  stopCachePruneTimer,
  startCachePruneTimer,
} from "./transaction-signer-cache.js";
import { randomUUID } from "node:crypto";
import { verifyTransactionSignature } from "./stellar.js";
import { logger } from "./logger.js";
import {
  txSignatureVerificationTotal,
  txSignatureVerificationLatency,
  txSignatureVerificationErrors,
  txSignatureReplayAttempts,
  txSignatureCacheSize,
  txSignatureValidationFailures,
} from "./metrics.js";

// ── Configuration ─────────────────────────────────────────────────────────────

const CONFIG = Object.freeze({
  /** Regex for a valid Stellar transaction hash (64 hex chars). */
  TX_HASH_REGEX: /^[a-f0-9]{64}$/i,

  /** How long a verified txHash is retained in the replay cache (ms). */
  REPLAY_CACHE_TTL_MS: 5 * 60 * 1000,

  /** Maximum number of entries in the in-process replay cache. */
  REPLAY_CACHE_MAX_SIZE: 10_000,

  /** Redis key prefix for distributed replay cache entries. */
  REPLAY_REDIS_PREFIX: "ts_replay:",

  /**
   * How often (ms) the background interval prunes expired entries from the
   * in-process ReplayCache.  Without this, entries only expire when prune()
   * is called inline at request time — under low traffic the Map can hold
   * up to REPLAY_CACHE_MAX_SIZE entries for the full TTL window (ML-01).
   */
  REPLAY_PRUNE_INTERVAL_MS: 60 * 1000,
});

// ── Input Sanitization ────────────────────────────────────────────────────────

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;
const MAX_TX_HASH_LENGTH = 64;
const MAX_VERIFY_OPTIONS_KEYS = 8;
const ALLOWED_VERIFY_OPTION_KEYS = new Set([
  "maxRetries",
  "retryDelay",
  "networkPassphrase",
  "horizonUrl",
]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripControlChars(value) {
  return String(value).replace(UNSAFE_CONTROL_CHARS, "");
}

function sanitizeString(value, { maxLength = 256, trim = true } = {}) {
  if (typeof value !== "string") return null;
  const cleaned = stripControlChars(trim ? value.trim() : value);
  if (cleaned.length === 0) return "";
  if (cleaned.length > maxLength) return cleaned.slice(0, maxLength);
  return cleaned;
}

/**
 * Normalize and sanitize a txHash input.
 * Returns a lowercase hex string when possible, otherwise a sanitized string.
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeTxHash(value) {
  if (typeof value !== "string") return "";
  // Remove control chars/whitespace noise and normalize case for hex hashes.
  const cleaned = stripControlChars(value).trim();
  if (cleaned === "") return "";
  // Bound length before regex to avoid oversized payloads.
  const bounded = cleaned.slice(0, MAX_TX_HASH_LENGTH);
  return bounded.toLowerCase();
}

/**
 * Sanitize verification options passed to the signer verification pipeline.
 * Only allowlisted keys are preserved; values are type/range constrained.
 * This prevents prototype pollution, unexpected object graphs, and abusive
 * retry settings from crossing the trust boundary.
 *
 * @param {unknown} options
 * @returns {{ sanitized: Record<string, unknown>, warnings: string[] }}
 */
export function sanitizeVerifySignatureOptions(options) {
  if (options == null) return { sanitized: {}, warnings: [] };
  if (!isPlainObject(options)) {
    return { sanitized: {}, warnings: ["options_not_plain_object"] };
  }

  const sanitized = {};
  const warnings = [];
  const entries = Object.entries(options);
  if (entries.length > MAX_VERIFY_OPTIONS_KEYS) {
    warnings.push("options_too_many_keys");
  }

  for (const [rawKey, rawValue] of entries.slice(0, MAX_VERIFY_OPTIONS_KEYS)) {
    const key = stripControlChars(rawKey).trim();
    if (!key || DANGEROUS_KEYS.has(key) || !ALLOWED_VERIFY_OPTION_KEYS.has(key)) {
      warnings.push(`ignored_option:${key || "invalid_key"}`);
      continue;
    }

    if (key === "maxRetries") {
      const n = Number(rawValue);
      if (Number.isFinite(n)) sanitized.maxRetries = Math.min(Math.max(0, Math.trunc(n)), 5);
      else warnings.push("invalid_maxRetries");
      continue;
    }

    if (key === "retryDelay") {
      const n = Number(rawValue);
      if (Number.isFinite(n)) sanitized.retryDelay = Math.min(Math.max(0, Math.trunc(n)), 5000);
      else warnings.push("invalid_retryDelay");
      continue;
    }

    if (key === "networkPassphrase") {
      const s = sanitizeString(rawValue, { maxLength: 256 });
      if (s) sanitized.networkPassphrase = s;
      else warnings.push("invalid_networkPassphrase");
      continue;
    }

    if (key === "horizonUrl") {
      const s = sanitizeString(rawValue, { maxLength: 512 });
      if (!s) {
        warnings.push("invalid_horizonUrl");
        continue;
      }
      try {
        const url = new URL(s);
        if (url.protocol !== "https:" && url.protocol !== "http:") {
          warnings.push("invalid_horizonUrl_protocol");
          continue;
        }
        sanitized.horizonUrl = url.toString();
      } catch {
        warnings.push("invalid_horizonUrl");
      }
    }
  }

  return { sanitized, warnings };
}

/**
 * Validate and sanitize the request payload for signature verification.
 * Accepts only a plain object with a string txHash. Unknown keys are rejected
 * to prevent mass-assignment / confused-deputy inputs.
 *
 * @param {unknown} payload
 * @returns {{ valid: boolean, reason?: string, value?: { txHash: string } }}
 */
export function validateVerifySignaturePayload(payload) {
  if (!isPlainObject(payload)) {
    txSignatureValidationFailures.inc({ reason: "invalid_payload_shape" });
    return { valid: false, reason: "Request body must be a JSON object" };
  }

  const allowedKeys = new Set(["txHash"]);
  for (const key of Object.keys(payload)) {
    const cleanKey = stripControlChars(key).trim();
    if (DANGEROUS_KEYS.has(cleanKey)) {
      txSignatureValidationFailures.inc({ reason: "dangerous_key" });
      return { valid: false, reason: "Request body contains forbidden keys" };
    }
    if (!allowedKeys.has(cleanKey)) {
      txSignatureValidationFailures.inc({ reason: "unknown_field" });
      return { valid: false, reason: `Unexpected field: ${cleanKey || "invalid"}` };
    }
  }

  if (!Object.prototype.hasOwnProperty.call(payload, "txHash")) {
    txSignatureValidationFailures.inc({ reason: "missing_tx_hash" });
    return { valid: false, reason: "txHash is required" };
  }

  const txHash = sanitizeTxHash(payload.txHash);
  const format = validateTxHashFormat(txHash);
  if (!format.valid) return format;

  return { valid: true, value: { txHash } };
}

function validateTxHashFormat(txHash) {
  if (typeof txHash !== "string" || txHash.trim() === "") {
    txSignatureValidationFailures.inc({ reason: "empty_or_non_string" });
    return { valid: false, reason: "txHash must be a non-empty string" };
  }
  if (!CONFIG.TX_HASH_REGEX.test(txHash)) {
    txSignatureValidationFailures.inc({ reason: "invalid_format" });
    return { valid: false, reason: "txHash must be 64 lowercase hex characters" };
  }
  return { valid: true };
}

// ── In-Process Replay Cache ───────────────────────────────────────────────────

/**
 * In-process LRU cache of recently verified txHash values.
 *
 * Acts as the fast local tier of the two-tier replay prevention system.
 * Redis is the authoritative cross-instance tier (see DistributedReplayCache).
 *
 * Designed as a standalone class for encapsulation, testability, and
 * adherence to the single-responsibility principle.
 */
class ReplayCache {
  /**
   * @param {Object} [options]
   * @param {number} [options.maxSize] - Maximum cache entries.
   * @param {number} [options.ttlMs] - Entry time-to-live in milliseconds.
   * @param {Function} [options.nowFn] - Clock function (injectable for tests).
   */
  constructor({
    maxSize = CONFIG.REPLAY_CACHE_MAX_SIZE,
    ttlMs = CONFIG.REPLAY_CACHE_TTL_MS,
    nowFn = () => Date.now(),
  } = {}) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
    /** @type {Map<string, { verifiedAt: number }>} */
    this._cache = new Map();
  }

  /**
   * Prune expired entries from the cache.
   * @returns {number} Number of entries removed.
   */
  prune() {
    const now = this.nowFn();
    let pruned = 0;
    for (const [hash, entry] of this._cache) {
      if (now - entry.verifiedAt > this.ttlMs) {
        this._cache.delete(hash);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Check if a txHash is present in the local cache.
   * @param {string} txHash
   * @returns {boolean}
   */
  has(txHash) {
    return this._cache.has(txHash);
  }

  /**
   * Record a txHash as verified. Evicts the oldest entry when at capacity.
   * @param {string} txHash
   */
  record(txHash) {
    if (this._cache.size >= this.maxSize) {
      // NPE-09: Map.keys().next().value is undefined when the Map is empty
      // (e.g. maxSize=0) or when a concurrent clear races this call.  Guard so
      // we never call _cache.delete(undefined), which would silently no-op but
      // could mask an underlying misconfiguration and leave the cache unbounded.
      const oldest = this._cache.keys().next().value;
      if (oldest !== undefined) {
        this._cache.delete(oldest);
      }
    }
    this._cache.set(txHash, { verifiedAt: this.nowFn() });
    txSignatureCacheSize.set(this._cache.size);
  }

  /** Clear all entries and reset the cache-size metric. */
  clear() {
    this._cache.clear();
    txSignatureCacheSize.set(0);
  }

  /** @returns {number} Current number of entries. */
  get size() {
    return this._cache.size;
  }
}

// ── Distributed Replay Cache (Redis) ─────────────────────────────────────────

/**
 * Redis-backed distributed replay cache.
 *
 * VULN-06 fix: the in-process ReplayCache is process-local, so in a
 * horizontally scaled deployment (multiple pods behind a load balancer) a
 * replay attack routed to a different pod would succeed because that pod has
 * no knowledge of what the first pod already verified.
 *
 * This class writes a short-TTL key to Redis on every successful verification
 * so all pods share a single authoritative replay record. The local
 * ReplayCache remains as a fast in-process pre-check to avoid a Redis round-
 * trip for the common case where the same pod sees the replay.
 *
 * Falls back gracefully to local-only protection when Redis is unavailable so
 * a Redis outage does not break signature verification entirely.
 */
export class DistributedReplayCache {
  /**
   * @param {Object} [options]
   * @param {import('ioredis').Redis|null} [options.redisClient] - Redis client.
   * @param {number} [options.ttlMs] - Entry TTL in milliseconds.
   * @param {string} [options.prefix] - Redis key prefix.
   */
  constructor({
    redisClient = null,
    ttlMs = CONFIG.REPLAY_CACHE_TTL_MS,
    prefix = CONFIG.REPLAY_REDIS_PREFIX,
  } = {}) {
    this.redisClient = redisClient;
    this.ttlSeconds = Math.ceil(ttlMs / 1000);
    this.prefix = prefix;
  }

  /** @param {string} txHash @returns {string} */
  _key(txHash) {
    return `${this.prefix}${txHash}`;
  }

  /**
   * Check whether txHash has been recorded in Redis.
   * Returns false (allowing the request) on any Redis error so an outage
   * degrades gracefully to local-only protection rather than blocking all
   * verification requests.
   *
   * @param {string} txHash
   * @returns {Promise<boolean>}
   */
  async has(txHash) {
    if (!this.redisClient) return false;
    try {
      const exists = await this.redisClient.exists(this._key(txHash));
      return exists === 1;
    } catch (err) {
      logger.warn(
        { err, txHash },
        "DistributedReplayCache: Redis EXISTS failed — falling back to local cache only",
      );
      return false;
    }
  }

  /**
   * Atomically reserve a hash while it is being verified. This closes the
   * cross-process gap between checking replay state and recording success.
   * @param {string} txHash
   * @returns {Promise<boolean>} True when this request owns the reservation.
   */
  async claim(txHash) {
    if (!this.redisClient) return true;
    try {
      const result = await this.redisClient.set(
        this._key(txHash),
        "1",
        "EX",
        this.ttlSeconds,
        "NX",
      );
      return result === "OK";
    } catch (err) {
      logger.warn(
        { err, txHash },
        "DistributedReplayCache: Redis claim failed — falling back to local cache only",
      );
      return true;
    }
  }

  /**
   * Atomically claim a txHash and return the owner token for the claim.
   * The token lets the owning request release its reservation safely if
   * verification fails; other failures never affect a subsequent claim.
   *
   * @param {string} txHash
   * @returns {Promise<{ claimed: boolean, token: string|null }>}
   */
  async claimWithOwner(txHash) {
    if (!this.redisClient) return { claimed: true, token: null };
    const token = randomUUID();
    try {
      const result = await this.redisClient.set(
        this._key(txHash),
        token,
        "EX",
        this.ttlSeconds,
        "NX",
      );
      const claimed = result === "OK";
      return { claimed, token: claimed ? token : null };
    } catch (err) {
      logger.warn(
        { err, txHash },
        "DistributedReplayCache: owner claim failed — falling back to local cache only",
      );
      return { claimed: true, token: null };
    }
  }

  /**
   * Release a reservation only while this caller still owns it.
   * @param {string} txHash
   * @param {string|null} token
   * @returns {Promise<boolean>} True when the reservation was removed.
   */
  async release(txHash, token) {
    if (!this.redisClient || !token) return false;
    const key = this._key(txHash);
    try {
      if (typeof this.redisClient.eval === "function") {
        let result;
        try {
          result = await this.redisClient.eval(RELEASE_REPLAY_CLAIM_SCRIPT, {
            keys: [key],
            arguments: [token],
          });
        } catch {
          result = await this.redisClient.eval(
            RELEASE_REPLAY_CLAIM_SCRIPT, 1, key, token,
          );
        }
        return Number(result) === 1;
      }

      // Fallback for clients without EVAL support: read first, then delete.
      if (typeof this.redisClient.get !== "function") return false;
      const current = await this.redisClient.get(key);
      if (current !== token) return false;
      await this.redisClient.del(key);
      return true;
    } catch (err) {
      logger.warn({ err, txHash }, "DistributedReplayCache: reservation release failed");
      return false;
    }
  }

  /**
   * Record a txHash in Redis with the configured TTL.
   * Failures are logged but do not throw — the local cache still protects
   * the current pod.
   *
   * @param {string} txHash
   */
  async record(txHash) {
    if (!this.redisClient) return;
    try {
      // NX — only set if not already present; EX — auto-expire after TTL.
      await this.redisClient.set(this._key(txHash), "1", "EX", this.ttlSeconds, "NX");
    } catch (err) {
      logger.warn(
        { err, txHash },
        "DistributedReplayCache: Redis SET failed — replay entry not persisted to Redis",
      );
    }
  }

  /**
   * Remove a replay entry from Redis (test / admin use).
   * @param {string} txHash
   */
  async delete(txHash) {
    if (!this.redisClient) return;
    try {
      await this.redisClient.del(this._key(txHash));
    } catch (err) {
      logger.warn({ err, txHash }, "DistributedReplayCache: Redis DEL failed");
    }
  }
}

// ── Module-level instances ────────────────────────────────────────────────────

const replayCache = new ReplayCache();

/**
 * In-flight verification promises keyed by normalized txHash.
 *
 * Race condition / data inconsistency fix (#1340, #1341): the replay check
 * (Step 2 below) and the replay *record* (Step 6, `recordVerificationSuccess`)
 * are separated by an async Horizon network call (Step 4). Without this map,
 * two concurrent requests carrying the same txHash both observe "not yet
 * replayed" before either finishes, so both proceed to verify independently
 * — defeating replay protection for the duration of the race, and risking
 * two divergent results (e.g. one cache write racing another, or a caller
 * treating the transaction as verified twice) for what must be a single
 * logical outcome per txHash. Concurrent duplicate requests now await the
 * one in-progress verification instead of each running the full pipeline.
 * @type {Map<string, Promise<object>>}
 */
const inFlightVerifications = new Map();

/**
 * Lua compare-and-delete used to release a replay reservation only by the
 * request that owns its token. An expired reservation may already have been
 * replaced by another request; a plain DEL would erase that owner's claim.
 */
export const RELEASE_REPLAY_CLAIM_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/**
 * Module-level distributed replay cache. Starts without Redis; call
 * `initDistributedReplayCache(redisClient)` from app startup to enable
 * cross-instance replay protection.
 */
let distributedReplayCache = new DistributedReplayCache();

// ── Distributed Replay Cache Initialisation ───────────────────────────────────

/**
 * Wire a Redis client into the module-level distributed replay cache.
 *
 * Call this once at app startup (after the Redis client is confirmed open) to
 * enable cross-instance replay protection. Safe to call multiple times —
 * subsequent calls replace the client.
 *
 * @param {import('ioredis').Redis} redisClient
 */
export function initDistributedReplayCache(redisClient) {
  distributedReplayCache = new DistributedReplayCache({ redisClient });
  logger.info("TransactionSigner: distributed replay cache initialised with Redis");
}

// ── Input Validation ──────────────────────────────────────────────────────────

/**
 * Validate a transaction hash string before sending it to Horizon.
 *
 * @param {unknown} txHash
 * @returns {{ valid: boolean, reason?: string }}
 */
export function validateTxHash(txHash) {
  const normalized = sanitizeTxHash(txHash);
  return validateTxHashFormat(normalized);
}

// ── Metrics Helpers ───────────────────────────────────────────────────────────

/**
 * Record metrics and log for a successful verification.
 * Writes to both the local and distributed replay caches.
 * @param {string} txHash
 * @param {object} result
 */
function recordVerificationSuccess(txHash, result) {
  // Local cache — synchronous, sub-millisecond.
  replayCache.record(txHash);
  // Distributed cache — async, does not block the response (VULN-06).
  distributedReplayCache.record(txHash).catch(() => {
    // Error already logged inside DistributedReplayCache.record.
  });
  txSignatureVerificationTotal.inc({ outcome: "valid" });
  logger.info(
    {
      txHash,
      isMultiSig: result.isMultiSig,
      signatureCount: result.signatureCount,
    },
    "TransactionSigner: signature verified successfully",
  );
}

/**
 * Record metrics and log for a failed verification.
 * @param {string} txHash
 * @param {object} result
 */
function recordVerificationFailure(txHash, result) {
  txSignatureVerificationTotal.inc({ outcome: "invalid" });
  txSignatureVerificationErrors.inc({ error_type: "invalid_signature" });
  logger.warn(
    { txHash, reason: result?.reason ?? "unknown" },
    "TransactionSigner: signature verification failed",
  );
}

/**
 * Record metrics and log for a verification exception.
 * @param {string} txHash
 * @param {Error} err
 * @returns {{ valid: false, reason: string }}
 */
function recordVerificationException(txHash, err) {
  txSignatureVerificationErrors.inc({ error_type: "verification_exception" });
  logger.warn(
    { err, txHash },
    "TransactionSigner: unexpected error during signature verification",
  );
  // Return a generic message — raw exception text can expose internal details
  // to callers (VULN-04).
  return { valid: false, reason: "Internal verification error" };
}

// ── Core Verification ─────────────────────────────────────────────────────────

/**
 * Verify a Stellar transaction's cryptographic signature with replay protection
 * and result caching.
 *
 * Pipeline:
 *   1. Format validation (reject malformed txHash before network call)
 *   2. Replay detection (in-process cache with TTL)
 *   3. Verification cache lookup (in-memory LRU + optional Redis)
 *   4. Core cryptographic verification via Horizon
 *   5. Cache the result for future lookups
 *   6. Record metrics and structured logs
 *
 * @param {string} txHash - 64-char hex transaction hash
 * @param {object} [options] - Forwarded to the underlying verifyTransactionSignature
 * @returns {Promise<{ valid: boolean, reason?: string, replay?: boolean, [key: string]: unknown }>}
 */
export async function verifyTransactionSignatureSecure(txHash, options = {}) {
  const timerEnd = txSignatureVerificationLatency.startTimer({ label: "transaction_signer" });

  try {
    // ── Step 1: Format validation + sanitization ───────────────────────────────
    const normalizedHash = sanitizeTxHash(txHash);
    const formatCheck = validateTxHashFormat(normalizedHash);
    if (!formatCheck.valid) {
      txSignatureVerificationErrors.inc({ error_type: "validation_failure" });
      logger.warn(
        { txHash: String(txHash).slice(0, 10), reason: formatCheck.reason },
        "TransactionSigner: invalid txHash format rejected",
      );
      return { valid: false, reason: formatCheck.reason };
    }

    const { sanitized: safeOptions, warnings } = sanitizeVerifySignatureOptions(options);
    if (warnings.length > 0) {
      txSignatureValidationFailures.inc({ reason: "invalid_options" });
      logger.warn(
        { txHash: normalizedHash, warnings },
        "TransactionSigner: ignored unsafe verify options",
      );
    }

    // A verification for this exact hash is already in flight — await its
    // result instead of racing it (see `inFlightVerifications` above).
    const existing = inFlightVerifications.get(normalizedHash);
    if (existing) {
      return await existing;
    }

    const verificationPromise = runVerificationPipeline(normalizedHash, safeOptions);
    inFlightVerifications.set(normalizedHash, verificationPromise);
    try {
      return await verificationPromise;
    } finally {
      inFlightVerifications.delete(normalizedHash);
    }
  } finally {
    timerEnd();
  }
}

/**
 * Steps 2–6 of the verification pipeline (replay detection through result
 * caching/metrics), for a single normalized txHash. Only ever invoked once
 * per in-flight txHash — see `inFlightVerifications` in the caller.
 *
 * @param {string} normalizedHash
 * @param {object} options
 * @returns {Promise<{ valid: boolean, reason?: string, replay?: boolean, [key: string]: unknown }>}
 */
/**
 * Release the reservation created for this verification. Failure to release
 * is observable but never turns a successful verification into an error.
 */
async function releaseVerificationReservation(normalizedHash, token) {
  if (!token) return;
  const released = await distributedReplayCache.release(normalizedHash, token);
  if (!released) {
    txSignatureVerificationErrors.inc({ error_type: "reservation_release_failed" });
  }
}

async function runVerificationPipeline(normalizedHash, options) {
  // ── Step 2: Atomic replay reservation ─────────────────────────────────────
  // A SET NX claim is the commit point for the "not yet verified" state: only
  // one process may verify a given hash at a time. The token is kept so a
  // failed verification can roll the reservation back without deleting a
  // newer claim created by a different request.
  replayCache.prune();
  const localReplay = replayCache.has(normalizedHash);
  let reservationToken = null;
  let distributedReplay = false;

  if (!localReplay) {
    const claim = await distributedReplayCache.claimWithOwner(normalizedHash);
    distributedReplay = !claim.claimed;
    reservationToken = claim.token;
  }

  if (localReplay || distributedReplay) {
    txSignatureReplayAttempts.inc();
    txSignatureVerificationErrors.inc({ error_type: "replay_attempt" });
    logger.warn(
      { txHash: normalizedHash, source: localReplay ? "local" : "distributed" },
      "TransactionSigner: replay attempt detected — txHash already verified",
    );
    return { valid: false, reason: "replay: txHash was already verified", replay: true };
  }

  try {
    // ── Step 3: Verification cache lookup ────────────────────────────────────
    const cache = getTransactionSignerCache();
    const cached = await cache.get(normalizedHash);
    if (cached.hit) {
      // NPE-10: cached.result can theoretically be null if the cache entry was
      // evicted or corrupted between the hit flag being set and the result being
      // read (e.g. NPE-08 guard rejecting a malformed Redis payload).  Fall
      // through to a fresh verification rather than returning null to callers.
      if (cached.result == null) {
        logger.warn(
          { txHash: normalizedHash },
          "TransactionSigner: cache hit but result is null — falling through to fresh verification",
        );
      } else {
        if (!cached.result.valid) {
          await releaseVerificationReservation(normalizedHash, reservationToken);
          await distributedReplayCache.delete(normalizedHash);
        } else {
          replayCache.record(normalizedHash);
        }
        txSignatureVerificationTotal.inc({ outcome: cached.result?.valid ? "valid" : "invalid" });
        logger.debug(
          { txHash: normalizedHash, cached: true },
          "TransactionSigner: returning cached verification result",
        );
        return cached.result;
      }
    }

    // ── Step 4: Core cryptographic verification ──────────────────────────────
    let result;
    try {
      result = await verifyTransactionSignature(normalizedHash, options);
    } catch (err) {
      await releaseVerificationReservation(normalizedHash, reservationToken);
      return recordVerificationException(normalizedHash, err);
    }

    const finalResult = result ?? { valid: false, reason: "verifier returned no result" };

    if (!finalResult.valid) {
      await releaseVerificationReservation(normalizedHash, reservationToken);
      await distributedReplayCache.delete(normalizedHash);
    }

    // ── Step 5: Cache the result ─────────────────────────────────────────────
    // A cache outage must not discard a successful verification: the replay
    // claim itself is authoritative until its TTL expires.
    try {
      await cache.set(normalizedHash, finalResult, !!finalResult.valid);
    } catch (err) {
      txSignatureVerificationErrors.inc({ error_type: "cache_write_failed" });
      logger.warn(
        { err, txHash: normalizedHash },
        "TransactionSigner: verification cache write failed — continuing with authoritative result",
      );
    }

    // ── Step 6: Metrics and logging ──────────────────────────────────────────
    if (finalResult.valid) {
      recordVerificationSuccess(normalizedHash, finalResult);
    } else {
      recordVerificationFailure(normalizedHash, finalResult);
    }

    return finalResult;
  } catch (err) {
    await releaseVerificationReservation(normalizedHash, reservationToken);
    return recordVerificationException(normalizedHash, err);
  }
}

// ── Replay Cache Exports (Testing) ───────────────────────────────────────────

/**
 * Clear the local and distributed replay caches.
 * Exposed for tests only — do not call in production code paths.
 */
export async function clearReplayCache() {
  replayCache.clear();
  // No bulk-clear API on the distributed cache — individual deletes are only
  // needed in tests where specific hashes are known.
}

// ── Replay Cache Prune Timer ──────────────────────────────────────────────────

/** Handle for the background replay-cache prune interval. */
let _replayPruneTimer = null;

/**
 * Start a periodic background interval that evicts expired entries from the
 * in-process ReplayCache.
 *
 * Memory leak fix (ML-01): `replayCache.prune()` is also called inline on
 * every request, but under low or zero traffic expired entries accumulate in
 * the Map until the next request arrives.  This timer ensures the Map is
 * swept on a regular schedule regardless of request rate.
 *
 * The timer is `unref()`-ed so it does not prevent the Node.js event loop
 * from exiting after the HTTP server closes (ML-03).
 *
 * @param {number} [intervalMs] - Sweep frequency in milliseconds.
 * @returns {NodeJS.Timeout} The interval handle.
 */
export function startReplayCachePruneTimer(intervalMs = CONFIG.REPLAY_PRUNE_INTERVAL_MS) {
  if (_replayPruneTimer) {
    clearInterval(_replayPruneTimer);
  }

  _replayPruneTimer = setInterval(() => {
    const pruned = replayCache.prune();
    if (pruned > 0) {
      logger.debug(
        { pruned, size: replayCache.size },
        "TransactionSigner: background prune removed expired replay-cache entries",
      );
    }
  }, intervalMs);

  if (typeof _replayPruneTimer.unref === "function") {
    _replayPruneTimer.unref();
  }

  logger.debug(
    { intervalMs },
    "TransactionSigner: replay cache prune timer started",
  );

  return _replayPruneTimer;
}

/**
 * Stop the replay cache prune interval and release the timer handle.
 */
export function stopReplayCachePruneTimer() {
  if (_replayPruneTimer) {
    clearInterval(_replayPruneTimer);
    _replayPruneTimer = null;
    logger.debug("TransactionSigner: replay cache prune timer stopped");
  }
}

// ── Unified Shutdown Hook ─────────────────────────────────────────────────────

/**
 * Stop all Transaction Signer background timers and release all in-memory
 * state so objects become eligible for garbage collection.
 *
 * Memory leak fix (ML-03/ML-04/ML-05): call this from the server's graceful
 * shutdown handler (SIGTERM/SIGINT) alongside closing the HTTP server, Redis
 * client, and DB pool.
 *
 * Actions performed:
 *  1. Stop the replay-cache prune interval.
 *  2. Stop the verification-cache prune interval.
 *  3. Clear the in-process replay cache Map.
 *  4. Destroy the singleton TransactionSignerCache (clears its Map and
 *     releases the singleton reference so GC can reclaim it).
 */
export async function stopTransactionSignerTimers() {
  stopReplayCachePruneTimer();
  stopCachePruneTimer();
  replayCache.clear();
  const cache = getTransactionSignerCache();
  await cache.destroy();
  logger.info("TransactionSigner: all timers stopped and memory released");
}

/**
 * Start all Transaction Signer background prune timers.
 *
 * Call this once at server startup after Redis is connected.
 * Safe to call multiple times — subsequent calls reset the intervals.
 *
 * @param {object} [options]
 * @param {number} [options.replayPruneIntervalMs]
 * @param {number} [options.cachePruneIntervalMs]
 */
export function startTransactionSignerTimers({
  replayPruneIntervalMs = CONFIG.REPLAY_PRUNE_INTERVAL_MS,
  cachePruneIntervalMs,
} = {}) {
  startReplayCachePruneTimer(replayPruneIntervalMs);
  startCachePruneTimer(cachePruneIntervalMs);
  logger.info(
    { replayPruneIntervalMs, cachePruneIntervalMs },
    "TransactionSigner: background prune timers started",
  );
}

// ── Express Integration ───────────────────────────────────────────────────────

/**
 * Build an array of Express middlewares for the transaction signer endpoint:
 * burst limiter first, then standard limiter.
 *
 * Also initialises the distributed replay cache when a Redis client is
 * provided so replay protection spans all pods (VULN-06).
 *
 * @param {object} [options]
 * @param {import('ioredis').Redis} [options.redisClient] - Redis client for distributed limiting and replay cache
 * @returns {import('express').RequestHandler[]}
 */
export function createTransactionSignerMiddlewares({ redisClient } = {}) {
  let store;
  if (redisClient) {
    try {
      store = createTransactionSignerRedisStore({ client: redisClient });
    } catch (err) {
      logger.warn(
        { err },
        "TransactionSigner: failed to create Redis store, using memory store",
      );
    }
    // Initialise distributed replay cache for cross-instance protection.
    initDistributedReplayCache(redisClient);
    getTransactionSignerCache({ redisClient });
  }

  return [
    createTransactionSignerBurstRateLimit({ store }),
    createTransactionSignerRateLimit({ store }),
  ];
}

/**
 * Express route handler for `POST /api/verify-signature`.
 *
 * Expects a JSON body with `{ txHash: string }`.
 * Query-parameter acceptance has been intentionally removed: accepting txHash
 * via GET query string would log it in every reverse-proxy / CDN access log
 * and would fall through the per-txHash rate-limit bucket to "unknown-tx",
 * bypassing sustained-rate protection (VULN-05).
 *
 * Returns `{ valid: boolean, reason?: string, ... }` with appropriate status.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function handleVerifySignature(req, res) {
  const payloadCheck = validateVerifySignaturePayload(req.body);
  if (!payloadCheck.valid) {
    return res.status(400).json({ error: payloadCheck.reason });
  }

  try {
    const result = await verifyTransactionSignatureSecure(payloadCheck.value.txHash);
    return res.status(result.valid ? 200 : 422).json(result);
  } catch (err) {
    logger.warn({ err }, "TransactionSigner route: unhandled error");
    return res.status(500).json({ error: "Internal server error" });
  }
}
