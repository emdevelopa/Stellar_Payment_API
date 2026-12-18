import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR,
  PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX,
  createPathPaymentQuoteRateLimit,
  getPathPaymentQuoteRateLimitConfig,
  getPathPaymentQuoteRateLimitDlqStats,
  getPathPaymentQuoteRateLimitKey,
  getPathPaymentQuoteRateLimitTelemetry,
  getPathPaymentQuoteRecoveryConfig,
  getRetryAfterSeconds,
  recoverPathPaymentQuoteDlq,
  resetPathPaymentQuoteRateLimitForTests,
  startPathPaymentQuoteRateLimitRecovery,
  stopPathPaymentQuoteRateLimitRecovery,
} from "./path-payment-quote-rate-limit.js";

function createRequest({
  apiKey,
  merchantId,
  ip = "127.0.0.1",
  paymentId = "payment-1",
  resetTime,
} = {}) {
  return {
    ip,
    params: paymentId ? { id: paymentId } : {},
    merchant: merchantId ? { id: merchantId } : undefined,
    rateLimit: resetTime ? { resetTime } : undefined,
    get(name) {
      if (name.toLowerCase() === "x-api-key") {
        return apiKey;
      }

      return undefined;
    },
  };
}

function createResponse() {
  return {
    json: vi.fn(),
    set: vi.fn(),
    status: vi.fn(),
  };
}

describe("path-payment-quote rate limit config", () => {
  it("uses the default rate-limit settings", () => {
    expect(getPathPaymentQuoteRateLimitConfig({})).toEqual({
      max: 20,
      windowMs: 60 * 1000,
    });
  });

  it("uses environment overrides when present", () => {
    expect(
      getPathPaymentQuoteRateLimitConfig({
        PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "40",
        PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS: "120000",
      })
    ).toEqual({
      max: 40,
      windowMs: 120000,
    });
  });

  it("falls back to defaults for invalid environment overrides", () => {
    expect(
      getPathPaymentQuoteRateLimitConfig({
        PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "0",
        PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS: "nope",
      })
    ).toEqual({
      max: 20,
      windowMs: 60 * 1000,
    });
  });
});

describe("getPathPaymentQuoteRateLimitKey", () => {
  it("scopes the key by payment id and hashed API key when the header is present", () => {
    const apiKey = "  live_test_key  ";
    const hashedKey = createHash("sha256").update("live_test_key").digest("hex");

    expect(
      getPathPaymentQuoteRateLimitKey(
        createRequest({ apiKey, paymentId: "pay-1" })
      )
    ).toBe(`pay-1:api:${hashedKey}`);
  });

  it("scopes by merchant id when no API key header is present", () => {
    expect(
      getPathPaymentQuoteRateLimitKey(
        createRequest({ merchantId: "merchant-9", paymentId: "pay-2" })
      )
    ).toBe("pay-2:merchant:merchant-9");
  });

  it("scopes by ip address when neither API key nor merchant id is available", () => {
    expect(
      getPathPaymentQuoteRateLimitKey(
        createRequest({ ip: "10.0.0.4", paymentId: "pay-3" })
      )
    ).toBe("pay-3:ip:10.0.0.4");
  });

  it("uses an unknown-payment marker when params.id is missing", () => {
    const req = createRequest({ ip: "10.0.0.4" });
    req.params = {};

    expect(getPathPaymentQuoteRateLimitKey(req)).toBe(
      "unknown-payment:ip:10.0.0.4"
    );
  });
});

describe("getRetryAfterSeconds", () => {
  it("rounds up the remaining wait time in seconds", () => {
    const now = new Date("2026-03-26T12:00:00.000Z");
    const resetTime = new Date("2026-03-26T12:00:02.100Z");

    expect(getRetryAfterSeconds(resetTime, now, 60 * 1000)).toBe(3);
  });

  it("falls back to the window duration when reset time is unavailable", () => {
    const now = new Date("2026-03-26T12:00:00.000Z");

    expect(getRetryAfterSeconds(undefined, now, 90 * 1000)).toBe(90);
  });
});

describe("createPathPaymentQuoteRateLimit", () => {
  it("passes the expected config to the limiter factory", () => {
    const limiter = vi.fn();
    const limiterFactory = vi.fn(() => limiter);

    const result = createPathPaymentQuoteRateLimit({
      env: {
        PATH_PAYMENT_QUOTE_RATE_LIMIT_MAX: "25",
        PATH_PAYMENT_QUOTE_RATE_LIMIT_WINDOW_MS: "90000",
      },
      limiterFactory,
    });

    expect(result).toBe(limiter);
    expect(limiterFactory).toHaveBeenCalledTimes(1);

    const [config] = limiterFactory.mock.calls[0];
    expect(config.max).toBe(25);
    expect(config.windowMs).toBe(90000);
    expect(config.standardHeaders).toBe(true);
    expect(config.legacyHeaders).toBe(false);
    expect(typeof config.keyGenerator).toBe("function");
    expect(typeof config.handler).toBe("function");
  });

  it("returns a 429 response with Retry-After when the limiter blocks a request", () => {
    const limiterFactory = vi.fn((config) => config);
    const limiterConfig = createPathPaymentQuoteRateLimit({ limiterFactory });
    const req = createRequest({
      apiKey: "limited-key",
      resetTime: new Date("2026-03-26T12:00:03.000Z"),
    });
    const res = createResponse();
    res.status.mockReturnValue(res);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T12:00:00.000Z"));

    limiterConfig.handler(req, res);

    expect(res.set).toHaveBeenCalledWith("Retry-After", "3");
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({
      error: PATH_PAYMENT_QUOTE_RATE_LIMIT_ERROR,
    });

    vi.useRealTimers();
  });
});

