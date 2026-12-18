/**
 * Path Payment Strict-Receive Quote Limiter.
 *
 * Issues #1717 (concurrency control / atomic transaction handling) and #1716
 * (dead-letter queue recovery and retry logic).
 *
 * The limiter uses a namespaced `rate-limit-redis` store whose Lua script
 * increments and expires the sliding window atomically across every pod.
 * `createAtomicRateLimitStore` additionally serialises operations for the same
 * identity inside one process. If a distributed increment fails, the request
 * is failed open but the operation is dead-lettered and replayed with an
 * idempotency marker by a bounded, backed-off recovery queue.
 */

import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { logger as defaultLogger } from "./logger.js";
import {
  pathPaymentQuoteRateLimitCacheOperationsTotal,
  pathPaymentQuoteRateLimitDecisionsTotal,
  pathPaymentQuoteRateLimitStoreDurationSeconds,
  pathPaymentQuoteRateLimitThroughputRps,
  rateLimitExceededTotal,
  rateLimitRequestsTotal,
} from "./metrics.js";
import { createHash } from "node:crypto";
import { RecoveryQueue } from "./recovery-queue.js";
import { logger as defaultLogger } from "./logger.js";
import {
  createAtomicRateLimitStore,
  createRateLimitTelemetry,
  createRedisRateLimitStore,
  createReplayId,
  hashRateLimitKey,
} from "./rate-limit-distributed.js";
import { rateLimitExceededTotal, rateLimitRequestsTotal } from "./metrics.js";

const DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX = 20;
const DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR =
  "Too many path payment quote requests, please try again later.";
export const PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX = "rl:path-payment-quote:";
export const PATH_PAYMENT_QUOTE_CACHE_REDIS_PREFIX = "cache:path-payment-quote:quota:";
export const PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_PREFIX = "rl:path-payment-quote:dlq:";

const DEFAULT_DLQ_MAX_CAPACITY = 500;
const DEFAULT_DLQ_MAX_ATTEMPTS = 5;
const DEFAULT_DLQ_BASE_DELAY_MS = 1000;
const DEFAULT_DLQ_MAX_DELAY_MS = 60000;
const DEFAULT_DLQ_RECOVERY_INTERVAL_MS = 10000;

const telemetry = createRateLimitTelemetry("path-payment-quote");

export const PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS = Object.freeze({
  maxPaymentIdLength: 128,
  maxApiKeyLength: 4096,
  maxMerchantIdLength: 128,
  maxIpLength: 64,
  maxEnvLimit: 100_000,
  maxEnvWindowMs: 24 * 60 * 60 * 1000,
  throughputWindowMs: 10_000,
  maxLocalCacheEntries: 1024,
});

// C0/C1 control characters and Unicode bidirectional override characters.
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const REDIS_DELIMITER_OR_SPACE_RE = /[:\s*?[\]{}]/g;

const _telemetry = {
  requestsTotal: 0,
  allowed: 0,
  blocked: 0,
  errors: 0,
  validationFailures: 0,
  cacheHits: 0,
  cacheMisses: 0,
  cacheErrors: 0,
  storeOperations: 0,
  storeErrors: 0,
  totalStoreLatencyMs: 0,
  maxStoreLatencyMs: 0,
  recentTimestamps: [],
};

function pruneThroughputWindow(nowMs) {
  const cutoff = nowMs - PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.throughputWindowMs;
  while (_telemetry.recentTimestamps.length > 0 && _telemetry.recentTimestamps[0] < cutoff) {
    _telemetry.recentTimestamps.shift();
  }
}

function recordDecisionTelemetry(outcome, identityType, nowMs = Date.now()) {
  _telemetry.requestsTotal += 1;
  if (outcome === "allowed") _telemetry.allowed += 1;
  else if (outcome === "blocked") _telemetry.blocked += 1;
  else _telemetry.errors += 1;

  _telemetry.recentTimestamps.push(nowMs);
  pruneThroughputWindow(nowMs);

  const windowSec = PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.throughputWindowMs / 1000;
  const rps = _telemetry.recentTimestamps.length / windowSec;
  pathPaymentQuoteRateLimitDecisionsTotal.inc({ outcome, identity_type: identityType });
  pathPaymentQuoteRateLimitThroughputRps.set(rps);
}

