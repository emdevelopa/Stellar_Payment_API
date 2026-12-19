import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dashboardMetricsCacheKey,
  getCachedDashboardMetrics,
  setCachedDashboardMetrics,
  readThroughDashboardCache,
  recoverDashboardMetricsCache,
  sanitizeDashboardMetricsPayload,
  validateDashboardCacheKey,
  validateDashboardEndpoint,
  validateMerchantId,
  dashboardMetricsCacheDeadLetterQueue,
  _resetDashboardMetricsCacheForTests,
  DASHBOARD_METRICS_CACHE_TTL_SECONDS,
} from "./dashboard-metrics-cache.js";
import { dashboardMetricsCacheHitTotal, dashboardMetricsCacheMissTotal } from "./metrics.js";

function createFakeRedisClient() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    set: vi.fn(async (key, value) => {
      store.set(key, value);
      return "OK";
    }),
  };
}

describe("dashboardMetricsCacheKey", () => {
  it("scopes the key by endpoint and merchant", () => {
    expect(dashboardMetricsCacheKey("summary", "merchant-1")).toBe(
      "dashboard:summary:merchant-1",
    );
  });

  it("appends a variant segment when provided (e.g. volume range)", () => {
    expect(dashboardMetricsCacheKey("volume", "merchant-1", "7D")).toBe(
      "dashboard:volume:merchant-1:7D",
    );
  });

  it("produces distinct keys for different merchants", () => {
    expect(dashboardMetricsCacheKey("revenue", "merchant-1")).not.toBe(
      dashboardMetricsCacheKey("revenue", "merchant-2"),
    );
  });
});

describe("getCachedDashboardMetrics / setCachedDashboardMetrics", () => {
  beforeEach(() => {
    dashboardMetricsCacheHitTotal.reset();
    dashboardMetricsCacheMissTotal.reset();
  });

  it("returns null and records a miss when the key is absent", async () => {
    const client = createFakeRedisClient();

    const result = await getCachedDashboardMetrics(client, "summary", "dashboard:summary:m1");

    expect(result).toBeNull();
    const misses = await dashboardMetricsCacheMissTotal.get();
    expect(misses.values).toContainEqual(
      expect.objectContaining({ labels: { endpoint: "summary" }, value: 1 }),
    );
  });

  it("stores JSON and reads it back as an object, recording a hit", async () => {
    const client = createFakeRedisClient();
    await setCachedDashboardMetrics(client, "dashboard:revenue:m1", { revenue: [1, 2] });

    const result = await getCachedDashboardMetrics(client, "revenue", "dashboard:revenue:m1");

    expect(result).toEqual({ revenue: [1, 2] });
    const hits = await dashboardMetricsCacheHitTotal.get();
    expect(hits.values).toContainEqual(
      expect.objectContaining({ labels: { endpoint: "revenue" }, value: 1 }),
    );
  });

  it("passes the configured TTL to the underlying client on set", async () => {
    const client = createFakeRedisClient();
    await setCachedDashboardMetrics(client, "dashboard:summary:m1", { ok: true });

    expect(client.set).toHaveBeenCalledWith(
      "dashboard:summary:m1",
      JSON.stringify({ ok: true }),
      { EX: DASHBOARD_METRICS_CACHE_TTL_SECONDS },
    );
  });

  it("treats a GET error as a miss instead of throwing", async () => {
    const client = { get: vi.fn().mockRejectedValue(new Error("connection reset")) };

    const result = await getCachedDashboardMetrics(client, "summary", "dashboard:summary:m1");

    expect(result).toBeNull();
    const misses = await dashboardMetricsCacheMissTotal.get();
    expect(misses.values).toContainEqual(
      expect.objectContaining({ labels: { endpoint: "summary" }, value: 1 }),
    );
  });

  it("returns false and enqueues on SET failure by default", async () => {
    _resetDashboardMetricsCacheForTests();
    const client = { set: vi.fn().mockRejectedValue(new Error("connection reset")) };

    const ok = await setCachedDashboardMetrics(client, "dashboard:summary:m1", { ok: true }, { endpoint: "summary", merchantId: "m1" });
    expect(ok).toBe(false);
    expect(dashboardMetricsCacheDeadLetterQueue.size).toBe(1);
  });

  it("can throw on SET failure when requested", async () => {
    _resetDashboardMetricsCacheForTests();
    const client = { set: vi.fn().mockRejectedValue(new Error("connection reset")) };
    await expect(
      setCachedDashboardMetrics(client, "dashboard:summary:m1", { ok: true }, { endpoint: "summary", merchantId: "m1", throwOnError: true, enqueueOnFailure: false }),
    ).rejects.toThrow("connection reset");
  });
});

