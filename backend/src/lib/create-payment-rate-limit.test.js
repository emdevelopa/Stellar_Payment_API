import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  CREATE_PAYMENT_RATE_LIMIT_ERROR,
  CREATE_PAYMENT_RATE_LIMIT_REDIS_PREFIX,
  createCreatePaymentRateLimit,
  getCreatePaymentRateLimitConfig,
  getCreatePaymentRateLimitKey,
  getCreatePaymentRateLimitIdentityType,
  getCreatePaymentRateLimitTelemetry,
  getRetryAfterSeconds,
} from "./create-payment-rate-limit.js";

function createRequest({
  apiKey,
  merchantId,
  ip = "127.0.0.1",
  resetTime,
} = {}) {
  return {
    ip,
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

describe("create-payment rate limit config", () => {
  it("uses the default rate-limit settings", () => {
    expect(getCreatePaymentRateLimitConfig({})).toEqual({
      max: 50,
      windowMs: 60 * 1000,
    });
  });

  it("uses environment overrides when present", () => {
    expect(
      getCreatePaymentRateLimitConfig({
        CREATE_PAYMENT_RATE_LIMIT_MAX: "75",
        CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS: "120000",
      })
    ).toEqual({
      max: 75,
      windowMs: 120000,
    });
  });

  it("falls back to defaults for invalid environment overrides", () => {
    expect(
      getCreatePaymentRateLimitConfig({
        CREATE_PAYMENT_RATE_LIMIT_MAX: "0",
        CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS: "nope",
      })
    ).toEqual({
      max: 50,
      windowMs: 60 * 1000,
    });
  });
});

describe("getCreatePaymentRateLimitKey", () => {
  it("uses a hashed API key when the header is present", () => {
    const apiKey = "  live_test_key  ";

    expect(getCreatePaymentRateLimitKey(createRequest({ apiKey }))).toBe(
      createHash("sha256").update("live_test_key").digest("hex")
    );
  });

  it("falls back to the merchant id when the API key header is unavailable", () => {
    expect(
      getCreatePaymentRateLimitKey(createRequest({ merchantId: "merchant-123" }))
    ).toBe("merchant:merchant-123");
  });

  it("falls back to the request ip when merchant data is unavailable", () => {
    expect(
      getCreatePaymentRateLimitKey(createRequest({ ip: "10.0.0.4" }))
    ).toBe("10.0.0.4");
  });

  it("handles malformed API key values and missing request IPs", () => {
    expect(getCreatePaymentRateLimitKey({ get: () => ({}) })).toBe("unknown-ip");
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

describe("createCreatePaymentRateLimit", () => {
  it("passes the expected config to the limiter factory", () => {
    const limiter = vi.fn();
    const limiterFactory = vi.fn(() => limiter);

    const result = createCreatePaymentRateLimit({
      env: {
        CREATE_PAYMENT_RATE_LIMIT_MAX: "55",
        CREATE_PAYMENT_RATE_LIMIT_WINDOW_MS: "90000",
      },
      limiterFactory,
    });

    expect(result).toBe(limiter);
    expect(limiterFactory).toHaveBeenCalledTimes(1);

    const [config] = limiterFactory.mock.calls[0];
    expect(config.max).toBe(55);
    expect(config.windowMs).toBe(90000);
    expect(config.standardHeaders).toBe(true);
    expect(config.legacyHeaders).toBe(false);
    expect(typeof config.keyGenerator).toBe("function");
    expect(typeof config.handler).toBe("function");
    expect(config.passOnStoreError).toBe(true);
  });

  it("creates a namespaced Redis store when a connected client is supplied", () => {
    const client = { isOpen: true, sendCommand: vi.fn() };
    const StoreClass = vi.fn(function (options) { return options; });
    const limiterFactory = vi.fn((config) => config);

    const config = createCreatePaymentRateLimit({ redisClient: client, StoreClass, limiterFactory });

    expect(StoreClass).toHaveBeenCalledWith({
      sendCommand: expect.any(Function),
      prefix: CREATE_PAYMENT_RATE_LIMIT_REDIS_PREFIX,
    });
    expect(config.store.prefix).toBe(CREATE_PAYMENT_RATE_LIMIT_REDIS_PREFIX);
    config.store.sendCommand("INCR", "key");
    expect(client.sendCommand).toHaveBeenCalledWith(["INCR", "key"]);
  });

  it("does not configure Redis when the client is unavailable", () => {
    const limiterFactory = vi.fn((config) => config);
    const config = createCreatePaymentRateLimit({
      redisClient: { isOpen: false },
      limiterFactory,
    });

    expect(config.store).toBeUndefined();
  });

  it("enforces the configured limit for concurrent HTTP requests", async () => {
    const app = express();
    app.use(createCreatePaymentRateLimit({
      env: { CREATE_PAYMENT_RATE_LIMIT_MAX: "2" },
    }));
    app.post("/payments", (_req, res) => res.status(201).json({ ok: true }));

    const results = await Promise.all(
      Array.from({ length: 3 }, () => request(app).post("/payments")),
    );

    expect(results.map(({ status }) => status).sort()).toEqual([201, 201, 429]);
    const blocked = results.find(({ status }) => status === 429);
    expect(blocked.body.error).toBe(CREATE_PAYMENT_RATE_LIMIT_ERROR);
    expect(blocked.headers["retry-after"]).toBeDefined();
  });

  it("serialises distributed store increments for the same identity", async () => {
    let hits = 0;
    let active = 0;
    let maxActive = 0;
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
    const limiterFactory = vi.fn((config) => config);
    const config = createCreatePaymentRateLimit({ store, limiterFactory });

    const results = await Promise.all([
      config.store.increment("merchant-1"),
      config.store.increment("merchant-1"),
    ]);

    expect(results.map(({ totalHits }) => totalHits)).toEqual([1, 2]);
    expect(maxActive).toBe(1);
  });

  it("reports identity type and decision telemetry for allowed and blocked requests", () => {
    expect(getCreatePaymentRateLimitIdentityType(createRequest({ apiKey: "key" }))).toBe("api_key");
    expect(getCreatePaymentRateLimitIdentityType(createRequest({ merchantId: "m1" }))).toBe("merchant");
    expect(getCreatePaymentRateLimitIdentityType(createRequest())).toBe("ip");

    const before = getCreatePaymentRateLimitTelemetry();
    const limiterConfig = createCreatePaymentRateLimit({ limiterFactory: (config) => config });
    limiterConfig.requestWasSuccessful(createRequest(), { statusCode: 201, set: vi.fn() });
    const res = createResponse();
    res.status.mockReturnValue(res);
    limiterConfig.handler(createRequest(), res);

    const after = getCreatePaymentRateLimitTelemetry();
    expect(after.allowed).toBe(before.allowed + 1);
    expect(after.blocked).toBe(before.blocked + 1);
    expect(after.throughputRps).toBeGreaterThan(0);
  });

  it("returns a 429 response with Retry-After when the limiter blocks a request", () => {
    const limiterFactory = vi.fn((config) => config);
    const limiterConfig = createCreatePaymentRateLimit({ limiterFactory });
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
      error: CREATE_PAYMENT_RATE_LIMIT_ERROR,
    });

    vi.useRealTimers();
  });
});