function recordStoreTelemetry(operation, durationMs, err) {
  _telemetry.storeOperations += 1;
  if (Number.isFinite(durationMs) && durationMs >= 0) {
    _telemetry.totalStoreLatencyMs += durationMs;
    if (durationMs > _telemetry.maxStoreLatencyMs) {
      _telemetry.maxStoreLatencyMs = durationMs;
    }
  }
  const status = err ? "error" : "success";
  if (err) _telemetry.storeErrors += 1;
  pathPaymentQuoteRateLimitStoreDurationSeconds.observe(
    { operation, status },
    Math.max(0, durationMs) / 1000,
  );
}

function recordCacheTelemetry(action, result) {
  if (result === "hit") _telemetry.cacheHits += 1;
  else if (result === "miss") _telemetry.cacheMisses += 1;
  else if (result === "error") _telemetry.cacheErrors += 1;
  pathPaymentQuoteRateLimitCacheOperationsTotal.inc({ action, result });
}

/**
 * Snapshot throughput, decision, cache, and store telemetry for observability and tests.
 * @param {number} [nowMs]
 */
export function getPathPaymentQuoteRateLimitTelemetry(nowMs = Date.now()) {
  pruneThroughputWindow(nowMs);
  const windowSec = PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.throughputWindowMs / 1000;
  const avgStoreLatencyMs =
    _telemetry.storeOperations > 0
      ? _telemetry.totalStoreLatencyMs / _telemetry.storeOperations
      : 0;

  return {
    requestsTotal: _telemetry.requestsTotal,
    allowed: _telemetry.allowed,
    blocked: _telemetry.blocked,
    errors: _telemetry.errors,
    validationFailures: _telemetry.validationFailures,
    cacheHits: _telemetry.cacheHits,
    cacheMisses: _telemetry.cacheMisses,
    cacheErrors: _telemetry.cacheErrors,
    storeOperations: _telemetry.storeOperations,
    storeErrors: _telemetry.storeErrors,
    avgStoreLatencyMs,
    maxStoreLatencyMs: _telemetry.maxStoreLatencyMs,
    throughputRps: _telemetry.recentTimestamps.length / windowSec,
  };
}

/**
 * Reset module-level telemetry (test helper).
 */
export function resetPathPaymentQuoteRateLimitForTests() {
  _telemetry.requestsTotal = 0;
  _telemetry.allowed = 0;
  _telemetry.blocked = 0;
  _telemetry.errors = 0;
  _telemetry.validationFailures = 0;
  _telemetry.cacheHits = 0;
  _telemetry.cacheMisses = 0;
  _telemetry.cacheErrors = 0;
  _telemetry.storeOperations = 0;
  _telemetry.storeErrors = 0;
  _telemetry.totalStoreLatencyMs = 0;
  _telemetry.maxStoreLatencyMs = 0;
  _telemetry.recentTimestamps = [];
}

function parsePositiveInteger(value, fallback, maxLimit = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) {
    return fallback;
  }

  const parsedValue = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsedValue) || parsedValue <= 0 || parsedValue > maxLimit) {
    return fallback;
  }

  return parsedValue;
}

/**
 * Sanitize a rate-limit key segment to strip Redis wildcard/delimiter characters,
 * reject control/bidi characters, and enforce length bounds (#1714).
 * @returns {{ valid: boolean, value: string, reason?: string }}
 */
export function sanitizeRateLimitSegment(
  rawValue,
  { maxLength = 128, fallback = "unknown" } = {},
) {
  if (rawValue === undefined || rawValue === null) {
    return { valid: true, value: fallback };
  }
  if (typeof rawValue !== "string" && typeof rawValue !== "number") {
    return { valid: false, value: fallback, reason: "invalid_type" };
  }
  if (typeof rawValue === "number" && !Number.isFinite(rawValue)) {
    return { valid: false, value: fallback, reason: "non_finite" };
  }

  const str = String(rawValue);
  if (CONTROL_OR_BIDI_RE.test(str)) {
    return { valid: false, value: fallback, reason: "control_chars" };
  }

  const normalized = str.normalize("NFC").trim();
  if (normalized.length === 0) {
    return { valid: true, value: fallback };
  }

  if (normalized.length > maxLength) {
    return { valid: false, value: fallback, reason: "max_length_exceeded" };
  }

  const sanitized = normalized.replace(REDIS_DELIMITER_OR_SPACE_RE, "_");
  if (!sanitized) {
    return { valid: false, value: fallback, reason: "empty_after_sanitize" };
  }

  return { valid: true, value: sanitized };
}

