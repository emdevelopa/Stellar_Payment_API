import { dashboardMetricsCacheHitTotal, dashboardMetricsCacheMissTotal, dashboardMetricsCacheOperationsTotal } from "./metrics.js";
import { logger } from "./logger.js";
import { RecoveryQueue } from "./recovery-queue.js";

// Coalesce misses only within the same Redis client and cache key.
const pendingLoads = new WeakMap();

/**
 * Redis-backed read-through cache for the Admin Dashboard Service metrics
 * endpoints (summary/revenue/volume). These are aggregate queries over the
 * full payments history for a merchant, so they're relatively expensive and
 * tolerate a short TTL of staleness far better than the payment-status cache
 * in lib/redis.js (which needs near-real-time freshness).
 */

/** TTL in seconds for Admin Dashboard Service metrics cache entries. */
export const DASHBOARD_METRICS_CACHE_TTL_SECONDS = Number.parseInt(
  process.env.DASHBOARD_METRICS_CACHE_TTL_SECONDS || "30",
  10,
);

const MAX_ENDPOINT_LENGTH = 64;
const MAX_MERCHANT_ID_LENGTH = 128;
const MAX_VARIANT_LENGTH = 128;
const MAX_CACHE_KEY_LENGTH = 256;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_DEPTH = 8;
const MAX_KEYS = 200;
const MAX_ARRAY_LENGTH = 5000;
const MAX_STRING_LENGTH = 8192;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9:_-]+$/;

export class DashboardMetricsValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = "DashboardMetricsValidationError";
    this.status = 400;
    this.code = "DASHBOARD_METRICS_INVALID_INPUT";
    this.field = field;
    this.retryable = false;
  }
}

function fail(field, message) {
  throw new DashboardMetricsValidationError(message, field);
}

function sanitizeString(value, field, maxLength, { allowEmpty = false, identifier = false } = {}) {
  if (typeof value !== "string") fail(field, `${field} must be a string`);
  let out = value.replace(UNSAFE_CONTROL_CHARS, "").trim();
  if (!allowEmpty && out.length === 0) fail(field, `${field} is required`);
  if (out.length > maxLength) fail(field, `${field} exceeds ${maxLength} characters`);
  if (identifier && out.length > 0 && !IDENTIFIER_PATTERN.test(out)) {
    fail(field, `${field} contains unsupported characters`);
  }
  return out;
}

function sanitizeValue(value, path = "data", depth = 0, seen = new WeakSet()) {
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) fail(path, `${path} exceeds ${MAX_STRING_LENGTH} characters`);
    return value.replace(UNSAFE_CONTROL_CHARS, "");
  }
  if (value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(path, `${path} must be a finite number`);
    return value;
  }
  if (typeof value === "boolean") return value;
  if (typeof value !== "object") {
    fail(path, `${path} has unsupported type ${typeof value}`);
  }
  if (seen.has(value)) fail(path, `${path} contains a circular reference`);
  if (depth >= MAX_DEPTH) fail(path, `${path} exceeds maximum nesting depth`);
  seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_LENGTH) fail(path, `${path} exceeds ${MAX_ARRAY_LENGTH} items`);
    return value.map((item, i) => sanitizeValue(item, `${path}[${i}]`, depth + 1, seen));
  }

  const keys = Object.keys(value);
  if (keys.length > MAX_KEYS) fail(path, `${path} exceeds ${MAX_KEYS} keys`);
  const out = Object.create(null);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const cleanKey = sanitizeString(key, `${path} key`, 128, { allowEmpty: false, identifier: false });
    out[cleanKey] = sanitizeValue(value[key], `${path}.${cleanKey}`, depth + 1, seen);
  }
  return out;
}

export function validateDashboardEndpoint(endpoint) {
  return sanitizeString(endpoint, "endpoint", MAX_ENDPOINT_LENGTH, { identifier: true });
}

export function validateMerchantId(merchantId) {
  return sanitizeString(merchantId, "merchantId", MAX_MERCHANT_ID_LENGTH, { identifier: true });
}

export function validateDashboardVariant(variant) {
  if (variant === undefined || variant === null || variant === "") return undefined;
  return sanitizeString(String(variant), "variant", MAX_VARIANT_LENGTH, { identifier: true });
}

