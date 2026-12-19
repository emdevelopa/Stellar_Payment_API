import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dashboardMetricsCacheKey,
  getCachedDashboardMetrics,
  setCachedDashboardMetrics,
  readThroughDashboardCache,
  recoverDashboardMetricsCache,
  dashboardMetricsCacheDeadLetterQueue,
  _resetDashboardMetricsCacheForTests,
} from "./dashboard-metrics-cache.js";

function createFlakyRedis({ failGets = 0, failSets = 0 } = {}) {
  const store = new Map();
  let gets = 0;
  let sets = 0;
  return {
    store,
    get: vi.fn(async (key) => {
      gets += 1;
      if (gets <= failGets) throw new Error("GET unavailable");
      return store.has(key) ? store.get(key) : null;
    }),
    set: vi.fn(async (key, value) => {
      sets += 1;
      if (sets <= failSets) throw new Error("SET unavailable");
      store.set(key, value);
      return "OK";
    }),
  };
}

describe("dashboard metrics cache integration and failure scenarios", () => {
  beforeEach(() => _resetDashboardMetricsCacheForTests());

  it("recovers a read-through flow after transient Redis GET/SET failures", async () => {
    const client = createFlakyRedis({ failGets: 1, failSets: 1 });
    const key = dashboardMetricsCacheKey("revenue", "m1", "30D");
    const loader = vi.fn().mockResolvedValue({ revenue: 100, currency: "USD" });

    const first = await readThroughDashboardCache(client, "revenue", key, loader, {
      merchantId: "m1",
      variant: "30D",
    });
    expect(first).toEqual({ revenue: 100, currency: "USD" });
    expect(client.get.mock.calls.length).toBeGreaterThan(1);
    expect(client.set.mock.calls.length).toBeGreaterThan(1);

    const second = await readThroughDashboardCache(client, "revenue", key, vi.fn(), {
      merchantId: "m1",
      variant: "30D",
    });
    expect(second).toEqual(first);
  });

  it("does not leak cache entries between merchants", async () => {
    const client = createFlakyRedis();
    await setCachedDashboardMetrics(client, dashboardMetricsCacheKey("summary", "m1"), { total: 1 }, { endpoint: "summary", merchantId: "m1" });
    const other = await getCachedDashboardMetrics(client, "summary", dashboardMetricsCacheKey("summary", "m2"));
    expect(other).toBeNull();
  });

  it("retries dead-lettered writes until the store recovers", async () => {
    const key = dashboardMetricsCacheKey("summary", "m1");
    const broken = createFlakyRedis({ failSets: 100 });
    await setCachedDashboardMetrics(broken, key, { total: 7 }, { endpoint: "summary", merchantId: "m1" });
    expect(dashboardMetricsCacheDeadLetterQueue.size).toBe(1);

    const healthy = createFlakyRedis();
    const result = await recoverDashboardMetricsCache(healthy, { maxBatch: 1 });
    expect(result).toEqual(expect.objectContaining({ recovered: 1, failed: 0 }));
    expect(healthy.store.get(key)).toBe(JSON.stringify({ total: 7 }));
  });

  it("always serves fresh data when the loader succeeds but Redis stays down", async () => {
    const client = createFlakyRedis({ failSets: 100 });
    const result = await readThroughDashboardCache(
      client,
      "volume",
      dashboardMetricsCacheKey("volume", "m1"),
      async () => ({ volume: 42 }),
      { merchantId: "m1" },
    );
    expect(result).toEqual({ volume: 42 });
    expect(dashboardMetricsCacheDeadLetterQueue.size).toBe(1);
  });

  it("propagates a permanently failing loader without caching", async () => {
    const client = createFlakyRedis();
    await expect(
      readThroughDashboardCache(client, "summary", dashboardMetricsCacheKey("summary", "m1"), async () => {
        throw Object.assign(new Error("fatal"), { retryable: false });
      }, { merchantId: "m1" }),
    ).rejects.toThrow("fatal");
    expect(client.store.size).toBe(0);
  });
});