function readHeaderValue(req, headerName) {
  if (!req || typeof req !== "object") return undefined;
  if (typeof req.get === "function") {
    return req.get(headerName);
  }
  const headers = req.headers;
  if (!headers || typeof headers !== "object") return undefined;
  return headers[headerName.toLowerCase()] ?? headers[headerName];
}

function extractSanitizedApiKey(req) {
  const raw = readHeaderValue(req, "x-api-key");
  if (raw === undefined || raw === null) {
    return { valid: true, apiKey: "" };
  }
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== "string") {
    return { valid: false, apiKey: "", reason: "invalid_api_key_type" };
  }
  if (CONTROL_OR_BIDI_RE.test(candidate)) {
    return { valid: false, apiKey: "", reason: "api_key_control_chars" };
  }
  const trimmed = candidate.normalize("NFC").trim();
  if (trimmed.length > PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxApiKeyLength) {
    return { valid: false, apiKey: "", reason: "api_key_too_long" };
  }
  return { valid: true, apiKey: trimmed };
}

function extractSanitizedIp(req) {
  const rawIp = req?.ip ?? req?.socket?.remoteAddress;
  if (rawIp === undefined || rawIp === null || rawIp === "") {
    return { valid: true, ip: "unknown-ip" };
  }
  if (typeof rawIp !== "string" || CONTROL_OR_BIDI_RE.test(rawIp)) {
    return { valid: false, ip: "unknown-ip", reason: "invalid_ip" };
  }
  const trimmed = rawIp.trim().split("%")[0];
  if (!trimmed || trimmed.length > PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxIpLength) {
    return { valid: false, ip: "unknown-ip", reason: "invalid_ip" };
  }
  try {
    return { valid: true, ip: ipKeyGenerator(trimmed) };
  } catch {
    return { valid: false, ip: "unknown-ip", reason: "invalid_ip" };
  }
}

/**
 * Validate and sanitize all request inputs used for quote rate limiting (#1714).
 */
export function validatePathPaymentQuoteRateLimitInput(req) {
  const errors = [];
  if (!req || typeof req !== "object") {
    errors.push("invalid_request");
    _telemetry.validationFailures += 1;
    return {
      valid: false,
      errors,
      sanitized: {
        paymentId: "unknown-payment",
        identityType: "ip",
        key: "unknown-payment:ip:unknown-ip",
      },
    };
  }

  const paymentCheck = sanitizeRateLimitSegment(req.params?.id, {
    maxLength: PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxPaymentIdLength,
    fallback: "unknown-payment",
  });
  if (!paymentCheck.valid) errors.push(`payment_id:${paymentCheck.reason}`);

  const apiKeyCheck = extractSanitizedApiKey(req);
  if (!apiKeyCheck.valid) errors.push(apiKeyCheck.reason);

  const merchantCheck = sanitizeRateLimitSegment(req.merchant?.id, {
    maxLength: PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxMerchantIdLength,
    fallback: "",
  });
  if (!merchantCheck.valid) errors.push(`merchant_id:${merchantCheck.reason}`);

  const ipCheck = extractSanitizedIp(req);
  if (!ipCheck.valid) errors.push(ipCheck.reason);

  if (errors.length > 0) {
    _telemetry.validationFailures += 1;
  }

  const paymentId = paymentCheck.value;
  let identityType = "ip";
  let key;
  if (apiKeyCheck.apiKey) {
    identityType = "api_key";
    const hashedKey = createHash("sha256").update(apiKeyCheck.apiKey).digest("hex");
    key = `${paymentId}:api:${hashedKey}`;
  } else if (merchantCheck.value) {
    identityType = "merchant";
    key = `${paymentId}:merchant:${merchantCheck.value}`;
  } else {
    key = `${paymentId}:ip:${ipCheck.ip}`;
  }

  return {
    valid: errors.length === 0,
    errors,
    sanitized: {
      paymentId,
      identityType,
      key,
    },
  };
}

/**
 * Middleware that rejects malformed control-character / oversized rate-limit
 * inputs early with HTTP 400 before downstream quote lookups (#1714).
 */
