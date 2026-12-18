/**
 * Integration and failure-scenario coverage for x402 Protocol Middleware.
 * Exercises validation, token cache, locks, retry/DLQ, and middleware 402/200 paths.
 *
 * Closes #1630
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/redis.js", () => ({
  connectRedisClient: vi.fn(async () => ({ isOpen: false })),
}));

import {
  validateX402Config,
  sanitizePricingMode,
  sanitizePaymentToken,
  generatePaymentMemo,
  x402Middleware,
  hashToken,
  getCachedToken,
  setCachedToken,
  resetX402CacheForTests,
  getX402Telemetry,
  executeWithRetry,
  enqueueDeadLetter,
  recoverDeadLetterQueue,
  getDeadLetterQueueStats,
  clearDeadLetterQueue,
  isRetryableX402Error,
  acquireX402Lock,
  releaseX402Lock,
  withX402Lock,
  resetLocalLocksForTests,
  ALLOWED_PRICING_MODES,
  STELLAR_ADDRESS_REGEX,
  MAX_TOKEN_LENGTH,
} from "../../src/middleware/x402.js";
import { createFakeRedis } from "../helpers/fake-redis.js";

const VALID_STELLAR_KEY = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const JWT_SECRET = "test-secret-12345678901234567890";

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function makeReq(headers = {}, query = {}) {
  return { headers: { ...headers }, query: { ...query }, path: "/api/resource" };
}

beforeEach(() => {
  resetX402CacheForTests();
  resetLocalLocksForTests();
  clearDeadLetterQueue();
});

afterEach(() => {
  resetX402CacheForTests();
  resetLocalLocksForTests();
  clearDeadLetterQueue();
});

describe("x402 input validation and sanitization", () => {
  it("accepts a valid pricing mode and rejects injection attempts", () => {
    expect(sanitizePricingMode("x402")).toBe("x402");
    expect(ALLOWED_PRICING_MODES.has(sanitizePricingMode("evil\nmode"))).toBe(false);
    expect(sanitizePricingMode("")).toBeNull();
  });

  it("rejects oversized payment tokens to prevent ReDoS/buffer abuse", () => {
    const huge = "a".repeat(MAX_TOKEN_LENGTH + 1);
    expect(sanitizePaymentToken(huge)).toBeNull();
    expect(sanitizePaymentToken(null)).toBeNull();
  });

  it("rejects malformed payment tokens and accepts JWT-shaped tokens", () => {
    expect(sanitizePaymentToken("not-a-jwt")).toBeNull();
    const shaped = "aaa.bbb.ccc";
    expect(sanitizePaymentToken(shaped)).toBe(shaped);
  });

  it("generates memos that match the safe prefix grammar", () => {
    const memo = generatePaymentMemo("x402", "order-1");
    expect(typeof memo).toBe("string");
    expect(memo.length).toBeGreaterThan(0);
    expect(memo).toContain("x402");
  });

  it("validates stellar addresses with the exported regex", () => {
    expect(STELLAR_ADDRESS_REGEX.test(VALID_STELLAR_KEY)).toBe(true);
    expect(STELLAR_ADDRESS_REGEX.test("not-an-address")).toBe(false);
  });
});

describe("x402 config validation failures", () => {
  it("rejects missing amount / recipient", () => {
    expect(() => validateX402Config({})).toThrow();
    expect(() => validateX402Config({ amount: "0.01" })).toThrow();
  });

  it("accepts a complete valid config", () => {
    const cfg = validateX402Config({
      amount: "0.01",
      recipient: VALID_STELLAR_KEY,
      asset: "USDC",
    });
    expect(cfg).toMatchObject({ amount: "0.01" });
  });
});

describe("x402 token cache and locks", () => {
  it("caches tokens and reports cache hits in telemetry", async () => {
    const redis = createFakeRedis();
    const token = jwt.sign({ sub: "a" }, JWT_SECRET);
    expect(await getCachedToken(token, { redis })).toBeNull();
    await setCachedToken(token, { ok: true }, { redis, ttlSeconds: 60 });
    expect(await getCachedToken(token, { redis })).toEqual({ ok: true });
    expect(hashToken(token)).toHaveLength(64);
    const telemetry = getX402Telemetry();
    expect(telemetry.cacheHits + telemetry.cacheMisses).toBeGreaterThan(0);
  });

  it("returns false from cache when redis get fails", async () => {
    const redis = {
      get: vi.fn().mockRejectedValue(new Error("redis down")),
      set: vi.fn(),
    };
    const token = "aaa.bbb.ccc";
    expect(await getCachedToken(token, { redis })).toBeNull();
  });

  it("acquires and releases locks; contention is tolerated", async () => {
    const redis = createFakeRedis();
    const token = await acquireX402Lock("k1", 5_000, { redis });
    expect(token).toBeTruthy();
    const second = await acquireX402Lock("k1", 5_000, { redis });
    expect(second).toBeNull();
    expect(await releaseX402Lock("k1", token, { redis })).toBe(true);
    const third = await acquireX402Lock("k1", 5_000, { redis });
    expect(third).toBeTruthy();
  });

  it("withX402Lock releases even when the body throws", async () => {
    const redis = createFakeRedis();
    await expect(
      withX402Lock(
        "k2",
        async () => {
          throw new Error("body failed");
        },
        { redis }
      )
    ).rejects.toThrow("body failed");
    // Lock must be free again.
    const token = await acquireX402Lock("k2", 5_000, { redis });
    expect(token).toBeTruthy();
  });
});

describe("x402 retry and dead-letter failure paths", () => {
  it("classifies retryable vs non-retryable errors", () => {
    expect(isRetryableX402Error(new Error("ECONNRESET"))).toBe(true);
    expect(isRetryableX402Error(Object.assign(new Error("bad"), { code: "VALIDATION" }))).toBe(
      false
    );
  });

  it("executeWithRetry retries transient failures then succeeds", async () => {
    let calls = 0;
    const result = await executeWithRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error("tmp"), { code: "ECONNRESET" });
        return "ok";
      },
      { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 5 }
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("executeWithRetry gives up after max attempts and surfaces the error", async () => {
    await expect(
      executeWithRetry(
        async () => {
          throw Object.assign(new Error("down"), { code: "ETIMEDOUT" });
        },
        { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 }
      )
    ).rejects.toThrow("down");
  });

  it("enqueueDeadLetter records items and recover can drain them", async () => {
    await enqueueDeadLetter({ id: "1", reason: "verify failed" });
    await enqueueDeadLetter({ id: "2", reason: "horizon 503" });
    const stats = getDeadLetterQueueStats();
    expect(stats.size).toBe(2);

    const recovered = await recoverDeadLetterQueue({
      handler: async (item) => ({ ok: item.id !== "2" }),
      maxAttempts: 1,
    });
    expect(recovered.attempted).toBe(2);
    expect(recovered.succeeded).toBeGreaterThanOrEqual(1);
    expect(getDeadLetterQueueStats().size).toBe(0);
  });
});

describe("x402Middleware integration failure paths", () => {
  const baseConfig = {
    amount: "0.01",
    recipient: VALID_STELLAR_KEY,
    asset: "USDC",
    memo_prefix: "x402",
    plutoVerifyUrl: "http://localhost/api/verify-x402",
    jwtSecret: JWT_SECRET,
    pricingMode: "x402",
  };

  it("returns 402 with payment details when no token is presented", async () => {
    const middleware = x402Middleware(baseConfig);
    const req = makeReq();
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(402);
    expect(res.body || res.headers["WWW-Authenticate"]).toBeTruthy();
  });

  it("rejects an invalid payment token with 401/402 and does not call next", async () => {
    const middleware = x402Middleware(baseConfig);
    const req = makeReq({ "x-payment-token": "garbage.token.here" });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect([401, 402, 403]).toContain(res.statusCode);
  });

  it("rejects a forged JWT signed with the wrong secret", async () => {
    const middleware = x402Middleware(baseConfig);
    const forged = jwt.sign({ sub: "attacker" }, "wrong-secret");
    const req = makeReq({ "x-payment-token": forged });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect([401, 402, 403]).toContain(res.statusCode);
  });

  it("accepts a valid token and calls next", async () => {
    const middleware = x402Middleware(baseConfig);
    const valid = jwt.sign(
      { sub: "customer", iss: VALID_STELLAR_KEY, amount: "0.01" },
      JWT_SECRET,
      { expiresIn: "5m" }
    );
    const req = makeReq({ "x-payment-token": valid });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });
});
