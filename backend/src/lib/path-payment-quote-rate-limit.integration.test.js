import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "./metrics.js";
import {
  PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR,
  PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX,
  PathPaymentQuoteRateLimitCache,
  createPathPaymentQuoteRateLimit,
  createPathPaymentQuoteRedisStore,
  createPathPaymentQuoteSanitizationMiddleware,
  getPathPaymentQuoteRateLimitConfig,
  getPathPaymentQuoteRateLimitKey,
  getPathPaymentQuoteRateLimitTelemetry,
  getRetryAfterSeconds,
  resetPathPaymentQuoteRateLimitForTests,
  sanitizeRateLimitSegment,
  validatePathPaymentQuoteRateLimitInput,
} from "./path-payment-quote-rate-limit.js";

function createSharedRedisStoreClass() {
  const buckets = new Map();
  return class SharedTestStore {
    constructor({ sendCommand, prefix }) {
      this.sendCommand = sendCommand;
      this.prefix = prefix;
    }

    async increment(key) {
      await this.sendCommand("INCR", `${this.prefix}${key}`);
      const fullKey = `${this.prefix}${key}`;
      const next = (buckets.get(fullKey) ?? 0) + 1;
      buckets.set(fullKey, next);
      return {
        totalHits: next,
        resetTime: new Date(Date.now() + 60_000),
      };
    }

    async decrement(key) {
      const fullKey = `${this.prefix}${key}`;
      const cur = buckets.get(fullKey) ?? 0;
      if (cur > 0) buckets.set(fullKey, cur - 1);
    }

    async resetKey(key) {
      buckets.delete(`${this.prefix}${key}`);
    }
  };
}

function buildQuoteApp(limiterOptions = {}) {
  const app = express();
  const sanitize = createPathPaymentQuoteSanitizationMiddleware();
  const limiter = createPathPaymentQuoteRateLimit(limiterOptions);
  app.get("/api/path-payment-quote/:id", sanitize, limiter, (req, res) => {
    if (req.query.fail === "1") {
      return res.status(502).json({ error: "Horizon unavailable" });
    }
    return res.status(200).json({ ok: true, id: req.params.id });
  });
  return app;
}