export function createPathPaymentQuoteSanitizationMiddleware() {
  return function sanitizePathPaymentQuoteRateLimitRequest(req, res, next) {
    const result = validatePathPaymentQuoteRateLimitInput(req);
    if (!result.valid) {
      return res.status(400).json({
        error: "Invalid request parameters for path payment quote",
        details: result.errors,
      });
    }
    if (req.params && typeof req.params.id === "string") {
      req.params.id = result.sanitized.paymentId;
    }
    return next();
  };
}

export function getPathPaymentQuoteRateLimitConfig(env = process.env) {
  const safeEnv = env && typeof env === "object" ? env : {};
  return {
    max: parsePositiveInteger(
      safeEnv.PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX,
      DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX,
      PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxEnvLimit,
    ),
    windowMs: parsePositiveInteger(
      safeEnv.PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS,
      DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS,
      PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxEnvWindowMs,
    ),
  };
}

/** Bounded dead-letter queue and recovery timings. */
export function getPathPaymentQuoteRecoveryConfig(env = process.env) {
  return {
    maxCapacity: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_CAPACITY,
      DEFAULT_DLQ_MAX_CAPACITY
    ),
    maxAttempts: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_ATTEMPTS,
      DEFAULT_DLQ_MAX_ATTEMPTS
    ),
    baseDelayMs: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_BASE_DELAY_MS,
      DEFAULT_DLQ_BASE_DELAY_MS
    ),
    maxDelayMs: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_DELAY_MS,
      DEFAULT_DLQ_MAX_DELAY_MS
    ),
    recoveryIntervalMs: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_RECOVERY_INTERVAL_MS,
      DEFAULT_DLQ_RECOVERY_INTERVAL_MS
    ),
  };
}

export function getPathPaymentQuoteRateLimitKey(req) {
  return validatePathPaymentQuoteRateLimitInput(req).sanitized.key;
}

function getIdentityType(req) {
  return validatePathPaymentQuoteRateLimitInput(req).sanitized.identityType;
}

