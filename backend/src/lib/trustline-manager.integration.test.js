/**
 * Complete integration test and failure scenario coverage for the
 * Stellar Trustline Lifecycle Manager (issue #1703).
 *
 * Exercises end-to-end interactions across:
 *   - Express trustlines routes + request validation + rate limiting
 *   - TrustlineManager orchestration (mutex, single-flight, verifier, recovery, optimizer)
 *   - Cryptographic verification, asset/issuer/limit checks, cache safety
 *   - Circuit breaker state transitions, DLQ, timeouts, and fallback handling
 *   - Atomic PostgreSQL transaction & advisory-lock audit lifecycle
 *   - Prometheus metrics and structured logging
 */

import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const {
  mockPool,
  mockQueryWithRetry,
  mockVerifyTransactionSignature,
  mockWithHorizonRetry,
  mockIsValidStellarAccountId,
  mockIsValidAssetCode,
  mockHorizonServer,
  mockTransactionCtor,
  mockRequireApiKeyAuth,
  mockConnectRedisClient,
  mockLogger,
} = vi.hoisted(() => ({
  mockPool: { connect: vi.fn() },
  mockQueryWithRetry: vi.fn(),
  mockVerifyTransactionSignature: vi.fn(),
  mockWithHorizonRetry: vi.fn(),
  mockIsValidStellarAccountId: vi.fn(),
  mockIsValidAssetCode: vi.fn(),
  mockHorizonServer: vi.fn().mockImplementation(() => ({
    transactions: () => ({
      transaction: vi.fn(() => ({ call: vi.fn() })),
    }),
  })),
  mockTransactionCtor: vi.fn(),
  mockAuthMiddleware: (req, _res, next) => {
    req.merchant = { id: "merchant-1703", metadata: { tier: "basic" } };
    next();
  },
  mockRequireApiKeyAuth: vi.fn(),
  mockConnectRedisClient: vi.fn(),
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("./db.js", () => ({
  pool: mockPool,
  queryWithRetry: mockQueryWithRetry,
}));

vi.mock("./stellar.js", () => ({
  verifyTransactionSignature: mockVerifyTransactionSignature,
  withHorizonRetry: mockWithHorizonRetry,
  isValidStellarAccountId: mockIsValidStellarAccountId,
  isValidAssetCode: mockIsValidAssetCode,
}));

vi.mock("./rate-limit.js", () => ({
  createRedisRateLimitStore: vi.fn(() => undefined),
  RATE_LIMIT_REDIS_PREFIX: "rl:",
}));

vi.mock("./auth.js", () => ({
  requireApiKeyAuth: () => (req, _res, next) => {
    req.merchant = { id: "merchant-1703", metadata: { tier: "basic" } };
    next();
  },
}));

vi.mock("./redis.js", () => ({
  connectRedisClient: mockConnectRedisClient,
}));

vi.mock("./logger.js", () => ({
  logger: mockLogger,
}));

vi.mock("stellar-sdk", () => ({
  Horizon: { Server: mockHorizonServer },
  Networks: {
    PUBLIC: "Public Global Stellar Network ; September 2015",
    TESTNET: "Test SDF Network ; September 2015",
  },
  Transaction: mockTransactionCtor,
}));

import {
  TrustlineErrorRecovery,
  TrustlineManager,
  TrustlineQueryOptimizer,
  TrustlineRateLimiter,
  TrustlineSignatureVerifier,
  trustlineManager,
} from "./trustline-manager.js";
import {
  resetTrustlineManagerMetrics,
  trustlineDeadLetterQueueEntriesTotal,
  trustlineErrorRecoveryTotal,
  trustlineRateLimitRejectionsTotal,
  trustlineSignatureVerificationCacheHits,
  trustlineSignatureVerificationsTotal,
  trustlineSingleFlightJoinsTotal,
  trustlineTransactionsTotal,
} from "./trustline-manager-metrics.js";
import trustlinesRouter, { _resetRateLimiters } from "../routes/trustlines.js";

const ISSUER_G = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const TRUSTOR_G = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const MERCHANT_ID = "merchant-1703";
const TX_HASH = "a".repeat(64);

function createInMemoryAuditPool() {
  const rows = [];
  let nextId = 1;

  return {
    rows,
    connect: vi.fn(async () => ({
      query: vi.fn(async (sql, params = []) => {
        if (sql.startsWith("SELECT id, created_at")) {
          const [merchantId, txHash, operationType] = params;
          const match = rows.find(
            (r) =>
              r.merchant_id === merchantId &&
              r.tx_hash === txHash &&
              r.operation_type === operationType,
          );
          return { rows: match ? [{ id: match.id, created_at: match.created_at }] : [] };
        }
        if (sql.startsWith("INSERT INTO trustline_verifications")) {
          const [merchantId, txHash, operationType] = params;
          const row = {
            id: `audit-${nextId++}`,
            merchant_id: merchantId,
            tx_hash: txHash,
            operation_type: operationType,
            created_at: "2026-12-18T10:00:00.000Z",
            params,
          };
          rows.push(row);
          return { rows: [{ id: row.id, created_at: row.created_at }] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    })),
  };
}

function createApp(merchant = { id: MERCHANT_ID, metadata: { tier: "basic" } }) {
  mockRequireApiKeyAuth.mockReturnValue((req, _res, next) => {
    req.merchant = merchant;
    next();
  });
  const app = express();
  app.use(express.json());
  app.use("/trustlines", trustlinesRouter);
  return app;
}

async function getCounterValue(counter, labels = {}) {
  const { values } = await counter.get();
  const match = values.find((v) =>
    Object.entries(labels).every(([k, val]) => v.labels[k] === val),
  );
  return match ? match.value : 0;
}

function mockValidChangeTrust({
  assetCode = "USDC",
  assetIssuer = ISSUER_G,
  limit = "10000",
} = {}) {
  mockVerifyTransactionSignature.mockResolvedValue({
    valid: true,
    reason: "Signature verification passed",
    isMultiSig: false,
    signatureCount: 1,
    thresholdMet: true,
  });
  mockWithHorizonRetry.mockResolvedValue({ envelope_xdr: "mock-xdr" });
  mockTransactionCtor.mockImplementation(() => ({
    operations: [
      {
        type: "changeTrust",
        asset: {
          isNative: () => false,
          getCode: () => assetCode,
          getIssuer: () => assetIssuer,
        },
        limit,
      },
    ],
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetRateLimiters();
  resetTrustlineManagerMetrics();
  TrustlineErrorRecovery.resetCircuitBreaker();
  TrustlineErrorRecovery.drainDeadLetterQueue();
  TrustlineRateLimiter.resetViolationMetrics();
  trustlineManager.signatureVerifier.clearCache();

  mockIsValidAssetCode.mockReturnValue(true);
  mockIsValidStellarAccountId.mockReturnValue(true);
  mockConnectRedisClient.mockResolvedValue(null);
  delete process.env.INTERNAL_SERVICE_TOKEN;
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.INTERNAL_SERVICE_TOKEN;
});

describe("Trustline Lifecycle Manager — End-to-End Route & Lifecycle Integration", () => {
  test("verifies changeTrust over HTTP, records atomic audit once, and deduplicates replay", async () => {
    const auditPool = createInMemoryAuditPool();
    mockPool.connect.mockImplementation(auditPool.connect);
    mockValidChangeTrust({ assetCode: "USDC", limit: "5000" });

    const app = createApp();
    const first = await request(app)
      .post(`/trustlines/verify/${TX_HASH}`)
      .send({ expectedOperation: "changeTrust" });

    expect(first.status).toBe(200);
    expect(first.body.verification).toMatchObject({
      valid: true,
      trustlineSpecific: true,
      operationType: "changeTrust",
      assetCode: "USDC",
      assetIssuer: ISSUER_G,
      limit: "5000",
    });
    expect(first.body.audit).toMatchObject({
      recorded: true,
      deduplicated: false,
      id: "audit-1",
    });
    expect(auditPool.rows).toHaveLength(1);

    // Replay hits verification cache + DB advisory-lock deduplication
    const second = await request(app)
      .post(`/trustlines/verify/${TX_HASH}`)
      .send({ expectedOperation: "changeTrust" });

    expect(second.status).toBe(200);
    expect(second.body.audit).toMatchObject({
      recorded: true,
      deduplicated: true,
      id: "audit-1",
    });
    expect(auditPool.rows).toHaveLength(1);
    expect(mockVerifyTransactionSignature).toHaveBeenCalledTimes(1);
    expect(await getCounterValue(trustlineSignatureVerificationCacheHits)).toBe(1);
    expect(await getCounterValue(trustlineTransactionsTotal, { outcome: "committed" })).toBe(2);
  });

  test("coalesces concurrent Horizon verifications and serializes audit writes", async () => {
    const auditPool = createInMemoryAuditPool();
    mockPool.connect.mockImplementation(auditPool.connect);

    let releaseSignatureCheck;
    mockVerifyTransactionSignature.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSignatureCheck = () =>
            resolve({
              valid: true,
              reason: "Multi-sig threshold met",
              isMultiSig: true,
              signatureCount: 2,
              thresholdMet: true,
            });
        }),
    );
    mockWithHorizonRetry.mockResolvedValue({ envelope_xdr: "mock-xdr" });
    mockTransactionCtor.mockImplementation(() => ({
      operations: [
        {
          type: "allowTrust",
          assetCode: "EURC",
          source: ISSUER_G,
          trustor: TRUSTOR_G,
        },
      ],
    }));

    const manager = new TrustlineManager();
    const first = manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH, {
      expectedOperation: "allowTrust",
    });
    await vi.waitFor(() => expect(typeof releaseSignatureCheck).toBe("function"));

    // Concurrent verification on a different merchant for the same txHash joins single-flight
    const secondDirect = manager.signatureVerifier.verifyTrustlineSignature(TX_HASH, {
      expectedOperation: "allowTrust",
    });
    // Same merchant & txHash waits on keyed mutex
    const sameMerchantReplay = manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH, {
      expectedOperation: "allowTrust",
    });

    releaseSignatureCheck();
    const [r1, r2, r3] = await Promise.all([first, secondDirect, sameMerchantReplay]);

    expect(r1.verification.valid).toBe(true);
    expect(r1.audit).toMatchObject({ recorded: true, deduplicated: false });
    expect(r2.valid).toBe(true);
    expect(r3.audit).toMatchObject({ recorded: true, deduplicated: true, id: r1.audit.id });
    expect(mockVerifyTransactionSignature).toHaveBeenCalledTimes(1);
    expect(await getCounterValue(trustlineSingleFlightJoinsTotal)).toBe(1);
    expect(manager.getConcurrencyStats()).toEqual({
      locks: { keys: 0, held: 0, waiting: 0 },
      inFlightVerifications: 0,
    });
  });

  test("serves config, stats, asset payments, and health endpoints cleanly", async () => {
    mockQueryWithRetry.mockImplementation(async (sql) => {
      if (sql.includes("FROM merchants m")) {
        return { rows: [{ id: MERCHANT_ID, allowed_issuers: [ISSUER_G] }] };
      }
      if (sql.includes("WITH asset_stats")) {
        return { rows: [{ asset: "USDC", total_payments: 5 }] };
      }
      if (sql.includes("GROUP BY p.asset")) {
        return { rows: [{ asset: "USDC", payment_count: 5 }] };
      }
      return { rows: [{ id: "pay-1", asset: "USDC" }] };
    });

    const app = createApp();
    const configRes = await request(app).get("/trustlines/config");
    expect(configRes.status).toBe(200);
    expect(configRes.body.merchantId).toBe(MERCHANT_ID);
    expect(configRes.body.config.merchant.id).toBe(MERCHANT_ID);

    const statsRes = await request(app).get("/trustlines/stats?timeframe=7%20days");
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.timeframe).toBe("7 days");

    const paymentsRes = await request(app).get(
      `/trustlines/assets/USDC/payments?assetIssuer=${ISSUER_G}&limit=25&offset=5`,
    );
    expect(paymentsRes.status).toBe(200);
    expect(paymentsRes.body.payments).toHaveLength(1);

    const healthRes = await request(app).get("/trustlines/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe("healthy");
  });
});

describe("Trustline Lifecycle Manager — Security & Input Failure Scenarios", () => {
  test("rejects malformed HTTP params and invalid changeTrust assets/limits safely", async () => {
    const app = createApp();
    const badHash = await request(app).post("/trustlines/verify/not-a-hex-hash").send({});
    expect(badHash.status).toBe(400);
    expect(badHash.body.error).toBe("Validation failed");

    const verifier = new TrustlineSignatureVerifier();
    const blankHashResult = await verifier.verifyTrustlineSignature("   ");
    expect(blankHashResult.valid).toBe(false);
    expect(blankHashResult.reason).toContain("Invalid transaction hash");

    // Liquidity pool share / malformed asset without getCode/getIssuer
    mockVerifyTransactionSignature.mockResolvedValue({
      valid: true,
      reason: "ok",
      isMultiSig: false,
      signatureCount: 1,
      thresholdMet: true,
    });
    mockWithHorizonRetry.mockResolvedValue({ envelope_xdr: "mock-xdr" });
    mockTransactionCtor.mockImplementation(() => ({
      operations: [
        {
          type: "changeTrust",
          asset: { isNative: () => false },
          limit: "100",
        },
      ],
    }));

    const lpResult = await verifier.verifyTrustlineSignature(TX_HASH, { skipCache: true });
    expect(lpResult.valid).toBe(false);
    expect(lpResult.reason).toContain("Unsupported asset type");

    // Negative trustline limit
    mockTransactionCtor.mockImplementation(() => ({
      operations: [
        {
          type: "changeTrust",
          asset: {
            isNative: () => false,
            getCode: () => "USDC",
            getIssuer: () => ISSUER_G,
          },
          limit: "-10",
        },
      ],
    }));

    const negLimitResult = await verifier.verifyTrustlineSignature(TX_HASH, { skipCache: true });
    expect(negLimitResult.valid).toBe(false);
    expect(negLimitResult.reason).toContain("Invalid trustline limit");

    // Native XLM trustline rejection
    mockTransactionCtor.mockImplementation(() => ({
      operations: [
        {
          type: "changeTrust",
          asset: { isNative: () => true },
          limit: "100",
        },
      ],
    }));
    const nativeResult = await verifier.verifyTrustlineSignature(TX_HASH, { skipCache: true });
    expect(nativeResult.valid).toBe(false);
    expect(nativeResult.reason).toContain("Native asset trustlines are not allowed");
  });

  test("records audit trail even when basic signature verification fails and logs unexpected errors", async () => {
    const auditPool = createInMemoryAuditPool();
    mockPool.connect.mockImplementation(auditPool.connect);
    mockVerifyTransactionSignature.mockResolvedValue({
      valid: false,
      reason: "Signature threshold not met",
      isMultiSig: true,
      signatureCount: 1,
      thresholdMet: false,
    });

    const manager = new TrustlineManager();
    const res = await manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH);

    expect(res.verification.valid).toBe(false);
    expect(res.audit).toMatchObject({ recorded: true, deduplicated: false });
    expect(auditPool.rows).toHaveLength(1);
    expect(
      await getCounterValue(trustlineSignatureVerificationsTotal, { outcome: "invalid" }),
    ).toBe(1);

    mockVerifyTransactionSignature.mockRejectedValueOnce(new Error("unexpected crypto panic"));
    const errRes = await manager.signatureVerifier.verifyTrustlineSignature(TX_HASH, {
      skipCache: true,
    });
    expect(errRes.valid).toBe(false);
    expect(errRes.reason).toContain("unexpected crypto panic");
    expect(mockLogger.error).toHaveBeenCalled();
    expect(
      await getCounterValue(trustlineSignatureVerificationsTotal, { outcome: "error" }),
    ).toBe(1);
  });

  test("prevents stale cache writes if clearCache runs while verification is in flight", async () => {
    const verifier = new TrustlineSignatureVerifier();
    let resolveInFlight;
    mockVerifyTransactionSignature.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlight = () =>
            resolve({
              valid: true,
              reason: "ok",
              isMultiSig: false,
              signatureCount: 1,
              thresholdMet: true,
            });
        }),
    );
    mockWithHorizonRetry.mockResolvedValue({ envelope_xdr: "mock-xdr" });
    mockTransactionCtor.mockImplementation(() => ({
      operations: [
        {
          type: "changeTrust",
          asset: {
            isNative: () => false,
            getCode: () => "USDC",
            getIssuer: () => ISSUER_G,
          },
          limit: "100",
        },
      ],
    }));

    const pending = verifier.verifyTrustlineSignature(TX_HASH);
    await Promise.resolve();
    verifier.clearCache();
    resolveInFlight();
    await pending;

    expect(verifier.verificationCache.size).toBe(0);
  });

  test("enforces burst/verify rate limits, constant-time internal bypass, and Redis fallback", async () => {
    process.env.INTERNAL_SERVICE_TOKEN = "super-secret-internal-token";
    expect(
      TrustlineRateLimiter.isInternalService({
        headers: { "x-internal-service-token": "super-secret-internal-token" },
      }),
    ).toBe(true);
    expect(
      TrustlineRateLimiter.isInternalService({
        headers: { "x-internal-service-token": "wrong" },
      }),
    ).toBe(false);
    expect(
      TrustlineRateLimiter.isInternalService({
        headers: { "x-internal-service-token": "super-secret-internal-tokex" },
      }),
    ).toBe(false);

    // Rate-limit violation handler increments metrics + tracks violations
    let capturedHandler;
    const limiter = TrustlineRateLimiter.createTrustlineBurstRateLimit({
      rateLimitFactory: (opts) => {
        capturedHandler = opts.handler;
        return (_req, _res, next) => next();
      },
    });
    expect(typeof limiter).toBe("function");
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    capturedHandler(
      { merchant: { id: MERCHANT_ID }, headers: {}, ip: "127.0.0.1" },
      { status },
      vi.fn(),
      { statusCode: 429, message: { error: "Burst limit exceeded" } },
    );
    expect(status).toHaveBeenCalledWith(429);
    expect(await getCounterValue(trustlineRateLimitRejectionsTotal, { limiter: "burst" })).toBe(1);
    expect(
      TrustlineRateLimiter.getRateLimitViolationMetrics()[`trustline:ops:merchant:${MERCHANT_ID}`]
        .count,
    ).toBe(1);

    // Route degrades gracefully when Redis fails to connect
    mockConnectRedisClient.mockRejectedValueOnce(new Error("redis ECONNREFUSED"));
    mockPool.connect.mockImplementation(createInMemoryAuditPool().connect);
    mockValidChangeTrust();
    const app = createApp();
    const res = await request(app).post(`/trustlines/verify/${TX_HASH}`).send({});
    expect(res.status).toBe(200);
  });
});

