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
export const PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_PREFIX = "rl:path-payment-quote:dlq:";

const DEFAULT_DLQ_MAX_CAPACITY = 500;
const DEFAULT_DLQ_MAX_ATTEMPTS = 5;
const DEFAULT_DLQ_BASE_DELAY_MS = 1000;
const DEFAULT_DLQ_MAX_DELAY_MS = 60000;
const DEFAULT_DLQ_RECOVERY_INTERVAL_MS = 10000;

const telemetry = createRateLimitTelemetry("path-payment-quote");

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  const parsedValue = Number.parseInt(String(value), 10);

  if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
    return fallback;
  }

  return parsedValue;
}

export function getPathPaymentQuoteRateLimitConfig(env = process.env) {
  return {
    max: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX,
      DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX
    ),
    windowMs: parsePositiveInteger(
      env.PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS,
      DEFAULT_PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS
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
  const paymentId =
    typeof req?.params?.id === "string" && req.params.id.length > 0
      ? req.params.id
      : "unknown-payment";

  const apiKey = req.get?.("x-api-key")?.trim();
  if (apiKey) {
    const hashedKey = createHash("sha256").update(apiKey).digest("hex");
    return `${paymentId}:api:${hashedKey}`;
  }

  if (req.merchant?.id) {
    return `${paymentId}:merchant:${req.merchant.id}`;
  }

  return `${paymentId}:ip:${ipKeyGenerator(req.ip ?? req.socket?.remoteAddress ?? "unknown-ip")}`;
}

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

  const remainingMs = resetTime.getTime() - now.getTime();
  return Math.max(1, Math.ceil(remainingMs / 1000));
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
    requestWasSuccessful(req, res) {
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
          String(Math.floor(req.rateLimit.resetTime.getTime() / 1000))
        );
      }

      return res.statusCode < 400;
    },
    handler(req, res) {
      telemetry.recordDecision("blocked");
      rateLimitExceededTotal.inc({
        endpoint: "path-payment-quote",
        type: getPathPaymentQuoteRateLimitIdentityType(req),
      });

      const retryAfterSeconds = getRetryAfterSeconds(
        req.rateLimit?.resetTime,
        new Date(),
        config.windowMs
      );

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
