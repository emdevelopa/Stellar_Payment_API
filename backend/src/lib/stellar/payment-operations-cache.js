/**
 * payment-operations-cache.js
 *
 * Distributed Redis cache and throughput telemetry for Stellar Native &
 * Asset Payment Operations (#1760).
 *
 * Caching strategy
 * ----------------
 *   - `findMatchingPayment` results are cached by a composite key derived
 *     from (recipient, assetCode, assetIssuer, amount, memo, memoType).
 *     A "not-found" result is never cached: unconfirmed payments must keep
 *     polling until they appear.
 *   - `findAnyRecentPayment` results are cached with a shorter TTL because
 *     "any recent payment" is used for over/under-pay detection and must
 *     stay fresh.
 *   - Positive hits have a 10-second TTL. The Stellar network produces a new
 *     ledger every ~5 seconds; 10 s is long enough to absorb a burst of
 *     identical lookups without serving stale data for more than two ledgers.
 *   - Keys are `payment-ops:v1:<namespace>:<sha256(canonicalInput)>` so user-
 *     supplied values cannot inject key separators or create oversized keys.
 *
 * Telemetry
 * ---------
 *   - operation counter  — labels: operation, result (hit|miss|error)
 *   - latency histogram  — labels: operation (cached and uncached path)
 *   - cache size gauge   — approximate in-memory LRU size (fallback path)
 *
 * Fault tolerance
 * ---------------
 *   - Every Redis call is wrapped in try/catch. A Redis error degrades to a
 *     cache miss and is counted; it never fails the payment lookup.
 *   - An in-process LRU (bounded, TTL-aware) is used when Redis is unavailable
 *     so a Redis outage does not remove caching entirely.
 */

import { createHash } from "node:crypto";
import { connectRedisClient } from "../redis.js";
import { logger as defaultLogger } from "../logger.js";

// ── TTLs ──────────────────────────────────────────────────────────────────────

/** Seconds a confirmed payment-match result stays in the cache. */
export const MATCH_CACHE_TTL_SECONDS = 10;

/** Shorter TTL for the "any recent payment" result (over/under-pay detection). */
export const ANY_RECENT_CACHE_TTL_SECONDS = 5;

// ── Bounded in-process LRU (Redis fallback) ───────────────────────────────────

const LRU_MAX_ENTRIES = 512;

/**
 * Minimal TTL-aware LRU used when Redis is unavailable.
 * Entries are evicted on access (if expired) and on insert when capacity is
 * reached (oldest first). No background timers — no leaks.
 */
export class PaymentOpsLru {
  constructor(maxEntries = LRU_MAX_ENTRIES) {
    this._max = maxEntries;
    this._map = new Map(); // key → { value, expiresAt }
  }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this._map.delete(key);
      return null;
    }
    // Refresh insertion order (LRU touch)
    this._map.delete(key);
    this._map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlSeconds) {
    if (this._map.has(key)) this._map.delete(key);
    while (this._map.size >= this._max) {
      // Delete the oldest entry (first in insertion order)
      this._map.delete(this._map.keys().next().value);
    }
    this._map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1_000 });
  }

  del(key) {
    this._map.delete(key);
  }

  get size() {
    return this._map.size;
  }
}

// Module-level LRU shared across all PaymentOpsCache instances in the same process.
const sharedLru = new PaymentOpsLru();

// ── Key derivation ────────────────────────────────────────────────────────────

/**
 * Build a Redis-safe cache key for a payment lookup.
 *
 * The input object is serialised in a stable (sorted) way and hashed so the
 * key length is constant regardless of memo size or key count.
 */
export function buildPaymentOpsCacheKey(namespace, params) {
  const stable = Object.keys(params)
    .sort()
    .map((k) => `${k}=${String(params[k] ?? "")}`)
    .join(";");
  const hash = createHash("sha256").update(stable).digest("hex").slice(0, 32);
  return `payment-ops:v1:${namespace}:${hash}`;
}

// ── Telemetry ─────────────────────────────────────────────────────────────────

/**
 * Create the prom-client metrics used by PaymentOpsCache.
 * Separated so tests can supply their own registry.
 */
export function createPaymentOpsMetrics(register) {
  // Late-require to avoid circular imports when prom-client is not in scope.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const promClient = require("prom-client");

  const operations = new promClient.Counter({
    name: "payment_ops_cache_operations_total",
    help: "Payment-ops cache operations (hit / miss / error) by operation type",
    labelNames: ["operation", "result"],
    registers: register ? [register] : [],
  });

  const latencyMs = new promClient.Histogram({
    name: "payment_ops_latency_ms",
    help: "End-to-end latency of payment-ops lookups in milliseconds",
    labelNames: ["operation", "path"],
    buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500],
    registers: register ? [register] : [],
  });

  const lruSize = new promClient.Gauge({
    name: "payment_ops_lru_size",
    help: "Approximate size of the in-process LRU fallback cache",
    registers: register ? [register] : [],
  });

  return { operations, latencyMs, lruSize };
}

