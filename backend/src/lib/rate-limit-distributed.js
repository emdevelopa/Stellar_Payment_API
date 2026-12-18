/**
 * Shared distributed store helpers for the payment creation and path payment
 * quote rate limiters.
 *
 * Concurrency model
 * -----------------
 *  - `rate-limit-redis` performs each counter increment inside a Lua script,
 *    so increments from all Node.js pods are atomic in Redis.
 *  - `createAtomicRateLimitStore` additionally serialises async operations for
 *    the same key inside the current process. This prevents a custom or
 *    fallback store from interleaving read/modify/write operations when
 *    several requests for one identity arrive at the same time.
 *  - Every store operation is timed and counted so throughput can be derived
 *    with Prometheus `rate()` and inspected via `snapshot()`.
 */

import { createHash, randomUUID } from "node:crypto";
import { RedisStore } from "rate-limit-redis";
import { logger as defaultLogger } from "./logger.js";
import {
  rateLimitDeadLetterOperationsTotal,
  rateLimitDecisionTotal,
  rateLimitDeadLetterDepth,
  rateLimitStoreDurationSeconds,
  rateLimitStoreOperationsTotal,
  rateLimitThroughputRps,
} from "./metrics.js";

const DEFAULT_TELEMETRY_WINDOW_MS = 60 * 1000;

/** True when a client can issue raw Redis commands through node-redis v4. */
export function isRedisClientUsable(client) {
  return Boolean(
    client &&
      client.isOpen !== false &&
      typeof client.sendCommand === "function"
  );
}

/**
 * Build a namespaced `rate-limit-redis` store from a connected Redis client.
 * Returns undefined when Redis is unavailable so the caller can fall back to
 * express-rate-limit's in-memory store.
 */
export function createRedisRateLimitStore({
  redisClient,
  prefix,
  StoreClass = RedisStore,
  logger = defaultLogger,
} = {}) {
  if (!isRedisClientUsable(redisClient)) return undefined;

  try {
    return new StoreClass({
      sendCommand: (...args) => redisClient.sendCommand(args),
      prefix,
    });
  } catch (err) {
    logger.warn?.(
      { err, prefix },
      "RateLimit: failed to create Redis store, using in-memory store"
    );
    return undefined;
  }
}

/**
 * Wrap a store so operations on the same key never overlap in this process.
 * Calls are queued rather than deduplicated: two concurrent requests still
 * apply two increments, in a deterministic order.
 */
export function createAtomicRateLimitStore(store, { onOperation } = {}) {
  if (!store) return undefined;

  const queues = new Map();
  const wrapped = { ...store };

  const serialize = (operation, invoke) => async (key, ...args) => {
    const previous = queues.get(key) ?? Promise.resolve();
    const startedAt = Date.now();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          const result = await invoke(store, key, ...args);
          onOperation?.(operation, Date.now() - startedAt, undefined, key);
          return result;
        } catch (err) {
          onOperation?.(operation, Date.now() - startedAt, err, key);
          throw err;
        }
      });

    queues.set(key, run);
    try {
      return await run;
    } finally {
      if (queues.get(key) === run) queues.delete(key);
    }
  };

  wrapped.init = (options) => {
    store.init?.(options);
    wrapped.windowMs = options?.windowMs ?? store.windowMs;
  };
  wrapped.get = serialize("get", (target, key) => target.get(key));
  wrapped.increment = serialize("increment", (target, key) => target.increment(key));
  wrapped.decrement = serialize("decrement", (target, key) => target.decrement(key));
  wrapped.resetKey = serialize("reset_key", (target, key) => target.resetKey(key));
  wrapped.resetAll = serialize("reset_all", (target) => target.resetAll());
  wrapped.shutdown = () => store.shutdown?.();

  return wrapped;
}

/**
 * Create a small telemetry recorder for one limiter. Counters are exported to
 * Prometheus; `snapshot()` exposes the same numbers plus a locally computed
 * requests-per-second figure for tests and diagnostics endpoints.
 */
export function createRateLimitTelemetry(limiter, { windowMs = DEFAULT_TELEMETRY_WINDOW_MS } = {}) {
  const window = Number.isFinite(windowMs) && windowMs > 0
    ? Math.trunc(windowMs)
    : DEFAULT_TELEMETRY_WINDOW_MS;
  /** @type {number[]} */
  const decisions = [];
  const counts = { allowed: 0, blocked: 0, errors: 0 };

  function observeThroughput(now = Date.now()) {
    const cutoff = now - window;
    while (decisions.length > 0 && decisions[0] <= cutoff) decisions.shift();
    const rps = Number((decisions.length / (window / 1000)).toFixed(3));
    rateLimitThroughputRps.set({ limiter }, rps);
    return rps;
  }

  return {
    recordDecision(outcome, now = Date.now()) {
      const normalized = Object.hasOwn(counts, outcome) ? outcome : "errors";
      counts[normalized] += 1;
      decisions.push(now);
      rateLimitDecisionTotal.inc({ limiter, outcome: normalized });
      return observeThroughput(now);
    },
    recordStoreOperation(operation, durationMs, error) {
      const result = error ? "error" : "success";
      rateLimitStoreOperationsTotal.inc({ limiter, operation, result });
      rateLimitStoreDurationSeconds.observe(
        { limiter, operation },
        Math.max(0, durationMs) / 1000
      );
      if (error) counts.errors += 1;
    },
    recordDeadLetterOperation(action, result, depth) {
      rateLimitDeadLetterOperationsTotal.inc({ limiter, action, result });
      if (typeof depth === "number") {
        rateLimitDeadLetterDepth.set({ limiter }, depth);
      }
    },
    observeThroughput,
    snapshot(now = Date.now()) {
      const throughputRps = observeThroughput(now);
      return {
        limiter,
        windowMs: window,
        throughputRps,
        sampledDecisions: decisions.length,
        ...counts,
      };
    },
    reset() {
      decisions.length = 0;
      counts.allowed = 0;
      counts.blocked = 0;
      counts.errors = 0;
    },
  };
}

/** Stable, non-reversible identifier for a dead-lettered limiter key. */
export function hashRateLimitKey(key) {
  return createHash("sha256").update(String(key)).digest("hex");
}

/** Unique token used as the idempotency marker for a replay attempt. */
export function createReplayId() {
  return randomUUID();
}