export function validateDashboardCacheKey(key, { endpoint, merchantId, variant } = {}) {
  const cleanKey = sanitizeString(key, "key", MAX_CACHE_KEY_LENGTH, { identifier: false });
  if (!cleanKey.startsWith("dashboard:")) fail("key", "key must use dashboard namespace");
  if (endpoint) {
    const cleanEndpoint = validateDashboardEndpoint(endpoint);
    if (!cleanKey.includes(`:${cleanEndpoint}:`)) fail("key", "key does not match endpoint");
  }
  if (merchantId) {
    const cleanMerchant = validateMerchantId(merchantId);
    if (!cleanKey.includes(`:${cleanMerchant}`)) fail("key", "key does not match merchantId");
  }
  if (variant !== undefined && variant !== null && variant !== "") {
    const cleanVariant = validateDashboardVariant(variant);
    if (!cleanKey.endsWith(`:${cleanVariant}`)) fail("key", "key does not match variant");
  }
  return cleanKey;
}

export function sanitizeDashboardMetricsPayload(data) {
  const sanitized = sanitizeValue(data, "data");
  const serialized = JSON.stringify(sanitized);
  if (!serialized) fail("data", "data must be JSON-serializable");
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_PAYLOAD_BYTES) fail("data", `data exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  return sanitized;
}

function ensureRedisClient(client, operation) {
  if (!client || (typeof client.get !== "function" && operation === "get") || (typeof client.set !== "function" && operation === "set")) {
    const err = new Error(`Redis client missing ${operation}() for dashboard metrics cache`);
    err.code = "DASHBOARD_METRICS_CACHE_CLIENT_INVALID";
    err.retryable = false;
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withDashboardCacheRetry(fn, {
  attempts = 3,
  baseDelayMs = 25,
  maxDelayMs = 250,
  onRetry,
} = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (err?.retryable === false || attempt >= attempts) break;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      onRetry?.({ attempt, delay, err });
      if (delay > 0) await sleep(delay);
    }
  }
  throw lastErr;
}

export const dashboardMetricsCacheDeadLetterQueue = new RecoveryQueue({
  name: "dashboard-metrics-cache",
  maxCapacity: 500,
  maxAttempts: 5,
  baseDelayMs: 0,
  maxDelayMs: 30_000,
  logger,
});

export function _resetDashboardMetricsCacheForTests() {
  dashboardMetricsCacheDeadLetterQueue.clear();
  // pendingLoads is a WeakMap keyed by client; entries are removed on settle.
}

/**
 * Build a merchant-scoped cache key for a dashboard metrics endpoint.
 * Always includes merchantId so cached responses can never leak across
 * merchants; `variant` further scopes it (e.g. the requested volume range).
 */
export function dashboardMetricsCacheKey(endpoint, merchantId, variant) {
  const cleanEndpoint = validateDashboardEndpoint(endpoint);
  const cleanMerchant = validateMerchantId(merchantId);
  const cleanVariant = validateDashboardVariant(variant);
  return cleanVariant
    ? `dashboard:${cleanEndpoint}:${cleanMerchant}:${cleanVariant}`
    : `dashboard:${cleanEndpoint}:${cleanMerchant}`;
}

/**
 * Return the cached response for a dashboard metrics endpoint, or null on a
 * cache miss / Redis error. A cache failure must never block the request -
 * callers fall through to the DB on a null return.
 */
export async function getCachedDashboardMetrics(client, endpoint, key) {
  let cleanEndpoint;
  let cleanKey;
  try {
    cleanEndpoint = validateDashboardEndpoint(endpoint);
    cleanKey = validateDashboardCacheKey(key, { endpoint: cleanEndpoint });
    ensureRedisClient(client, "get");
  } catch (err) {
    dashboardMetricsCacheOperationsTotal.inc({ operation: "get", outcome: "error" });
    logger.warn({ err, endpoint, key }, "Invalid dashboard metrics cache get input");
    return null;
  }

  try {
    const raw = await withDashboardCacheRetry(() => client.get(cleanKey), {
      attempts: 2,
      baseDelayMs: 10,
      maxDelayMs: 50,
      onRetry: ({ attempt, err }) => logger.warn({ err, endpoint: cleanEndpoint, key: cleanKey, attempt }, "Retrying dashboard metrics cache get"),
    });
    if (!raw) {
      dashboardMetricsCacheOperationsTotal.inc({ operation: "get", outcome: "miss" });
      dashboardMetricsCacheMissTotal.inc({ endpoint: cleanEndpoint });
      return null;
    }
    const parsed = JSON.parse(raw);
    const value = sanitizeDashboardMetricsPayload(parsed);
    dashboardMetricsCacheHitTotal.inc({ endpoint: cleanEndpoint });
    dashboardMetricsCacheOperationsTotal.inc({ operation: "get", outcome: "hit" });
    return value;
  } catch (err) {
    dashboardMetricsCacheOperationsTotal.inc({ operation: "get", outcome: "error" });
    logger.error({ err, endpoint: cleanEndpoint, key: cleanKey }, "Redis GET error (dashboard metrics)");
    dashboardMetricsCacheMissTotal.inc({ endpoint: cleanEndpoint });
    return null;
  }
}

/** Store a dashboard metrics response with the standard cache TTL. */
export async function setCachedDashboardMetrics(client, key, data, { endpoint, merchantId, variant, enqueueOnFailure = true, throwOnError = false } = {}) {
  let cleanKey;
  let cleanEndpoint;
  let payload;
  try {
    cleanEndpoint = endpoint ? validateDashboardEndpoint(endpoint) : undefined;
    cleanKey = validateDashboardCacheKey(key, { endpoint: cleanEndpoint, merchantId, variant });
    ensureRedisClient(client, "set");
    payload = sanitizeDashboardMetricsPayload(data);
  } catch (err) {
    dashboardMetricsCacheOperationsTotal.inc({ operation: "set", outcome: "error" });
    logger.warn({ err, key, endpoint }, "Rejected invalid dashboard metrics cache payload");
    if (throwOnError) throw err;
    return false;
  }

  try {
    await withDashboardCacheRetry(
      () => client.set(cleanKey, JSON.stringify(payload), { EX: DASHBOARD_METRICS_CACHE_TTL_SECONDS }),
      {
        attempts: 3,
        baseDelayMs: 20,
        maxDelayMs: 200,
        onRetry: ({ attempt, err }) => logger.warn({ err, key: cleanKey, attempt }, "Retrying dashboard metrics cache set"),
      },
    );
    dashboardMetricsCacheOperationsTotal.inc({ operation: "set", outcome: "success" });
    return true;
  } catch (err) {
    dashboardMetricsCacheOperationsTotal.inc({ operation: "set", outcome: "error" });
    logger.error({ err, key: cleanKey }, "Redis SET error (dashboard metrics)");
    if (enqueueOnFailure) {
      dashboardMetricsCacheDeadLetterQueue.enqueue(
        cleanKey,
        { key: cleanKey, data: payload, endpoint: cleanEndpoint || null, merchantId: merchantId || null, variant: variant || null },
        err,
      );
    }
    if (throwOnError) throw err;
    return false;
  }
}

/**
 * Read-through cache: return the cached value for `key` if present,
 * otherwise call `loader`, cache its result, and return it. `loader`
 * failures propagate to the caller uncached.
 */
export async function readThroughDashboardCache(client, endpoint, key, loader, options = {}) {
  const cleanEndpoint = validateDashboardEndpoint(endpoint);
  const cleanKey = validateDashboardCacheKey(key, { endpoint: cleanEndpoint, merchantId: options.merchantId, variant: options.variant });
  if (typeof loader !== "function") fail("loader", "loader must be a function");

  const cached = await getCachedDashboardMetrics(client, cleanEndpoint, cleanKey);
  if (cached !== null) {
    return cached;
  }
  let pending = pendingLoads.get(client);
  if (!pending) {
    pending = new Map();
    pendingLoads.set(client, pending);
  }
  if (!pending.has(cleanKey)) {
    const load = (async () => {
      const fresh = await withDashboardCacheRetry(() => loader(), {
        attempts: options.loaderAttempts ?? 2,
        baseDelayMs: options.loaderBaseDelayMs ?? 25,
        maxDelayMs: options.loaderMaxDelayMs ?? 200,
        onRetry: ({ attempt, err }) => logger.warn({ err, endpoint: cleanEndpoint, key: cleanKey, attempt }, "Retrying dashboard metrics loader"),
      });
      const sanitized = sanitizeDashboardMetricsPayload(fresh);
      await setCachedDashboardMetrics(client, cleanKey, sanitized, {
        endpoint: cleanEndpoint,
        merchantId: options.merchantId,
        variant: options.variant,
        enqueueOnFailure: options.enqueueOnFailure ?? true,
        throwOnError: false,
      });
      return sanitized;
    })();
    pending.set(cleanKey, load);
    load.finally(() => pending.delete(cleanKey)).catch(() => {});
  }
  return pending.get(cleanKey);
}

export async function recoverDashboardMetricsCache(client, { maxBatch = 10 } = {}) {
  ensureRedisClient(client, "set");
  return dashboardMetricsCacheDeadLetterQueue.recover(async (entry) => {
    const { key, data, endpoint, merchantId, variant } = entry.payload || {};
    if (!key || typeof key !== "string" || !key.startsWith("dashboard:")) {
      const err = new Error("Dead-letter entry has an invalid cache key");
      err.retryable = false;
      throw err;
    }
    await setCachedDashboardMetrics(client, key, data, {
      endpoint: endpoint || undefined,
      merchantId: merchantId || undefined,
      variant: variant || undefined,
      enqueueOnFailure: false,
    });
  }, { maxBatch });
}