export function getRetryAfterSeconds(
  resetTime,
  now = new Date(),
  windowMs = DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS,
) {
  const safeWindowMs =
    Number.isFinite(windowMs) && windowMs > 0
      ? windowMs
      : DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS;
  const safeNowMs =
    now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();

  if (!(resetTime instanceof Date) || Number.isNaN(resetTime.getTime())) {
    return Math.max(1, Math.ceil(safeWindowMs / 1000));
  }

  const remainingMs = resetTime.getTime() - safeNowMs;
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

function isRedisClientUsable(redisClient) {
  return Boolean(
    redisClient &&
      redisClient.isOpen !== false &&
      typeof redisClient.sendCommand === "function",
  );
}

/**
 * Create an instrumented distributed Redis store for the quote rate limiter (#1715).
 */
export function createPathPaymentQuoteRedisStore({
  redisClient,
  prefix = PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX,
  StoreClass = RedisStore,
} = {}) {
  if (!isRedisClientUsable(redisClient)) return undefined;

  const instrumentedSendCommand = async (...args) => {
    const start = Date.now();
    try {
      const result = await redisClient.sendCommand(args);
      recordStoreTelemetry("sendCommand", Date.now() - start, null);
      return result;
    } catch (err) {
      recordStoreTelemetry("sendCommand", Date.now() - start, err);
      throw err;
    }
  };

  return new StoreClass({
    sendCommand: instrumentedSendCommand,
    prefix,
  });
}

/**
 * Distributed Redis + bounded local L1 cache for rate-limit quota snapshots (#1715).
 * Never throws on Redis failure so rate limiting degrades safely.
 */
export class PathPaymentQuoteRateLimitCache {
  constructor({
    redisClient = null,
    prefix = PATH_PAYMENT_QUOTE_CACHE_REDIS_PREFIX,
    maxLocalEntries = PATH_PAYMENT_QUOTE_RATE_LIMIT_SANITIZE_LIMITS.maxLocalCacheEntries,
    logger = defaultLogger,
  } = {}) {
    this.redisClient = redisClient;
    this.prefix = prefix;
    this.maxLocalEntries = maxLocalEntries;
    this.logger = logger;
    this.local = new Map();
function getPathPaymentQuoteRateLimitIdentityType(req) {
  const apiKey = req?.get?.("x-api-key");
  if (typeof apiKey === "string" && apiKey.trim()) return "api_key";
  if (req?.merchant?.id) return "merchant";
  return "ip";
}

export function getRetryAfterSeconds(resetTime, now = new Date(), windowMs = DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS) {
  if (!(resetTime instanceof Date) || Number.isNaN(resetTime.getTime())) {
    return Math.max(1, Math.ceil(windowMs / 1000));
  }

  _cacheKey(rateLimitKey) {
    const hash = createHash("sha256").update(String(rateLimitKey)).digest("hex");
    return `${this.prefix}${hash}`;
  }

  async getQuotaSnapshot(rateLimitKey) {
    const now = Date.now();
    const localEntry = this.local.get(rateLimitKey);
    if (localEntry && localEntry.expiresAt > now) {
      recordCacheTelemetry("get", "hit");
      return localEntry.snapshot;
    }
    if (localEntry) {
      this.local.delete(rateLimitKey);
    }

    if (this.redisClient && this.redisClient.isOpen !== false && typeof this.redisClient.get === "function") {
      try {
        const raw = await this.redisClient.get(this._cacheKey(rateLimitKey));
        if (raw) {
          const parsed = JSON.parse(raw);
          this._setLocal(rateLimitKey, parsed, parsed.ttlMs ?? 5000);
          recordCacheTelemetry("get", "hit");
          return parsed;
        }
      } catch (err) {
        recordCacheTelemetry("get", "error");
        this.logger.warn({ err: err?.message }, "path-payment quote rate-limit cache get failed");
        return null;
      }
    }

    recordCacheTelemetry("get", "miss");
    return null;
  }

  async setQuotaSnapshot(rateLimitKey, snapshot, ttlMs = 5000) {
    const safeTtlMs = Math.max(1000, Math.min(ttlMs, 60 * 60 * 1000));
    const payload = { ...snapshot, ttlMs: safeTtlMs, cachedAt: Date.now() };
    this._setLocal(rateLimitKey, payload, safeTtlMs);

    if (this.redisClient && this.redisClient.isOpen !== false && typeof this.redisClient.set === "function") {
      try {
        await this.redisClient.set(this._cacheKey(rateLimitKey), JSON.stringify(payload), {
          PX: safeTtlMs,
        });
        recordCacheTelemetry("set", "success");
      } catch (err) {
        recordCacheTelemetry("set", "error");
        this.logger.warn({ err: err?.message }, "path-payment quote rate-limit cache set failed");
      }
    }
  }

  async invalidate(rateLimitKey) {
    this.local.delete(rateLimitKey);
    if (this.redisClient && this.redisClient.isOpen !== false && typeof this.redisClient.del === "function") {
      try {
        await this.redisClient.del(this._cacheKey(rateLimitKey));
        recordCacheTelemetry("invalidate", "success");
      } catch (err) {
        recordCacheTelemetry("invalidate", "error");
        this.logger.warn({ err: err?.message }, "path-payment quote rate-limit cache invalidate failed");
      }
    }
  }

  _setLocal(key, snapshot, ttlMs) {
    if (this.local.size >= this.maxLocalEntries && !this.local.has(key)) {
      const oldestKey = this.local.keys().next().value;
      if (oldestKey !== undefined) this.local.delete(oldestKey);
    }
    this.local.set(key, { snapshot, expiresAt: Date.now() + ttlMs });
  }
}

// ── Dead-letter queue ─────────────────────────────────────────────────────────

let recoveryQueue = null;
let recoveryTimer = null;
let recoveryTarget = null;

function getRecoveryQueue(env = process.env) {
  if (!recoveryQueue) {
    const config = getPathPaymentQuoteRecoveryConfig(env);
    recoveryQueue = new RecoveryQueue({
      name: "path-payment-quote-rate-limit",
      maxCapacity: config.maxCapacity,
      maxAttempts: config.maxAttempts,
      baseDelayMs: config.baseDelayMs,
      maxDelayMs: config.maxDelayMs,
      logger: defaultLogger,
      metrics: {
        onDepth: (depth) => telemetry.recordDeadLetterOperation("depth", "success", depth),
        onOperation: (action, status) =>
          telemetry.recordDeadLetterOperation(action, status, recoveryQueue?.size),
      },
    });
  }
  return recoveryQueue;
}

/**
 * Replay a dead-lettered increment exactly once per (key, replay id). The
 * marker is stored in Redis with the same lifetime as the rate-limit window,
 * so a replay cannot be applied twice after an ambiguous store failure.
 */
async function replayDeadLetteredIncrement(entry) {
  const target = recoveryTarget;
  if (!target?.store) {
    const err = new Error("No rate-limit store available for replay");
    err.retryable = false;
    throw err;
  }

  const { key, replayId } = entry.payload;
  const markerKey = `${PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_PREFIX}${hashRateLimitKey(key)}`;
  const markerTtlMs = Math.max(1000, target.windowMs * 2);
  const markerClient = target.redisClient;

  if (markerClient?.sendCommand) {
    let acquired;
    try {
      acquired = await markerClient.sendCommand([
        "SET", markerKey, replayId, "NX", "PX", String(markerTtlMs),
      ]);
    } catch (err) {
      defaultLogger.warn({ err, key }, "PathPaymentQuoteLimiter: replay marker SET failed");
      acquired = "OK";
    }

    if (acquired !== "OK" && acquired !== 1) return;
  }

  try {
    await target.store.increment(key);
  } finally {
    if (markerClient?.sendCommand) {
      try {
        await markerClient.sendCommand(["DEL", markerKey]);
      } catch (err) {
        defaultLogger.warn({ err, key }, "PathPaymentQuoteLimiter: replay marker DEL failed");
      }
    }
  }
}

/** Retry due dead-lettered increments. Never runs concurrently with itself. */
export async function recoverPathPaymentQuoteDlq({ maxBatch = 10 } = {}) {
  const result = await getRecoveryQueue().recover(replayDeadLetteredIncrement, { maxBatch });
  const queue = getRecoveryQueue();
  telemetry.recordDeadLetterOperation("recover", result.recovered > 0 ? "success" : "idle", queue.size);
  if (result.recovered > 0 || result.exhausted > 0) {
    defaultLogger.info(
      { ...result, depth: queue.size },
      "PathPaymentQuoteLimiter: dead-letter recovery finished"
    );
  }
  return result;
}

/** Start periodic recovery. The timer is unref'd so it cannot hold the process open. */
export function startPathPaymentQuoteRateLimitRecovery(env = process.env) {
  if (recoveryTimer) return recoveryTimer;
  const intervalMs = getPathPaymentQuoteRecoveryConfig(env).recoveryIntervalMs;

  recoveryTimer = setInterval(() => {
    recoverPathPaymentQuoteDlq().catch((err) => {
      defaultLogger.warn({ err }, "PathPaymentQuoteLimiter: scheduled DLQ recovery failed");
    });
  }, intervalMs);
  recoveryTimer.unref?.();
  return recoveryTimer;
}

export function stopPathPaymentQuoteRateLimitRecovery() {
  if (recoveryTimer) {
    clearInterval(recoveryTimer);
    recoveryTimer = null;
  }
}

/** Operator/test view of the queue. Payloads (which contain keys) are omitted. */
export function getPathPaymentQuoteRateLimitDlqStats() {
  const queue = getRecoveryQueue();
  return { ...queue.stats(), entries: queue.list() };
}

/** Clear all queue state and timers. Test/admin use only. */
export function resetPathPaymentQuoteRateLimitForTests(env = process.env) {
  stopPathPaymentQuoteRateLimitRecovery();
  if (recoveryQueue) recoveryQueue.clear();
  recoveryQueue = null;
  recoveryTarget = null;
  telemetry.reset();
  getRecoveryQueue(env);
}

export function getPathPaymentQuoteRateLimitTelemetry(now) {
  return telemetry.snapshot(now);
}

// ── Limiter factory ───────────────────────────────────────────────────────────

export function createPathPaymentQuoteRateLimit({
  env = process.env,
  limiterFactory = rateLimit,
  redisClient,
  store,
  StoreClass,
  quotaCache,
} = {}) {
  const config = getPathPaymentQuoteRateLimitConfig(env);
  const rateLimitStore =
    store ?? createPathPaymentQuoteRedisStore({ redisClient, StoreClass });
  const cache = quotaCache ?? (redisClient ? new PathPaymentQuoteRateLimitCache({ redisClient }) : null);
  autoRecovery = false,
} = {}) {
  const config = getPathPaymentQuoteRateLimitConfig(env);
  const distributedStore = store ?? createRedisRateLimitStore({
    redisClient,
    prefix: PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX,
    StoreClass,
  });

  if (distributedStore) {
    recoveryTarget = { store: distributedStore, redisClient, windowMs: config.windowMs };
  }

  const rateLimitStore = createAtomicRateLimitStore(distributedStore, {
    onOperation(operation, durationMs, err, key) {
      telemetry.recordStoreOperation(operation, durationMs, err);
      if (!err || operation !== "increment") return;
      if (!key) return;
      const queue = getRecoveryQueue(env);
      queue.enqueue(key, {
        key,
        replayId: createReplayId(),
        windowMs: config.windowMs,
      }, err);
      telemetry.recordDeadLetterOperation("enqueue", "success", queue.size);
    },
  });

  if (autoRecovery) startPathPaymentQuoteRateLimitRecovery(env);

  return limiterFactory({
    windowMs: config.windowMs,
    max: config.max,
    standardHeaders: true,
    legacyHeaders: false,
    store: rateLimitStore,
    passOnStoreError: true,
    validate: { ip: false },
    keyGenerator: getPathPaymentQuoteRateLimitKey,
    skip(req, res) {
      if (res && typeof res.once === "function" && !res.__quoteRateLimitObserved) {
        res.__quoteRateLimitObserved = true;
        res.once("finish", () => {
          if (res.__quoteRateLimitDecisionRecorded) return;
          res.__quoteRateLimitDecisionRecorded = true;
          const identityType = getIdentityType(req);
          const outcome = res.statusCode < 400 ? "allowed" : "errors";
          recordDecisionTelemetry(outcome, identityType);
          rateLimitRequestsTotal.inc({ endpoint: "path-payment-quote", type: identityType });

          if (cache && req.rateLimit) {
            const key = getPathPaymentQuoteRateLimitKey(req);
            void cache.setQuotaSnapshot(
              key,
              {
                limit: req.rateLimit.limit,
                remaining: req.rateLimit.remaining,
                blocked: false,
              },
              config.windowMs,
            );
          }
        });
      }
      return false;
    },
    requestWasSuccessful(req, res) {
      const identityType = getIdentityType(req);
      if (res && !res.__quoteRateLimitDecisionRecorded) {
        res.__quoteRateLimitDecisionRecorded = true;
        const outcome = res.statusCode < 400 ? "allowed" : "errors";
        recordDecisionTelemetry(outcome, identityType);
        rateLimitRequestsTotal.inc({ endpoint: "path-payment-quote", type: identityType });
      }
      const outcome = res.statusCode < 400 ? "allowed" : "errors";
      telemetry.recordDecision(outcome);
      rateLimitRequestsTotal.inc({
        endpoint: "path-payment-quote",
        type: getPathPaymentQuoteRateLimitIdentityType(req),
      });

      if (typeof req.rateLimit?.limit === "number") {
        res.set("X-RateLimit-Limit", String(req.rateLimit.limit));
      }
      if (typeof req.rateLimit?.remaining === "number") {
        res.set("X-RateLimit-Remaining", String(req.rateLimit.remaining));
      }
      if (
        req.rateLimit?.resetTime instanceof Date &&
        !Number.isNaN(req.rateLimit.resetTime.getTime())
      ) {
        res.set(
          "X-RateLimit-Reset",
          String(Math.floor(req.rateLimit.resetTime.getTime() / 1000)),
        );
      }

      return res.statusCode < 400;
    },
    handler(req, res) {
      const identityType = getIdentityType(req);
      if (res) res.__quoteRateLimitDecisionRecorded = true;
      recordDecisionTelemetry("blocked", identityType);
      rateLimitRequestsTotal.inc({ endpoint: "path-payment-quote", type: identityType });
      rateLimitExceededTotal.inc({ endpoint: "path-payment-quote", type: identityType });
      telemetry.recordDecision("blocked");
      rateLimitExceededTotal.inc({
        endpoint: "path-payment-quote",
        type: getPathPaymentQuoteRateLimitIdentityType(req),
      });

      const retryAfterSeconds = getRetryAfterSeconds(
        req.rateLimit?.resetTime,
        new Date(),
        config.windowMs,
      );

      if (cache) {
        const key = getPathPaymentQuoteRateLimitKey(req);
        void cache.setQuotaSnapshot(
          key,
          {
            limit: req.rateLimit?.limit ?? config.max,
            remaining: 0,
            blocked: true,
            retryAfterSeconds,
          },
          retryAfterSeconds * 1000,
        );
      }

      res.set("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ error: PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR });
    },
  });
}

export {
  PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR,
  DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX,
  DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS,
};