describe("Path Payment Quote Rate Limiter — validation, caching, telemetry & integration (#1714, #1715, #1718)", () => {
  beforeEach(() => {
    resetPathPaymentQuoteRateLimitForTests();
  });

  describe("input validation and sanitization (#1714)", () => {
    it("strips Redis wildcards/delimiters and handles null/malformed request objects", () => {
      expect(sanitizeRateLimitSegment("pay:123*? [abc]")).toEqual({
        valid: true,
        value: "pay_123____abc_",
      });
      expect(sanitizeRateLimitSegment("pay\u0000id").valid).toBe(false);
      expect(sanitizeRateLimitSegment("x".repeat(200), { maxLength: 128 }).valid).toBe(false);

      expect(getPathPaymentQuoteRateLimitKey(null)).toBe("unknown-payment:ip:unknown-ip");
      const reqWithArrayHeader = {
        params: { id: "pay:1" },
        headers: { "x-api-key": ["key-one", "key-two"] },
        ip: "127.0.0.1",
      };
      expect(getPathPaymentQuoteRateLimitKey(reqWithArrayHeader)).toMatch(/^pay_1:api:[a-f0-9]{64}$/);
    });

    it("rejects control chars / oversized headers at middleware boundary with 400", async () => {
      const app = buildQuoteApp({ env: { PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "5" } });

      // URL-encoded null byte in :id decodes to control char in req.params.id
      const badParamRes = await request(app)
        .get("/api/path-payment-quote/pay%00id")
        .set("x-api-key", "valid-key");
      expect(badParamRes.status).toBe(400);
      expect(badParamRes.body.details).toContain("payment_id:control_chars");

      const oversizedKeyRes = await request(app)
        .get("/api/path-payment-quote/pay-1")
        .set("x-api-key", "k".repeat(5000));
      expect(oversizedKeyRes.status).toBe(400);
      expect(oversizedKeyRes.body.details).toContain("api_key_too_long");

      // Direct middleware check for control character in header
      const mw = createPathPaymentQuoteSanitizationMiddleware();
      const mockRes = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();
      mw({ params: { id: "pay-1" }, headers: { "x-api-key": "bad\u0007key" }, ip: "127.0.0.1" }, mockRes, next);
      expect(next).not.toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(400);

      expect(getPathPaymentQuoteRateLimitTelemetry().validationFailures).toBe(3);
    });

    it("safely validates env bounds and invalid dates", () => {
      expect(
        getPathPaymentQuoteRateLimitConfig({
          PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "999999999",
          PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS: "-50",
        }),
      ).toEqual({ max: 20, windowMs: 60_000 });
      expect(getPathPaymentQuoteRateLimitConfig(null)).toEqual({ max: 20, windowMs: 60_000 });

      const badNow = new Date("invalid");
      expect(getRetryAfterSeconds(undefined, badNow, 30_000)).toBe(30);
    });

    it("validates IPv6 zone suffixes safely", () => {
      const out = validatePathPaymentQuoteRateLimitInput({
        params: { id: "pay-ipv6" },
        ip: "fe80::1%eth0",
      });
      expect(out.valid).toBe(true);
      expect(out.sanitized.key).toContain("pay-ipv6:ip:");
    });
  });

  describe("Express end-to-end integration & burst enforcement (#1718)", () => {
    it("enforces quota under concurrent bursts, sets headers, and isolates per key", async () => {
      const app = buildQuoteApp({
        env: { PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "3", PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS: "60000" },
      });

      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app).get("/api/path-payment-quote/pay-burst").set("x-api-key", "merchant-a"),
        ),
      );
      const ok = burst.filter((r) => r.status === 200);
      const limited = burst.filter((r) => r.status === 429);
      expect(ok).toHaveLength(3);
      expect(limited).toHaveLength(2);
      expect(limited[0].body).toEqual({ error: PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR });
      expect(Number(limited[0].headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expect(ok[0].headers["ratelimit-limit"]).toBe("3");

      // Different payment id or different API key has an independent quota.
      await request(app)
        .get("/api/path-payment-quote/pay-other")
        .set("x-api-key", "merchant-a")
        .expect(200);
      await request(app)
        .get("/api/path-payment-quote/pay-burst")
        .set("x-api-key", "merchant-b")
        .expect(200);

      const telemetry = getPathPaymentQuoteRateLimitTelemetry();
      expect(telemetry.allowed).toBe(5);
      expect(telemetry.blocked).toBe(2);
      expect(telemetry.throughputRps).toBeGreaterThan(0);
    });

    it("tracks downstream error responses without losing telemetry", async () => {
      const app = buildQuoteApp({ env: { PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "5" } });
      await request(app)
        .get("/api/path-payment-quote/pay-err?fail=1")
        .set("x-api-key", "merchant-err")
        .expect(502);

      const telemetry = getPathPaymentQuoteRateLimitTelemetry();
      expect(telemetry.errors).toBe(1);
      expect(telemetry.requestsTotal).toBe(1);
    });
  });

  describe("distributed Redis store, caching, and failure recovery (#1715, #1718)", () => {
    it("shares quota across two independent app instances via Redis store and records metrics", async () => {
      const SharedStore = createSharedRedisStoreClass();
      const redisClient = {
        isOpen: true,
        kv: new Map(),
        sendCommand: vi.fn(async () => "OK"),
        get: vi.fn(async (k) => redisClient.kv.get(k) ?? null),
        set: vi.fn(async (k, v) => {
          redisClient.kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k) => (redisClient.kv.delete(k) ? 1 : 0)),
      };

      const appA = buildQuoteApp({
        env: { PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "2" },
        redisClient,
        StoreClass: SharedStore,
      });
      const appB = buildQuoteApp({
        env: { PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "2" },
        redisClient,
        StoreClass: SharedStore,
      });

      await request(appA).get("/api/path-payment-quote/pay-shared").set("x-api-key", "k1").expect(200);
      await request(appB).get("/api/path-payment-quote/pay-shared").set("x-api-key", "k1").expect(200);
      await request(appA).get("/api/path-payment-quote/pay-shared").set("x-api-key", "k1").expect(429);

      const telemetry = getPathPaymentQuoteRateLimitTelemetry();
      expect(telemetry.storeOperations).toBe(3);
      expect(telemetry.storeErrors).toBe(0);
      expect(redisClient.sendCommand).toHaveBeenCalledWith([
        "INCR",
        expect.stringContaining(PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX),
      ]);

      const metricsText = await register.metrics();
      expect(metricsText).toContain("path_payment_quote_rate_limit_decisions_total");
      expect(metricsText).toContain("path_payment_quote_rate_limit_throughput_rps");
      expect(metricsText).toContain("path_payment_quote_rate_limit_store_duration_seconds");
    });

    it("fails open when Redis store throws during increment and records storeErrors", async () => {
      class FailingStore {
        constructor({ sendCommand }) {
          this.sendCommand = sendCommand;
        }
        async increment() {
          await this.sendCommand("INCR", "x");
        }
        async decrement() {}
        async resetKey() {}
      }

      const redisClient = {
        isOpen: true,
        sendCommand: vi.fn(async () => {
          throw new Error("ECONNRESET");
        }),
      };

      const app = buildQuoteApp({
        env: { PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "1" },
        redisClient,
        StoreClass: FailingStore,
      });

      // passOnStoreError: true allows request to proceed even when Redis throws.
      await request(app).get("/api/path-payment-quote/pay-failopen").set("x-api-key", "k1").expect(200);
      await request(app).get("/api/path-payment-quote/pay-failopen").set("x-api-key", "k1").expect(200);

      const telemetry = getPathPaymentQuoteRateLimitTelemetry();
      expect(telemetry.storeErrors).toBe(2);
      expect(telemetry.allowed).toBe(2);
    });

    it("skips creating Redis store when client is closed/missing", () => {
      expect(createPathPaymentQuoteRedisStore({ redisClient: null })).toBeUndefined();
      expect(createPathPaymentQuoteRedisStore({ redisClient: { isOpen: false, sendCommand: vi.fn() } })).toBeUndefined();
    });

    it("caches quota snapshots across L1/Redis and tolerates Redis cache failures", async () => {
      const kv = new Map();
      const redis = {
        isOpen: true,
        get: vi.fn(async (k) => kv.get(k) ?? null),
        set: vi.fn(async (k, v) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k) => (kv.delete(k) ? 1 : 0)),
      };

      const cache = new PathPaymentQuoteRateLimitCache({ redisClient: redis });
      await cache.setQuotaSnapshot("pay-1:api:abc", { limit: 20, remaining: 19, blocked: false }, 5000);
      expect(await cache.getQuotaSnapshot("pay-1:api:abc")).toMatchObject({
        limit: 20,
        remaining: 19,
        blocked: false,
      });

      // Simulate another instance with empty L1 reading from Redis.
      const cache2 = new PathPaymentQuoteRateLimitCache({ redisClient: redis });
      expect(await cache2.getQuotaSnapshot("pay-1:api:abc")).toMatchObject({
        limit: 20,
        remaining: 19,
      });

      await cache.invalidate("pay-1:api:abc");
      const cache3 = new PathPaymentQuoteRateLimitCache({ redisClient: redis });
      expect(await cache3.getQuotaSnapshot("pay-1:api:abc")).toBeNull();

      // Cache errors fail safely and increment cacheErrors.
      const brokenCache = new PathPaymentQuoteRateLimitCache({
        redisClient: {
          isOpen: true,
          get: vi.fn(async () => {
            throw new Error("redis timeout");
          }),
          set: vi.fn(async () => {
            throw new Error("redis timeout");
          }),
          del: vi.fn(async () => {
            throw new Error("redis timeout");
          }),
        },
      });
      await brokenCache.setQuotaSnapshot("k-err", { blocked: true }, 2000);
      brokenCache.local.clear();
      expect(await brokenCache.getQuotaSnapshot("k-err")).toBeNull();
      await brokenCache.invalidate("k-err");

      expect(getPathPaymentQuoteRateLimitTelemetry().cacheErrors).toBe(3);
    });
  });
});
