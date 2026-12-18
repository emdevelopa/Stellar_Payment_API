import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  cache: {
    get: vi.fn(async () => ({ hit: false, result: null })),
    set: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  },
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("./stellar.js", () => ({ verifyTransactionSignature: mocks.verify }));
vi.mock("./logger.js", () => ({ logger: mocks.logger }));
vi.mock("./transaction-signer-cache.js", () => ({
  getTransactionSignerCache: vi.fn(() => mocks.cache),
  startCachePruneTimer: vi.fn(),
  stopCachePruneTimer: vi.fn(),
}));
vi.mock("./transaction-signer-rate-limit.js", () => ({
  createTransactionSignerRateLimit: vi.fn(() => (_req, _res, next) => next()),
  createTransactionSignerBurstRateLimit: vi.fn(() => (_req, _res, next) => next()),
  createTransactionSignerRedisStore: vi.fn(() => ({})),
}));

import {
  DistributedReplayCache,
  RELEASE_REPLAY_CLAIM_SCRIPT,
  clearReplayCache,
  initDistributedReplayCache,
  verifyTransactionSignatureSecure,
} from "./transaction-signer.js";

const HASH = "c".repeat(64);

function createRedis() {
  return {
    set: vi.fn(async () => "OK"),
    get: vi.fn(async () => null),
    del: vi.fn(async () => 1),
    eval: vi.fn(async () => 1),
    exists: vi.fn(async () => 0),
  };
}

describe("transaction signer atomic reservations", () => {
  beforeEach(async () => {
    await clearReplayCache();
    initDistributedReplayCache(null);
    mocks.verify.mockReset();
    mocks.cache.get.mockReset().mockResolvedValue({ hit: false, result: null });
    mocks.cache.set.mockReset().mockResolvedValue(undefined);
    mocks.logger.warn.mockClear();
  });

  afterEach(async () => {
    await clearReplayCache();
    initDistributedReplayCache(null);
  });

  it("claims a hash with an owner token instead of a shared sentinel", async () => {
    const redis = createRedis();
    const cache = new DistributedReplayCache({ redisClient: redis, ttlMs: 10_000 });

    const first = await cache.claimWithOwner(HASH);
    expect(first.claimed).toBe(true);
    expect(first.token).toEqual(expect.any(String));
    expect(redis.set).toHaveBeenCalledWith(
      `ts_replay:${HASH}`,
      first.token,
      "EX",
      10,
      "NX",
    );

    redis.set.mockResolvedValueOnce(null);
    const second = await cache.claimWithOwner(HASH);
    expect(second).toEqual({ claimed: false, token: null });
  });

  it("releases only a reservation owned by the caller", async () => {
    const redis = createRedis();
    const cache = new DistributedReplayCache({ redisClient: redis });
    redis.eval.mockResolvedValueOnce(0);

    expect(await cache.release(HASH, "owner-token")).toBe(false);
    expect(redis.eval).toHaveBeenCalledWith(RELEASE_REPLAY_CLAIM_SCRIPT, {
      keys: [`ts_replay:${HASH}`],
      arguments: ["owner-token"],
    });

    expect(await cache.release(HASH, "owner-token")).toBe(true);
  });

  it("supports ioredis-style positional EVAL arguments", async () => {
    const redis = createRedis();
    redis.eval = vi.fn(async (script, firstArg) => {
      if (typeof firstArg === "object") throw new Error("node-redis signature unavailable");
      return 1;
    });
    const cache = new DistributedReplayCache({ redisClient: redis });

    expect(await cache.release(HASH, "owner-token")).toBe(true);
    expect(redis.eval).toHaveBeenLastCalledWith(
      RELEASE_REPLAY_CLAIM_SCRIPT,
      1,
      `ts_replay:${HASH}`,
      "owner-token",
    );
  });

  it("rolls back the reservation when cryptographic verification throws", async () => {
    const redis = createRedis();
    initDistributedReplayCache(redis);
    mocks.verify.mockRejectedValueOnce(new Error("Horizon unavailable"));

    const failed = await verifyTransactionSignatureSecure(HASH);
    expect(failed.valid).toBe(false);
    expect(redis.eval).toHaveBeenCalledWith(
      RELEASE_REPLAY_CLAIM_SCRIPT,
      expect.objectContaining({ keys: [`ts_replay:${HASH}`] }),
    );

    mocks.verify.mockResolvedValueOnce({ valid: true, signatureCount: 1 });
    const retried = await verifyTransactionSignatureSecure(HASH);
    expect(retried.valid).toBe(true);
  });

  it("releases the reservation for an invalid verification result", async () => {
    const redis = createRedis();
    initDistributedReplayCache(redis);
    mocks.verify.mockResolvedValue({ valid: false, reason: "threshold not met" });

    const result = await verifyTransactionSignatureSecure(HASH);
    expect(result.valid).toBe(false);
    expect(redis.eval).toHaveBeenCalled();
  });

  it("keeps a valid result when the verification cache write fails", async () => {
    initDistributedReplayCache(createRedis());
    mocks.verify.mockResolvedValue({ valid: true, thresholdMet: true });
    mocks.cache.set.mockRejectedValueOnce(new Error("cache unavailable"));

    const result = await verifyTransactionSignatureSecure(HASH);
    expect(result).toMatchObject({ valid: true });
  });

  it("deduplicates concurrent verifications of the same hash", async () => {
    mocks.verify.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { valid: true };
    });

    const results = await Promise.all([
      verifyTransactionSignatureSecure(HASH),
      verifyTransactionSignatureSecure(HASH),
    ]);

    expect(results.every(({ valid }) => valid)).toBe(true);
    expect(mocks.verify).toHaveBeenCalledTimes(1);
  });
});
