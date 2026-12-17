import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  PaymentOpsCache,
  PaymentOpsLru,
  buildPaymentOpsCacheKey,
  MATCH_CACHE_TTL_SECONDS,
  ANY_RECENT_CACHE_TTL_SECONDS,
} from "./payment-operations-cache.js";

// ── helpers ───────────────────────────────────────────────────────────────────

function fakeRedis() {
  const store = new Map();
  return {
    isOpen: true,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v) => { store.set(k, v); return "OK"; }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    store,
  };
}

function errorRedis() {
  return {
    isOpen: true,
    get: vi.fn(async () => { throw new Error("Redis unavailable"); }),
    set: vi.fn(async () => { throw new Error("Redis unavailable"); }),
  };
}

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function makeCache(redisOrFactory, extraOpts = {}) {
  const getRedis =
    typeof redisOrFactory === "function"
      ? redisOrFactory
      : async () => redisOrFactory;
  return new PaymentOpsCache({
    getRedis,
    logger: silentLogger,
    lru: new PaymentOpsLru(),
    ...extraOpts,
  });
}

const MATCH_PARAMS = {
  recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
  amount: "100.0000000",
  assetCode: "XLM",
  assetIssuer: "",
  memo: "pay-123",
  memoType: "text",
};

const ANY_RECENT_PARAMS = {
  recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
  assetCode: "USDC",
  assetIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

const MATCH_RESULT = { id: "pay-1", transaction_hash: "abc123", is_multisig: false, received_amount: "100.0000000" };
const ANY_RECENT_RESULT = { transaction_hash: "def456", received_amount: "50.0000000" };

// ── PaymentOpsLru ─────────────────────────────────────────────────────────────

describe("PaymentOpsLru", () => {
  it("returns null for an unknown key", () => {
    const lru = new PaymentOpsLru();
    expect(lru.get("missing")).toBeNull();
  });

  it("stores and retrieves a value within TTL", () => {
    const lru = new PaymentOpsLru();
    lru.set("k", { v: 1 }, 60);
    expect(lru.get("k")).toEqual({ v: 1 });
  });

  it("returns null after the TTL has expired", () => {
    const lru = new PaymentOpsLru();
    lru.set("k", { v: 1 }, 0); // 0-second TTL expires immediately
    expect(lru.get("k")).toBeNull();
  });

  it("evicts the oldest entry when capacity is reached", () => {
    const lru = new PaymentOpsLru(2);
    lru.set("a", 1, 60);
    lru.set("b", 2, 60);
    lru.set("c", 3, 60); // should evict "a"
    expect(lru.get("a")).toBeNull();
    expect(lru.get("b")).toBe(2);
    expect(lru.get("c")).toBe(3);
  });

  it("tracks size correctly", () => {
    const lru = new PaymentOpsLru();
    expect(lru.size).toBe(0);
    lru.set("k1", 1, 60);
    lru.set("k2", 2, 60);
    expect(lru.size).toBe(2);
    lru.del("k1");
    expect(lru.size).toBe(1);
  });
});

// ── buildPaymentOpsCacheKey ───────────────────────────────────────────────────

describe("buildPaymentOpsCacheKey", () => {
  it("returns a consistent key for the same params", () => {
    const k1 = buildPaymentOpsCacheKey("match", MATCH_PARAMS);
    const k2 = buildPaymentOpsCacheKey("match", MATCH_PARAMS);
    expect(k1).toBe(k2);
  });

  it("returns different keys for different namespaces", () => {
    const k1 = buildPaymentOpsCacheKey("match", MATCH_PARAMS);
    const k2 = buildPaymentOpsCacheKey("any-recent", MATCH_PARAMS);
    expect(k1).not.toBe(k2);
  });

  it("returns different keys for different params", () => {
    const k1 = buildPaymentOpsCacheKey("match", { ...MATCH_PARAMS, amount: "1.0" });
    const k2 = buildPaymentOpsCacheKey("match", { ...MATCH_PARAMS, amount: "2.0" });
    expect(k1).not.toBe(k2);
  });

  it("produces a stable redis-safe key (no colons in the hash portion)", () => {
    const key = buildPaymentOpsCacheKey("match", MATCH_PARAMS);
    expect(key).toMatch(/^payment-ops:v1:match:[0-9a-f]{32}$/);
  });
});

// ── PaymentOpsCache — matching payment ───────────────────────────────────────

describe("PaymentOpsCache.getMatch / setMatch", () => {
  it("returns null on a cold cache", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    expect(await cache.getMatch(MATCH_PARAMS)).toBeNull();
  });

  it("stores a result in Redis and returns it on the next call", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    await cache.setMatch(MATCH_PARAMS, MATCH_RESULT);
    const hit = await cache.getMatch(MATCH_PARAMS);
    expect(hit).toEqual(MATCH_RESULT);
    expect(redis.set).toHaveBeenCalledOnce();
  });

  it("sets the correct TTL on Redis SET", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    await cache.setMatch(MATCH_PARAMS, MATCH_RESULT);
    const [, , opts] = redis.set.mock.calls[0];
    expect(opts).toMatchObject({ EX: MATCH_CACHE_TTL_SECONDS });
  });

  it("never stores a null result", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    await cache.setMatch(MATCH_PARAMS, null);
    expect(redis.set).not.toHaveBeenCalled();
    expect(await cache.getMatch(MATCH_PARAMS)).toBeNull();
  });

  it("falls back to LRU when Redis GET throws", async () => {
    const cache = makeCache(errorRedis());
    // Seed the LRU directly
    cache._lru.set(buildPaymentOpsCacheKey("match", MATCH_PARAMS), MATCH_RESULT, 60);
    expect(await cache.getMatch(MATCH_PARAMS)).toEqual(MATCH_RESULT);
  });

  it("still returns the value from LRU when Redis SET throws", async () => {
    const cache = makeCache(errorRedis());
    await cache.setMatch(MATCH_PARAMS, MATCH_RESULT); // Redis SET will fail
    // LRU should still have it
    expect(cache._lru.get(buildPaymentOpsCacheKey("match", MATCH_PARAMS))).toEqual(MATCH_RESULT);
  });

  it("different params produce different cache entries", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    const paramsB = { ...MATCH_PARAMS, amount: "999.0000000" };
    const resultB = { ...MATCH_RESULT, id: "pay-2" };
    await cache.setMatch(MATCH_PARAMS, MATCH_RESULT);
    await cache.setMatch(paramsB, resultB);
    expect(await cache.getMatch(MATCH_PARAMS)).toEqual(MATCH_RESULT);
    expect(await cache.getMatch(paramsB)).toEqual(resultB);
  });
});

