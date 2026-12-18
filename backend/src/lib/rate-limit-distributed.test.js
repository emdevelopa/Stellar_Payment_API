import { describe, expect, it, vi } from "vitest";
import {
  createAtomicRateLimitStore,
  createRateLimitTelemetry,
  createRedisRateLimitStore,
  hashRateLimitKey,
  isRedisClientUsable,
} from "./rate-limit-distributed.js";

function createFakeStore() {
  let hits = 0;
  const calls = [];
  return {
    calls,
    get hits() { return hits; },
    init: vi.fn(),
    get: vi.fn(async () => ({ totalHits: hits, resetTime: new Date() })),
    increment: vi.fn(async () => {
      calls.push("start");
      await new Promise((resolve) => setTimeout(resolve, 5));
      hits += 1;
      calls.push("end");
      return { totalHits: hits, resetTime: new Date() };
    }),
    decrement: vi.fn(async () => {}),
    resetKey: vi.fn(async () => {}),
    resetAll: vi.fn(async () => {}),
    shutdown: vi.fn(),
  };
}

describe("isRedisClientUsable", () => {
  it("requires an open-capable client with sendCommand", () => {
    expect(isRedisClientUsable({ isOpen: true, sendCommand: vi.fn() })).toBe(true);
    expect(isRedisClientUsable({ isOpen: false, sendCommand: vi.fn() })).toBe(false);
    expect(isRedisClientUsable({ isOpen: true })).toBe(false);
    expect(isRedisClientUsable(null)).toBe(false);
  });
});

describe("createRedisRateLimitStore", () => {
  it("creates a prefixed store with a raw-command adapter", () => {
    const sendCommand = vi.fn();
    const StoreClass = vi.fn(function (options) { return options; });

    const store = createRedisRateLimitStore({
      redisClient: { isOpen: true, sendCommand },
      prefix: "rl:test:",
      StoreClass,
    });

    expect(StoreClass).toHaveBeenCalledWith({
      sendCommand: expect.any(Function),
      prefix: "rl:test:",
    });
    store.sendCommand("PING");
    expect(sendCommand).toHaveBeenCalledWith(["PING"]);
  });

  it("falls back to no store when Redis is disconnected or construction fails", () => {
    expect(createRedisRateLimitStore({ redisClient: { isOpen: false } })).toBeUndefined();

    const StoreClass = vi.fn(() => { throw new Error("bad options"); });
    expect(createRedisRateLimitStore({
      redisClient: { isOpen: true, sendCommand: vi.fn() },
      StoreClass,
      logger: { warn: vi.fn() },
    })).toBeUndefined();
  });
});

describe("createAtomicRateLimitStore", () => {
  it("serialises async increments for the same key without dropping hits", async () => {
    const store = createFakeStore();
    const wrapped = createAtomicRateLimitStore(store);
    wrapped.init({ windowMs: 1000 });

    const results = await Promise.all([
      wrapped.increment("key"),
      wrapped.increment("key"),
      wrapped.increment("key"),
    ]);

    expect(results.map(({ totalHits }) => totalHits)).toEqual([1, 2, 3]);
    expect(store.calls).toEqual(["start", "end", "start", "end", "start", "end"]);
    expect(store.init).toHaveBeenCalledWith({ windowMs: 1000 });
  });

  it("reports operation errors with the affected key", async () => {
    const store = createFakeStore();
    store.increment = vi.fn(async () => { throw new Error("redis down"); });
    const onOperation = vi.fn();

    const wrapped = createAtomicRateLimitStore(store, { onOperation });
    await expect(wrapped.increment("abuse-key")).rejects.toThrow("redis down");
    expect(onOperation).toHaveBeenCalledWith(
      "increment",
      expect.any(Number),
      expect.any(Error),
      "abuse-key",
    );

    await expect(wrapped.increment("later-key")).rejects.toThrow("redis down");
  });
});

describe("createRateLimitTelemetry", () => {
  it("reports decisions, errors and throughput over the configured window", () => {
    const telemetry = createRateLimitTelemetry("test-limiter", { windowMs: 10_000 });

    telemetry.recordDecision("allowed", 1000);
    telemetry.recordDecision("blocked", 2000);
    telemetry.recordStoreOperation("increment", 12, undefined);
    telemetry.recordStoreOperation("increment", 5, new Error("timeout"));

    expect(telemetry.snapshot(2000)).toMatchObject({
      limiter: "test-limiter",
      windowMs: 10_000,
      throughputRps: 0.2,
      sampledDecisions: 2,
      allowed: 1,
      blocked: 1,
      errors: 1,
    });

    expect(telemetry.snapshot(12_001)).toMatchObject({
      throughputRps: 0,
      sampledDecisions: 0,
    });
  });
});

describe("hashRateLimitKey", () => {
  it("produces a stable non-reversible identifier", () => {
    expect(hashRateLimitKey("payment:api:abc")).toBe(hashRateLimitKey("payment:api:abc"));
    expect(hashRateLimitKey("payment:api:abc")).not.toContain("abc");
  });
});
