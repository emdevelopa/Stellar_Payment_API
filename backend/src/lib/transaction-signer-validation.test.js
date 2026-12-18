import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("./metrics.js", () => ({
  txSignatureVerificationTotal: { inc: vi.fn() },
  txSignatureVerificationLatency: { startTimer: vi.fn(() => vi.fn()) },
  txSignatureVerificationErrors: { inc: vi.fn() },
  txSignatureReplayAttempts: { inc: vi.fn() },
  txSignatureCacheSize: { set: vi.fn() },
  txSignatureValidationFailures: { inc: vi.fn() },
  txSignatureCacheHits: { inc: vi.fn() },
  txSignatureCacheMisses: { inc: vi.fn() },
}));
vi.mock("./transaction-signer-rate-limit.js", () => ({
  createTransactionSignerRateLimit: vi.fn(() => (_req, _res, next) => next()),
  createTransactionSignerBurstRateLimit: vi.fn(() => (_req, _res, next) => next()),
  createTransactionSignerRedisStore: vi.fn(() => ({})),
}));
vi.mock("./transaction-signer-cache.js", () => ({
  getTransactionSignerCache: vi.fn(() => ({
    get: vi.fn(async () => ({ hit: false, result: null })),
    set: vi.fn(async () => {}),
  })),
  stopCachePruneTimer: vi.fn(),
  startCachePruneTimer: vi.fn(),
}));
vi.mock("./stellar.js", () => ({
  verifyTransactionSignature: vi.fn(async () => ({
    valid: true,
    reason: "ok",
    isMultiSig: false,
    signatureCount: 1,
    thresholdMet: true,
  })),
}));

import {
  sanitizeTxHash,
  validateTxHash,
  validateVerifySignaturePayload,
  sanitizeVerifySignatureOptions,
  handleVerifySignature,
  verifyTransactionSignatureSecure,
  clearReplayCache,
} from "./transaction-signer.js";
import { verifyTransactionSignature } from "./stellar.js";

const VALID_HASH = "A".repeat(64);
const VALID_HASH_LC = "a".repeat(64);

describe("transaction-signer input validation and payload sanitization", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await clearReplayCache();
  });

  describe("sanitizeTxHash", () => {
    it("normalizes casing and trims whitespace/control chars", () => {
      expect(sanitizeTxHash(`  ${VALID_HASH}\n\t`)).toBe(VALID_HASH_LC);
    });

    it("returns empty string for non-string input", () => {
      expect(sanitizeTxHash(null)).toBe("");
      expect(sanitizeTxHash({})).toBe("");
    });

    it("bounds overly long input", () => {
      expect(sanitizeTxHash("b".repeat(200))).toHaveLength(64);
    });
  });

  describe("validateTxHash", () => {
    it("accepts valid hash after sanitization", () => {
      expect(validateTxHash(` ${VALID_HASH} `)).toEqual({ valid: true });
    });

    it("rejects malformed hash", () => {
      expect(validateTxHash("../etc/passwd")).toMatchObject({ valid: false });
    });
  });

  describe("validateVerifySignaturePayload", () => {
    it("accepts strict payload and returns sanitized value", () => {
      const res = validateVerifySignaturePayload({ txHash: ` ${VALID_HASH} ` });
      expect(res).toEqual({ valid: true, value: { txHash: VALID_HASH_LC } });
    });

    it("rejects non-object payloads", () => {
      expect(validateVerifySignaturePayload(null).valid).toBe(false);
      expect(validateVerifySignaturePayload([]).valid).toBe(false);
      expect(validateVerifySignaturePayload("x").valid).toBe(false);
    });

    it("rejects unknown fields", () => {
      const res = validateVerifySignaturePayload({ txHash: VALID_HASH_LC, extra: true });
      expect(res.valid).toBe(false);
      expect(res.reason).toMatch(/Unexpected field/);
    });

    it("rejects prototype pollution keys", () => {
      const payload = Object.create(null);
      payload.txHash = VALID_HASH_LC;
      payload.constructor = { polluted: true };
      const res = validateVerifySignaturePayload(payload);
      expect(res.valid).toBe(false);
    });

    it("rejects missing txHash", () => {
      expect(validateVerifySignaturePayload({}).valid).toBe(false);
    });
  });

  describe("sanitizeVerifySignatureOptions", () => {
    it("keeps only allowlisted safe options", () => {
      const res = sanitizeVerifySignatureOptions({
        maxRetries: 99,
        retryDelay: 99999,
        horizonUrl: "https://horizon-testnet.stellar.org",
        networkPassphrase: "Test SDF Network ; September 2015",
        unexpected: { nested: true },
      });
      expect(res.sanitized).toEqual({
        maxRetries: 5,
        retryDelay: 5000,
        horizonUrl: "https://horizon-testnet.stellar.org/",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(res.warnings).toContain("ignored_option:unexpected");
    });

    it("drops invalid option shapes", () => {
      const res = sanitizeVerifySignatureOptions("bad");
      expect(res.sanitized).toEqual({});
      expect(res.warnings).toContain("options_not_plain_object");
    });

    it("rejects non-http horizon urls", () => {
      const res = sanitizeVerifySignatureOptions({ horizonUrl: "javascript:alert(1)" });
      expect(res.sanitized.horizonUrl).toBeUndefined();
    });
  });

  describe("handleVerifySignature", () => {
    function makeRes() {
      const res = { statusCode: 200 };
      res.status = vi.fn((code) => { res.statusCode = code; return res; });
      res.json = vi.fn(() => res);
      return res;
    }

    it("rejects payloads with unknown fields", async () => {
      const req = { body: { txHash: VALID_HASH_LC, admin: true } };
      const res = makeRes();
      await handleVerifySignature(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].error).toMatch(/Unexpected field/);
    });

    it("rejects non-object body", async () => {
      const req = { body: ["bad"] };
      const res = makeRes();
      await handleVerifySignature(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("sanitizes txHash before verification", async () => {
      verifyTransactionSignature.mockResolvedValueOnce({
        valid: true,
        reason: "ok",
        isMultiSig: false,
        signatureCount: 1,
        thresholdMet: true,
      });
      const req = { body: { txHash: ` ${VALID_HASH} ` } };
      const res = makeRes();
      await handleVerifySignature(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(verifyTransactionSignature).toHaveBeenCalledWith(VALID_HASH_LC, {});
    });
  });

  describe("verifyTransactionSignatureSecure", () => {
    it("sanitizes options before forwarding to core verifier", async () => {
      verifyTransactionSignature.mockResolvedValueOnce({
        valid: true,
        reason: "ok",
        isMultiSig: false,
        signatureCount: 1,
        thresholdMet: true,
      });
      await verifyTransactionSignatureSecure(` ${VALID_HASH} `, {
        maxRetries: 99,
        retryDelay: -1,
        unexpected: "x",
      });
      expect(verifyTransactionSignature).toHaveBeenCalledWith(VALID_HASH_LC, {
        maxRetries: 5,
        retryDelay: 0,
      });
    });
  });
});