// ── PaymentOpsCache — any recent payment ─────────────────────────────────────

describe("PaymentOpsCache.getAnyRecent / setAnyRecent", () => {
  it("returns null on a cold cache", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    expect(await cache.getAnyRecent(ANY_RECENT_PARAMS)).toBeNull();
  });

  it("stores and retrieves a recent-payment result", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    await cache.setAnyRecent(ANY_RECENT_PARAMS, ANY_RECENT_RESULT);
    expect(await cache.getAnyRecent(ANY_RECENT_PARAMS)).toEqual(ANY_RECENT_RESULT);
  });

  it("sets the shorter TTL for any-recent entries", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    await cache.setAnyRecent(ANY_RECENT_PARAMS, ANY_RECENT_RESULT);
    const [, , opts] = redis.set.mock.calls[0];
    expect(opts).toMatchObject({ EX: ANY_RECENT_CACHE_TTL_SECONDS });
  });

  it("never stores a null result", async () => {
    const redis = fakeRedis();
    const cache = makeCache(redis);
    await cache.setAnyRecent(ANY_RECENT_PARAMS, null);
    expect(redis.set).not.toHaveBeenCalled();
  });
});

// ── PaymentOpsCache — telemetry ───────────────────────────────────────────────

describe("PaymentOpsCache.recordThroughput", () => {
  it("calls metrics.latencyMs.observe with the correct labels", () => {
    const latencyMs = { observe: vi.fn() };
    const operations = { inc: vi.fn() };
    const cache = makeCache(fakeRedis(), { metrics: { operations, latencyMs, lruSize: { set: vi.fn() } } });
    const start = Date.now() - 42;
    cache.recordThroughput("find_matching_payment", "uncached", start, "found");
    expect(latencyMs.observe).toHaveBeenCalledWith(
      { operation: "find_matching_payment", path: "uncached" },
      expect.any(Number),
    );
  });

  it("calls metrics.operations.inc for the throughput result", () => {
    const operations = { inc: vi.fn() };
    const cache = makeCache(fakeRedis(), { metrics: { operations, latencyMs: { observe: vi.fn() }, lruSize: { set: vi.fn() } } });
    cache.recordThroughput("find_any_recent_payment", "cached", Date.now(), "found");
    expect(operations.inc).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "find_any_recent_payment_throughput", result: "found" }),
    );
  });

  it("does not throw when metrics is null", () => {
    const cache = makeCache(fakeRedis(), { metrics: null });
    expect(() => cache.recordThroughput("find_matching_payment", "cached", Date.now(), "found")).not.toThrow();
  });
});