describe("readThroughDashboardCache", () => {
  it("coalesces concurrent misses and retries a transient loader error", async () => {
    const client = createFakeRedisClient();
    const loader = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue({ total: 5 });
    const results = await Promise.allSettled([
      readThroughDashboardCache(client, "summary", "dashboard:summary:m1", loader),
      readThroughDashboardCache(client, "summary", "dashboard:summary:m1", loader),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(client.store.get("dashboard:summary:m1")).toBe(JSON.stringify({ total: 5 }));
  });
  it("calls the loader and caches its result on a miss", async () => {
    const client = createFakeRedisClient();
    const loader = vi.fn().mockResolvedValue({ total: 42 });

    const result = await readThroughDashboardCache(client, "summary", "dashboard:summary:m1", loader);

    expect(result).toEqual({ total: 42 });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(client.store.get("dashboard:summary:m1")).toBe(JSON.stringify({ total: 42 }));
  });

  it("returns the cached value without calling the loader on a hit", async () => {
    const client = createFakeRedisClient();
    client.store.set("dashboard:summary:m1", JSON.stringify({ total: 99 }));
    const loader = vi.fn();

    const result = await readThroughDashboardCache(client, "summary", "dashboard:summary:m1", loader);

    expect(result).toEqual({ total: 99 });
    expect(loader).not.toHaveBeenCalled();
  });

  it("propagates a loader error uncached", async () => {
    const client = createFakeRedisClient();
    const loader = vi.fn().mockRejectedValue(new Error("db down"));

    await expect(
      readThroughDashboardCache(client, "summary", "dashboard:summary:m1", loader),
    ).rejects.toThrow("db down");
    expect(client.store.has("dashboard:summary:m1")).toBe(false);
  });
});


describe("dashboard metrics cache input validation and sanitization", () => {
  beforeEach(() => {
    _resetDashboardMetricsCacheForTests();
  });

  it("rejects malformed endpoints, merchants and keys", () => {
    expect(() => validateDashboardEndpoint("")).toThrow("endpoint");
    expect(() => validateDashboardEndpoint("summary bad")).toThrow("unsupported characters");
    expect(() => validateMerchantId("")).toThrow("merchantId");
    expect(() => validateMerchantId("a".repeat(129))).toThrow("merchantId");
    expect(() => validateDashboardCacheKey("not-dashboard", { endpoint: "summary" })).toThrow("key");
  });

  it("normalizes control characters and strips prototype-pollution keys", () => {
    expect(validateDashboardEndpoint(" summ\x00ary ")).toBe("summary");
    const cleaned = sanitizeDashboardMetricsPayload({ total: 1, __proto__: { polluted: true }, note: "x\u0000y" });
    expect(cleaned).toEqual({ total: 1, note: "xy" });
    expect(Object.keys(cleaned)).not.toContain("__proto__");
  });

  it("rejects oversized payloads and circular references", () => {
    expect(() => sanitizeDashboardMetricsPayload({ data: "a".repeat(9000) })).toThrow("8192");
    const circular = {};
    circular.self = circular;
    expect(() => sanitizeDashboardMetricsPayload(circular)).toThrow("circular");
  });

  it("returns null on invalid get input instead of touching redis", async () => {
    const client = { get: vi.fn() };
    await expect(getCachedDashboardMetrics(client, "", "bad")).resolves.toBeNull();
    expect(client.get).not.toHaveBeenCalled();
  });

  it("treats poisoned JSON in Redis as a miss", async () => {
    const client = createFakeRedisClient();
    client.store.set("dashboard:summary:m1", "{not-json");
    await expect(getCachedDashboardMetrics(client, "summary", "dashboard:summary:m1")).resolves.toBeNull();
  });

  it("uses a validated key for build", () => {
    expect(dashboardMetricsCacheKey("summary", "m1", "7D")).toBe("dashboard:summary:m1:7D");
  });
});

describe("dashboard metrics cache dead-letter recovery", () => {
  beforeEach(() => {
    _resetDashboardMetricsCacheForTests();
  });

  it("enqueues a failed cache set and recovers it on a later call", async () => {
    const client = createFakeRedisClient();
    const failing = { set: vi.fn().mockRejectedValue(new Error("redis down")) };
    const key = "dashboard:summary:m1";
    await setCachedDashboardMetrics(failing, key, { total: 1 }, { endpoint: "summary", merchantId: "m1" });
    expect(dashboardMetricsCacheDeadLetterQueue.size).toBe(1);

    const result = await recoverDashboardMetricsCache(client, { maxBatch: 1 });
    expect(result.recovered).toBe(1);
    expect(dashboardMetricsCacheDeadLetterQueue.size).toBe(0);
    expect(client.store.get(key)).toBe(JSON.stringify({ total: 1 }));
  });

  it("isolates poison dead-letter entries", async () => {
    const client = createFakeRedisClient();
    dashboardMetricsCacheDeadLetterQueue.enqueue("bad-key", {}, new Error("bad"));
    const result = await recoverDashboardMetricsCache(client, { maxBatch: 1 });
    expect(result.exhausted).toBe(1);
  });

  it("skips re-entrant recovery", async () => {
    const client = createFakeRedisClient();
    dashboardMetricsCacheDeadLetterQueue.enqueue("dashboard:summary:m1", { key: "dashboard:summary:m1", data: { ok: true } }, new Error("x"));
    dashboardMetricsCacheDeadLetterQueue._recovering = true;
    const result = await recoverDashboardMetricsCache(client, { maxBatch: 1 });
    expect(result.skipped).toBe(true);
    dashboardMetricsCacheDeadLetterQueue._recovering = false;
  });
});
