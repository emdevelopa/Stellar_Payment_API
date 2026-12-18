import { createHash } from "node:crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import {
  createAtomicRateLimitStore,
  createRateLimitTelemetry,
  createRedisRateLimitStore,
} from "./rate-limit-distributed.js";
import { rateLimitExceededTotal, rateLimitRequestsTotal } from "./metrics.js";

const DEFAULT_CREATE_PAYMENT_RATE_LIMIT_MAX = 50;
const DEFAULT_CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const CREATE_PAYMENT_RATE_LIMIT_ERROR =
  "Too many create payment requests, please try again later.";
export const CREATE_PAYMENT_RATE_LIMIT_REDIS_PREFIX = "rl:create-payment:";

const telemetry = createRateLimitTelemetry("create-payment");

/** Expose throughput and decision counters for health checks and tests. */
export function getCreatePaymentRateLimitTelemetry(now) {
  return telemetry.snapshot(now);
}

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

export function getCreatePaymentRateLimitConfig(env = process.env) {
  return {
    max: parsePositiveInteger(
      env.CREATE_PAYMENT_RATE_LIMIT_MAX,
      DEFAULT_CREATE_PAYMENT_RATE_LIMIT_MAX
    ),
    windowMs: parsePositiveInteger(
      env.CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS,
      DEFAULT_CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS
    ),
  };
}

export function getCreatePaymentRateLimitKey(req) {
  const headerKey = req.get?.("x-api-key");
  const apiKey = typeof headerKey === "string" ? headerKey.trim() : "";

  if (apiKey) {
    return createHash("sha256").update(apiKey).digest("hex");
  }

  if (req.merchant?.id) {
    return `merchant:${req.merchant.id}`;
  }

  return ipKeyGenerator(req.ip ?? req.socket?.remoteAddress ?? "unknown-ip");
}

export function getCreatePaymentRateLimitIdentityType(req) {
  const headerKey = req?.get?.("x-api-key");
  if (typeof headerKey === "string" && headerKey.trim()) return "api_key";
  if (req?.merchant?.id) return "merchant";
  return "ip";
}

export function getRetryAfterSeconds(resetTime, now = new Date(), windowMs = DEFAULT_CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS) {
  if (!(resetTime instanceof Date) || Number.isNaN(resetTime.getTime())) {
    return Math.max(1, Math.ceil(windowMs / 1000));
  }

  const remainingMs = resetTime.getTime() - now.getTime();
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

export function createCreatePaymentRateLimit({
  env = process.env,
  limiterFactory = rateLimit,
  redisClient,
  store,
  StoreClass,
} = {}) {
  const config = getCreatePaymentRateLimitConfig(env);
  const distributedStore = store ?? createRedisRateLimitStore({
    redisClient,
    prefix: CREATE_PAYMENT_RATE_LIMIT_REDIS_PREFIX,
    StoreClass,
  });
  const rateLimitStore = createAtomicRateLimitStore(distributedStore, {
    onOperation: telemetry.recordStoreOperation,
  });

  return limiterFactory({
    windowMs: config.windowMs,
    max: config.max,
    standardHeaders: true,
    legacyHeaders: false,
    store: rateLimitStore,
    passOnStoreError: true,
    validate: { ip: false },
    keyGenerator: getCreatePaymentRateLimitKey,
    requestWasSuccessful(req, res) {
      const outcome = res.statusCode < 400 ? "allowed" : "errors";
      telemetry.recordDecision(outcome);
      rateLimitRequestsTotal.inc({ endpoint: "create-payment", type: getCreatePaymentRateLimitIdentityType(req) });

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
      rateLimitExceededTotal.inc({ endpoint: "create-payment", type: getCreatePaymentRateLimitIdentityType(req) });

      const retryAfterSeconds = getRetryAfterSeconds(
        req.rateLimit?.resetTime,
        new Date(),
        config.windowMs
      );

      res.set("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ error: CREATE_PAYMENT_RATE_LIMIT_ERROR });
    },
  });
}

export {
  CREATE_PAYMENT_RATE_LIMIT_ERROR,
  DEFAULT_CREATE_PAYMENT_RATE_LIMIT_MAX,
  DEFAULT_CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS,
};