// ── Main cache class ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} PaymentOpsCacheOptions
 * @property {() => Promise<import("redis").RedisClientType>} [getRedis]
 * @property {import("../logger.js").Logger}                  [logger]
 * @property {{ operations, latencyMs, lruSize }}             [metrics]
 * @property {PaymentOpsLru}                                   [lru]
 * @property {number}                                          [matchTtl]
 * @property {number}                                          [anyRecentTtl]
 */

export class PaymentOpsCache {
  /**
   * @param {PaymentOpsCacheOptions} [options]
   */
  constructor({
    getRedis = () => connectRedisClient(),
    logger = defaultLogger,
    metrics = null,
    lru = sharedLru,
    matchTtl = MATCH_CACHE_TTL_SECONDS,
    anyRecentTtl = ANY_RECENT_CACHE_TTL_SECONDS,
  } = {}) {
    this._getRedis = getRedis;
    this._logger = logger;
    this._metrics = metrics;
    this._lru = lru;
    this._matchTtl = matchTtl;
    this._anyRecentTtl = anyRecentTtl;
  }

  // ── internal helpers ────────────────────────────────────────────────────────

  _count(operation, result) {
    try {
      this._metrics?.operations?.inc({ operation, result });
    } catch {}
  }

  _observe(operation, path, startMs) {
    try {
      this._metrics?.latencyMs?.observe({ operation, path }, Date.now() - startMs);
    } catch {}
  }

  _syncLruGauge() {
    try {
      this._metrics?.lruSize?.set(this._lru.size);
    } catch {}
  }

  async _redisGet(key) {
    try {
      const redis = await this._getRedis();
      const raw = await redis.get(key);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      this._logger.warn({ err: err.message }, "payment-ops: Redis GET failed, using LRU");
      this._count("redis_get", "error");
      return null;
    }
  }

  async _redisSet(key, value, ttlSeconds) {
    try {
      const redis = await this._getRedis();
      await redis.set(key, JSON.stringify(value), { EX: ttlSeconds });
    } catch (err) {
      this._logger.warn({ err: err.message }, "payment-ops: Redis SET failed, writing to LRU only");
    }
  }

  // ── public API ──────────────────────────────────────────────────────────────

  /**
   * Look up a matching-payment result from the cache.
   * Returns the cached value or null on a miss.
   */
  async getMatch(params) {
    const key = buildPaymentOpsCacheKey("match", params);
    // Redis first, LRU fallback
    const redisValue = await this._redisGet(key);
    if (redisValue !== null) {
      this._count("find_matching_payment", "hit");
      return redisValue;
    }
    const lruValue = this._lru.get(key);
    if (lruValue !== null) {
      this._count("find_matching_payment", "hit");
      return lruValue;
    }
    this._count("find_matching_payment", "miss");
    return null;
  }

  /**
   * Store a confirmed matching-payment result.
   * "Not found" (null) results are never stored.
   */
  async setMatch(params, value) {
    if (value === null || value === undefined) return;
    const key = buildPaymentOpsCacheKey("match", params);
    this._lru.set(key, value, this._matchTtl);
    this._syncLruGauge();
    await this._redisSet(key, value, this._matchTtl);
  }

  /**
   * Look up an any-recent-payment result from the cache.
   */
  async getAnyRecent(params) {
    const key = buildPaymentOpsCacheKey("any-recent", params);
    const redisValue = await this._redisGet(key);
    if (redisValue !== null) {
      this._count("find_any_recent_payment", "hit");
      return redisValue;
    }
    const lruValue = this._lru.get(key);
    if (lruValue !== null) {
      this._count("find_any_recent_payment", "hit");
      return lruValue;
    }
    this._count("find_any_recent_payment", "miss");
    return null;
  }

  /**
   * Store a recent-payment result.
   * "Not found" (null) results are never stored.
   */
  async setAnyRecent(params, value) {
    if (value === null || value === undefined) return;
    const key = buildPaymentOpsCacheKey("any-recent", params);
    this._lru.set(key, value, this._anyRecentTtl);
    this._syncLruGauge();
    await this._redisSet(key, value, this._anyRecentTtl);
  }

  /**
   * Record the latency and outcome of a payment-ops lookup.
   * Call once per findMatchingPayment / findAnyRecentPayment invocation.
   *
   * @param {"find_matching_payment"|"find_any_recent_payment"} operation
   * @param {"cached"|"uncached"} path
   * @param {number} startMs  Date.now() value at the start of the call
   * @param {"found"|"not_found"|"error"} result
   */
  recordThroughput(operation, path, startMs, result) {
    this._observe(operation, path, startMs);
    this._count(`${operation}_throughput`, result);
  }
}