describe("path-payment quote concurrency and recovery", () => {
  const recoveryEnv = {
    PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_ATTEMPTS: "2",
    PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_BASE_DELAY_MS: "1",
    PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_DELAY_MS: "2",
  };

  function createFailingStore(error) {
    let hits = 0;
    return {
      init: vi.fn(),
      get: vi.fn(async () => ({ totalHits: hits })),
      increment: vi.fn(async () => {
        if (error) throw error;
        hits += 1;
        return { totalHits: hits, resetTime: new Date() };
      }),
      decrement: vi.fn(async () => {}),
      resetKey: vi.fn(async () => {}),
      resetAll: vi.fn(async () => {}),
    };
  }

  beforeEach(() => resetPathPaymentQuoteRateLimitForTests(recoveryEnv));
  afterEach(() => resetPathPaymentQuoteRateLimitForTests(recoveryEnv));

  it("reads recovery settings from the environment", () => {
    expect(getPathPaymentQuoteRecoveryConfig({
      PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_CAPACITY: "25",
      PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_MAX_ATTEMPTS: "3",
      PATH_PAYMENT_QUOTE_RATE_LIMIT_DLQ_RECOVERY_INTERVAL_MS: "250",
    })).toMatchObject({ maxCapacity: 25, maxAttempts: 3, recoveryIntervalMs: 250 });
  });

  it("uses a namespaced Redis store for atomic cross-pod increments", () => {
    const StoreClass = vi.fn(function (options) { return options; });
    const limiterFactory = vi.fn((config) => config);
    const config = createPathPaymentQuoteRateLimit({
      redisClient: { isOpen: true, sendCommand: vi.fn() },
      StoreClass,
      limiterFactory,
    });

    expect(StoreClass).toHaveBeenCalledWith({
      sendCommand: expect.any(Function),
      prefix: PATH_PAYMENT_QUOTE_RATE_LIMIT_REDIS_PREFIX,
    });
    expect(config.passOnStoreError).toBe(true);
  });

  it("serialises concurrent increments for one limiter key", async () => {
    let active = 0;
    let maxActive = 0;
    let hits = 0;
    const store = {
      init: vi.fn(),
      get: vi.fn(async () => ({ totalHits: hits })),
      async increment() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        hits += 1;
        active -= 1;
        return { totalHits: hits, resetTime: new Date() };
      },
      decrement: vi.fn(async () => {}),
      resetKey: vi.fn(async () => {}),
      resetAll: vi.fn(async () => {}),
    };
    const config = createPathPaymentQuoteRateLimit({
      store,
      env: recoveryEnv,
      limiterFactory: (options) => options,
    });

    const results = await Promise.all([
      config.store.increment("pay-1:api:hash"),
      config.store.increment("pay-1:api:hash"),
    ]);

    expect(results.map(({ totalHits }) => totalHits)).toEqual([1, 2]);
    expect(maxActive).toBe(1);
  });

  it("dead-letters a failed increment and replays it on recovery", async () => {
    const failingStore = createFailingStore(new Error("redis timeout"));
    const config = createPathPaymentQuoteRateLimit({
      store: failingStore,
      env: recoveryEnv,
      limiterFactory: (options) => options,
    });

    await expect(config.store.increment("pay-2:merchant:m1")).rejects.toThrow("redis timeout");
    const queued = getPathPaymentQuoteRateLimitDlqStats();
    expect(queued.pending).toBe(1);
    expect(queued.entries[0].key).toBe("pay-2:merchant:m1");
    expect(queued.entries[0].payload).toBeUndefined();

    failingStore.increment.mockResolvedValueOnce({ totalHits: 1, resetTime: new Date() });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const result = await recoverPathPaymentQuoteDlq();
    expect(result.recovered).toBe(1);
    expect(getPathPaymentQuoteRateLimitDlqStats().total).toBe(0);
  });

  it("isolates poison-pill increments after the configured attempts", async () => {
    const store = createFailingStore(Object.assign(new Error("permanent"), { retryable: false }));
    const config = createPathPaymentQuoteRateLimit({
      store,
      env: recoveryEnv,
      limiterFactory: (options) => options,
    });

    await expect(config.store.increment("pay-3:ip:10.0.0.1")).rejects.toThrow("permanent");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const result = await recoverPathPaymentQuoteDlq();
    expect(result.exhausted).toBe(1);
    expect(getPathPaymentQuoteRateLimitDlqStats()).toMatchObject({ total: 1, exhausted: 1 });
    expect(getPathPaymentQuoteRateLimitTelemetry().sampledDecisions).toBe(0);
  });

  it("starts and stops an unref'd automatic recovery timer", () => {
    const timer = startPathPaymentQuoteRateLimitRecovery(recoveryEnv);
    expect(timer).toBeTruthy();
    stopPathPaymentQuoteRateLimitRecovery();
  });
});
