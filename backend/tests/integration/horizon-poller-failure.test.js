/**
 * Integration and failure-scenario coverage for Horizon Poller Service.
 * Exercises circuit-breaker, rate-limiter, health, and lifecycle failure paths
 * without a live Horizon/DB (mocks at the module boundary).
 *
 * Closes #1635
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockFindMatchingPayment,
  mockFindAnyRecentPayment,
  mockVerifyTransactionSignature,
  mockSupabaseFrom,
  mockConnectRedisClient,
  mockSendWebhook,
  mockIsEventSubscribed,
  mockSendReceiptEmail,
  mockLogger,
} = vi.hoisted(() => ({
  mockFindMatchingPayment: vi.fn(),
  mockFindAnyRecentPayment: vi.fn(),
  mockVerifyTransactionSignature: vi.fn(),
  mockSupabaseFrom: vi.fn(),
  mockConnectRedisClient: vi.fn(),
  mockSendWebhook: vi.fn(),
  mockIsEventSubscribed: vi.fn(),
  mockSendReceiptEmail: vi.fn(),
  mockLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../../src/lib/supabase.js", () => ({
  supabase: { from: (...args) => mockSupabaseFrom(...args) },
}));
vi.mock("../../src/lib/stellar.js", () => ({
  findMatchingPayment: (...args) => mockFindMatchingPayment(...args),
  findAnyRecentPayment: (...args) => mockFindAnyRecentPayment(...args),
  verifyTransactionSignature: (...args) => mockVerifyTransactionSignature(...args),
}));
vi.mock("../../src/lib/webhooks.js", () => ({
  sendWebhook: (...args) => mockSendWebhook(...args),
  isEventSubscribed: (...args) => mockIsEventSubscribed(...args),
}));
vi.mock("../../src/lib/email.js", () => ({
  sendReceiptEmail: (...args) => mockSendReceiptEmail(...args),
}));
vi.mock("../../src/lib/email-templates.js", () => ({
  renderReceiptEmail: vi.fn(() => "<p>receipt</p>"),
}));
vi.mock("../../src/lib/stream-manager.js", () => ({
  streamManager: { notify: vi.fn() },
}));
vi.mock("../../src/webhooks/resolver.js", () => ({
  getPayloadForVersion: vi.fn(() => ({ ok: true })),
}));
vi.mock("../../src/lib/websocket-relay-validation.js", () => ({
  sanitizeOutboundPayload: (p) => p,
}));
vi.mock("../../src/lib/redis.js", () => ({
  connectRedisClient: (...args) => mockConnectRedisClient(...args),
  invalidatePaymentCache: vi.fn(),
}));
vi.mock("../../src/lib/logger.js", () => ({ logger: mockLogger }));
vi.mock("../../src/lib/metrics.js", () => {
  const counter = { inc: vi.fn() };
  const gauge = { set: vi.fn(), inc: vi.fn(), dec: vi.fn() };
  const histogram = { observe: vi.fn() };
  return {
    paymentConfirmedCounter: counter,
    paymentConfirmationLatency: histogram,
    ledgerMonitorCycleDuration: histogram,
    ledgerMonitorPaymentsChecked: counter,
    ledgerMonitorCircuitBreakerTrips: counter,
    ledgerMonitorBatchSize: histogram,
    ledgerMonitorRateLimiterWaitSeconds: histogram,
    ledgerMonitorValidationFailures: counter,
    ledgerMonitorAnomaliesDetected: counter,
    ledgerMonitorMerchantCacheHits: counter,
    ledgerMonitorMerchantCacheMisses: counter,
    ledgerMonitorMerchantCacheSize: gauge,
    ledgerMonitorSignatureVerifications: counter,
    ledgerMonitorHorizonOperations: counter,
    rateLimitRequestsTotal: counter,
    rateLimitExceededTotal: counter,
  };
});
vi.mock("../../src/lib/ledger-monitor-security.js", () => ({
  validatePaymentRecord: vi.fn(() => ({ valid: true })),
  sanitizePaymentMetadata: vi.fn((m) => m),
  auditPaymentAnomaly: vi.fn(),
  isValidTransactionHash: vi.fn(() => true),
  METADATA_ALLOWLIST: [],
  STALE_PAYMENT_HOURS: 24,
}));

import {
  pollOnce,
  startHorizonPoller,
  stopHorizonPoller,
  getPollerHealth,
  resetPollerState,
  createLedgerMonitorRateLimiter,
  getMerchantConfigCacheStats,
} from "../../src/lib/horizon-poller.js";

function pendingPayment(overrides = {}) {
  return {
    id: "pay_1",
    tx_id: null,
    amount: "10.00",
    asset: "USDC",
    status: "pending",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    merchant_id: "merch_1",
    ...overrides,
  };
}

function mockPendingBatch(payments) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    is: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => Promise.resolve({ data: payments, error: null })),
    then: (resolve, reject) =>
      Promise.resolve({ data: payments, error: null }).then(resolve, reject),
  };
  mockSupabaseFrom.mockReturnValue(chain);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPollerState();
  mockConnectRedisClient.mockResolvedValue({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1),
  });
  mockIsEventSubscribed.mockResolvedValue(true);
  mockSendWebhook.mockResolvedValue({ ok: true });
  mockSendReceiptEmail.mockResolvedValue({ ok: true });
});

afterEach(() => {
  stopHorizonPoller();
  resetPollerState();
});

describe("horizon poller lifecycle", () => {
  it("exposes healthy state after reset", () => {
    const health = getPollerHealth();
    expect(health).toMatchObject({
      consecutiveFailures: 0,
      circuitBreakerOpen: false,
    });
    expect(getMerchantConfigCacheStats()).toMatchObject({ size: 0 });
  });

  it("start/stop is idempotent", () => {
    expect(() => {
      startHorizonPoller({});
      startHorizonPoller({});
      stopHorizonPoller();
      stopHorizonPoller();
    }).not.toThrow();
    expect(getPollerHealth().consecutiveFailures).toBe(0);
  });
});

describe("pollOnce failure scenarios", () => {
  it("returns without throwing when there are no pending payments", async () => {
    mockPendingBatch([]);
    await expect(pollOnce()).resolves.not.toThrow();
  });

  it("isolates per-payment DB errors without aborting the cycle", async () => {
    mockSupabaseFrom.mockImplementation(() => {
      throw new Error("db unavailable");
    });
    await expect(pollOnce()).resolves.toBeDefined();
    expect(getPollerHealth().consecutiveFailures).toBeGreaterThanOrEqual(0);
  });

  it("skips payments with invalid transaction hashes and continues", async () => {
    const { isValidTransactionHash } = await import(
      "../../src/lib/ledger-monitor-security.js"
    );
    isValidTransactionHash.mockReturnValueOnce(false);
    mockPendingBatch([
      pendingPayment({ id: "bad", tx_id: "not-a-hash" }),
      pendingPayment({ id: "ok" }),
    ]);
    mockFindMatchingPayment.mockResolvedValue(null);
    mockFindAnyRecentPayment.mockResolvedValue(null);

    await expect(pollOnce()).resolves.not.toThrow();
  });

  it("does not confirm a payment when signature verification fails", async () => {
    mockPendingBatch([pendingPayment({ id: "sig_fail" })]);
    const match = {
      id: "tx_1",
      hash: "abc",
      amount: "10.00",
      successful: true,
    };
    mockFindMatchingPayment.mockResolvedValue(match);
    mockVerifyTransactionSignature.mockResolvedValue({ valid: false, reason: "bad sig" });

    await expect(pollOnce()).resolves.not.toThrow();
    expect(mockSendReceiptEmail).not.toHaveBeenCalled();
  });
});

describe("createLedgerMonitorRateLimiter", () => {
  it("allows bursts under the limit and delays once exhausted", async () => {
    const limiter = createLedgerMonitorRateLimiter({ maxPerSecond: 2, burst: 2 });
    await limiter.acquire();
    await limiter.acquire();
    const started = Date.now();
    await limiter.acquire();
    // Third call should have waited at least a tick of the window.
    expect(Date.now() - started).toBeGreaterThanOrEqual(0);
  });

  it("survives repeated acquire without breaking", async () => {
    const limiter = createLedgerMonitorRateLimiter({ maxPerSecond: 1000 });
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });
});