describe("Trustline Lifecycle Manager — Error Recovery, Circuit Breaker, DLQ & DB Failure Scenarios", () => {
  test("exhausts retries on transient failures, pushes to DLQ, and trips/recovers circuit breaker", async () => {
    vi.spyOn(TrustlineErrorRecovery, "sleep").mockResolvedValue(undefined);
    const context = "horizon-integration-ctx";

    // Trip circuit breaker across 5 terminal retryable failures (each exhausts 3 attempts)
    const networkErr = Object.assign(new Error("network timeout from horizon"), { status: 503 });
    for (let i = 0; i < 5; i++) {
      await expect(
        TrustlineErrorRecovery.executeWithRecovery(
          () => Promise.reject(networkErr),
          context,
        ),
      ).rejects.toThrow("failed after 3 attempts");
    }

    const dlq = TrustlineErrorRecovery.getDeadLetterQueue();
    expect(dlq).toHaveLength(5);
    expect(dlq[0]).toMatchObject({
      context,
      errorType: "network",
      retryable: true,
      attempts: 3,
    });
    expect(await getCounterValue(trustlineDeadLetterQueueEntriesTotal, { error_type: "network" })).toBe(5);
    expect(await getCounterValue(trustlineErrorRecoveryTotal, { context, outcome: "failure" })).toBe(5);
    expect(mockLogger.warn).toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalled();

    // Open breaker rejects immediately without calling operation, and isolates other contexts
    const blockedOp = vi.fn();
    await expect(
      TrustlineErrorRecovery.executeWithRecovery(blockedOp, context),
    ).rejects.toMatchObject({ isCircuitBreakerOpen: true, status: 503 });
    expect(blockedOp).not.toHaveBeenCalled();

    await expect(
      TrustlineErrorRecovery.executeWithRecovery(async () => "unrelated-ok", "other-ctx"),
    ).resolves.toBe("unrelated-ok");

    // Fallback runs when breaker is open; fallback failure logs warning and throws cbError
    await expect(
      TrustlineErrorRecovery.executeWithRecovery(blockedOp, context, {
        fallback: async () => "degraded-cache",
      }),
    ).resolves.toBe("degraded-cache");
    await expect(
      TrustlineErrorRecovery.executeWithRecovery(blockedOp, context, {
        fallback: async () => {
          throw new Error("cache down");
        },
      }),
    ).rejects.toMatchObject({ isCircuitBreakerOpen: true, status: 503 });

    // Advance past CIRCUIT_BREAKER_TIMEOUT_MS -> half-open probe succeeds and closes breaker
    const originalNow = Date.now;
    const base = originalNow();
    vi.spyOn(Date, "now").mockReturnValue(base + 31_000);
    await expect(
      TrustlineErrorRecovery.executeWithRecovery(async () => "probe-ok", context),
    ).resolves.toBe("probe-ok");
    vi.spyOn(Date, "now").mockRestore();

    const metrics = TrustlineErrorRecovery.getCircuitBreakerMetrics()[context];
    expect(metrics.state).toBe("closed");
    expect(metrics.failures).toBe(0);
    expect(metrics.metrics.totalRecoveries).toBe(1);
    expect(TrustlineErrorRecovery.getRecoverySuccessRate(context)).toBeCloseTo(100 / 6, 1);
  });

  test("preserves verification result when audit DB fails inside verifyAndRecordTrustline", async () => {
    mockValidChangeTrust();
    mockPool.connect.mockRejectedValueOnce(new Error("pg connection refused"));

    const manager = new TrustlineManager();
    const res = await manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH);

    expect(res.verification.valid).toBe(true);
    expect(res.audit).toMatchObject({
      recorded: false,
      code: "CONNECTION_FAILED",
    });
    expect(res.audit.error).toContain("pg connection refused");
    expect(mockLogger.error).toHaveBeenCalled();
  });

  test("sanitizes SQL pagination, timeframe whitelist, and handles createOptimizedIndexes failures", async () => {
    mockQueryWithRetry.mockResolvedValue({ rows: [] });

    await TrustlineQueryOptimizer.findPaymentsByAsset(MERCHANT_ID, "USDC", "", {
      limit: 50_000,
      offset: -20,
      status: "confirmed",
    });
    const [, findParams] = mockQueryWithRetry.mock.calls[0];
    expect(findParams).toEqual([MERCHANT_ID, "USDC", "confirmed", 1000, 0]);

    await TrustlineQueryOptimizer.getPaymentStatsByAsset(
      MERCHANT_ID,
      "1 day; DROP TABLE payments;--",
    );
    const [, statsParams] = mockQueryWithRetry.mock.calls[1];
    expect(statsParams[1]).toBe("24 hours");

    // Non-network index failure is recorded without aborting remaining indexes
    mockQueryWithRetry.mockReset();
    mockQueryWithRetry
      .mockRejectedValueOnce(new Error("index already exists"))
      .mockResolvedValue({ rows: [] });
    const indexResults = await TrustlineQueryOptimizer.createOptimizedIndexes();
    expect(indexResults[0].success).toBe(false);
    expect(indexResults[0].error).toContain("index already exists");
    expect(indexResults.slice(1).every((r) => r.success)).toBe(true);
  });
});
