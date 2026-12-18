import { describe, it, expect, vi, beforeEach } from "vitest";
import * as StellarSdk from "stellar-sdk";
import { createHash } from "node:crypto";

// Replace the DB module entirely so no pg.Pool is created and queries are
// observable. isRetryablePoolError drives the error-recovery branch (#592).
vi.mock("./db.js", () => ({
  queryWithRetry: vi.fn(),
  isRetryablePoolError: vi.fn(() => false),
}));

import { queryWithRetry, isRetryablePoolError } from "./db.js";
import {
  buildSignaturePayload,
  verifyCustomerSignature,
  putCustomer,
  getCustomer,
  deleteCustomer,
  KycError,
  sep12KycDlq,
  sep12DlqKey,
  recoverSep12KycDlq,
  scheduleSep12KycRecovery,
  resetSep12KycRecoveryForTests,
  sep12KycRegister,
  resetSep12KycMetrics,
  isSep12KycRetryable,
} from "./sep12-kyc.js";

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function signRequest(keypair, { account, memo = "", timestamp, fields, operation }) {
  const payload = buildSignaturePayload({ account, memo, timestamp, fields, operation });
  const hash = createHash("sha256").update(payload).digest();
  return keypair.sign(hash).toString("base64");
}

const goodFields = {
  first_name: "Ada",
  last_name: "Lovelace",
  email_address: "ada@example.com",
};

beforeEach(() => {
  vi.clearAllMocks();
  isRetryablePoolError.mockReturnValue(false);
});

// ---------------------------------------------------------------------------
// #590 — signature verification
// ---------------------------------------------------------------------------

describe("verifyCustomerSignature (#590)", () => {
  it("accepts a valid signature from the account holder", () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: goodFields });

    expect(
      verifyCustomerSignature({ account, timestamp, fields: goodFields, signature }),
    ).toEqual({ valid: true });
  });

  it("rejects a signature over tampered fields", () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: goodFields });

    const result = verifyCustomerSignature({
      account,
      timestamp,
      fields: { ...goodFields, email_address: "attacker@example.com" },
      signature,
    });
    expect(result).toMatchObject({ valid: false, reason: "signature_mismatch" });
  });

  it("rejects a stale timestamp (replay protection)", () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds() - 10_000;
    const signature = signRequest(kp, { account, timestamp, fields: goodFields });

    expect(
      verifyCustomerSignature({ account, timestamp, fields: goodFields, signature }),
    ).toMatchObject({ valid: false, reason: "stale_or_invalid_timestamp" });
  });

  it("rejects a signature from a different key", () => {
    const kp = StellarSdk.Keypair.random();
    const other = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(other, { account, timestamp, fields: goodFields });

    expect(
      verifyCustomerSignature({ account, timestamp, fields: goodFields, signature }),
    ).toMatchObject({ valid: false, reason: "signature_mismatch" });
  });

  it("rejects when the signature is missing", () => {
    const kp = StellarSdk.Keypair.random();
    expect(
      verifyCustomerSignature({
        account: kp.publicKey(),
        timestamp: nowSeconds(),
        fields: goodFields,
        signature: "",
      }),
    ).toMatchObject({ valid: false, reason: "missing_signature_fields" });
  });
});

// ---------------------------------------------------------------------------
// putCustomer — upsert (#591), validation/security (#593), auth (#590)
// ---------------------------------------------------------------------------

describe("putCustomer", () => {
  it("upserts in a single parameterised round trip and returns status", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: goodFields });

    queryWithRetry.mockResolvedValue({ rows: [{ id: "rec-1", status: "ACCEPTED" }] });

    const result = await putCustomer({ account, timestamp, signature, fields: goodFields });
    expect(result).toEqual({ id: "rec-1", status: "ACCEPTED" });

    expect(queryWithRetry).toHaveBeenCalledTimes(1);
    const [sql, params] = queryWithRetry.mock.calls[0];
    expect(sql).toContain("ON CONFLICT (stellar_account, memo)");
    // Parameterised: values are bound, not interpolated (#593 — SQLi safe).
    expect(params).toEqual([account, "", JSON.stringify(goodFields), "ACCEPTED", timestamp]);
  });

  it("rejects a stale write that loses the signed_at guard with 409", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: goodFields });

    queryWithRetry.mockResolvedValue({ rows: [] });

    await expect(
      putCustomer({ account, timestamp, signature, fields: goodFields }),
    ).rejects.toMatchObject({ code: "STALE_REQUEST", httpStatus: 409 });
  });

  it("handles a null input and non-string memo without a TypeError", async () => {
    await expect(putCustomer(null)).rejects.toMatchObject({ httpStatus: 400 });
    const account = StellarSdk.Keypair.random().publicKey();
    await expect(putCustomer({ account, memo: ["x"] })).rejects.toMatchObject({
      code: "INVALID_MEMO",
    });
    await expect(getCustomer({ account, memo: { a: 1 } })).rejects.toMatchObject({
      code: "INVALID_MEMO",
    });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });

  it("rejects an invalid signature with 401 and never touches the DB", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();

    await expect(
      putCustomer({ account, timestamp, signature: "AAAA", fields: goodFields }),
    ).rejects.toMatchObject({ code: "SIGNATURE_INVALID", httpStatus: 401 });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });

  it("rejects unknown/invalid fields with 400", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const fields = { email_address: "not-an-email" };
    const signature = signRequest(kp, { account, timestamp, fields });

    await expect(
      putCustomer({ account, timestamp, signature, fields }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", httpStatus: 400 });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });

  it("rejects a malformed Stellar account with 400", async () => {
    await expect(
      putCustomer({ account: "not-a-key", timestamp: nowSeconds(), signature: "x", fields: {} }),
    ).rejects.toMatchObject({ code: "INVALID_ACCOUNT", httpStatus: 400 });
  });

  it("marks status NEEDS_INFO when core fields are missing", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const fields = { first_name: "Ada" };
    const signature = signRequest(kp, { account, timestamp, fields });

    queryWithRetry.mockResolvedValue({ rows: [{ id: "rec-2", status: "NEEDS_INFO" }] });
    await putCustomer({ account, timestamp, signature, fields });
    expect(queryWithRetry.mock.calls[0][1][3]).toBe("NEEDS_INFO");
  });
});

// ---------------------------------------------------------------------------
// getCustomer / deleteCustomer
// ---------------------------------------------------------------------------

function signedGet(kp, memo = "") {
  const account = kp.publicKey();
  const timestamp = nowSeconds();
  const signature = signRequest(kp, { account, memo, timestamp, fields: {}, operation: "get" });
  return { account, memo, timestamp, signature };
}

describe("getCustomer", () => {
  it("returns the mapped record on a hit", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    queryWithRetry.mockResolvedValue({
      rows: [
        {
          id: "rec-1",
          stellar_account: account,
          memo: "",
          fields: goodFields,
          status: "ACCEPTED",
          created_at: "2026-05-27T00:00:00Z",
          updated_at: "2026-05-27T00:00:00Z",
        },
      ],
    });

    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: {}, operation: "get" });
    const result = await getCustomer({ account, timestamp, signature });
    expect(result).toMatchObject({ id: "rec-1", account, status: "ACCEPTED" });
    const [sql] = queryWithRetry.mock.calls[0];
    expect(sql).toContain("WHERE stellar_account = $1 AND memo = $2");
  });

  it("throws 404 when absent", async () => {
    const kp = StellarSdk.Keypair.random();
    queryWithRetry.mockResolvedValue({ rows: [] });
    await expect(getCustomer(signedGet(kp))).rejects.toMatchObject({
      code: "NOT_FOUND",
      httpStatus: 404,
    });
  });

  it("rejects reads without a valid signature", async () => {
    const kp = StellarSdk.Keypair.random();
    await expect(getCustomer({ account: kp.publicKey() })).rejects.toMatchObject({
      code: "SIGNATURE_INVALID",
      httpStatus: 401,
    });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });

  it("rejects a delete signature replayed as a read", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: {}, operation: "delete" });
    await expect(getCustomer({ account, timestamp, signature })).rejects.toMatchObject({
      code: "SIGNATURE_INVALID",
    });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });
});

describe("deleteCustomer", () => {
  it("returns deleted on a hit with valid signature", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: {}, operation: "delete" });

    queryWithRetry.mockResolvedValue({ rows: [{ id: "rec-1" }] });
    await expect(deleteCustomer({ account, timestamp, signature })).resolves.toEqual({
      id: "rec-1",
      deleted: true,
    });
  });

  it("rejects a PUT-style signature with empty fields replayed as a delete", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: {} });

    await expect(deleteCustomer({ account, timestamp, signature })).rejects.toMatchObject({
      code: "SIGNATURE_INVALID",
      httpStatus: 401,
    });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });

  it("rejects delete without valid signature", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();

    await expect(deleteCustomer({ account, timestamp: nowSeconds(), signature: "" })).rejects.toMatchObject({
      code: "SIGNATURE_INVALID",
      httpStatus: 401,
    });
    expect(queryWithRetry).not.toHaveBeenCalled();
  });

  it("throws 404 when absent", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: {}, operation: "delete" });

    queryWithRetry.mockResolvedValue({ rows: [] });
    await expect(deleteCustomer({ account, timestamp, signature })).rejects.toMatchObject({
      code: "NOT_FOUND",
      httpStatus: 404,
    });
  });
});

// ---------------------------------------------------------------------------
// #592 — error recovery
// ---------------------------------------------------------------------------

describe("error recovery (#592)", () => {
  it("maps an exhausted transient DB failure to a retryable 503", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockReturnValue(true);
    queryWithRetry.mockRejectedValue(Object.assign(new Error("connection terminated"), { code: "08006" }));

    await expect(getCustomer(signedGet(kp))).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      httpStatus: 503,
      retryable: true,
    });
  });

  it("maps an unexpected DB failure to a non-leaky 500", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockReturnValue(false);
    queryWithRetry.mockRejectedValue(new Error("syntax error at or near"));

    await expect(getCustomer(signedGet(kp))).rejects.toMatchObject({
      code: "DB_ERROR",
      httpStatus: 500,
    });
  });
});

// ---------------------------------------------------------------------------
// #1696 — retry and dead-letter queue recovery
// ---------------------------------------------------------------------------

const noSleep = async () => {};
const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function pgError(code, message = `pg ${code}`) {
  return Object.assign(new Error(message), { code });
}

async function metric(name, labels = {}) {
  const m = await sep12KycRegister.getSingleMetric(name).get();
  const hit = m.values.find((v) =>
    Object.entries(labels).every(([k, val]) => v.labels[k] === val),
  );
  return hit ? hit.value : 0;
}

function signedPut(kp, fields = goodFields) {
  const account = kp.publicKey();
  const timestamp = nowSeconds();
  const signature = signRequest(kp, { account, timestamp, fields });
  return { account, timestamp, signature, fields };
}

describe("retry and DLQ recovery (#1696)", () => {
  beforeEach(() => {
    resetSep12KycRecoveryForTests();
    resetSep12KycMetrics();
    vi.clearAllMocks();
    isRetryablePoolError.mockReturnValue(false);
  });

  it("retries a transient write failure and succeeds without dead-lettering", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockImplementation((err) => err?.code === "08006");
    queryWithRetry
      .mockRejectedValueOnce(pgError("08006"))
      .mockResolvedValueOnce({ rows: [{ id: "rec-1", status: "ACCEPTED" }] });

    const result = await putCustomer(signedPut(kp), {
      sleep: noSleep,
      random: () => 0,
      logger: silentLogger,
      scheduleRecovery: false,
    });

    expect(result).toEqual({ id: "rec-1", status: "ACCEPTED" });
    expect(queryWithRetry).toHaveBeenCalledTimes(2);
    expect(await metric("sep12_kyc_retries_total", { operation: "sep12_put" })).toBe(1);
    expect(sep12KycDlq.size).toBe(0);
  });

  it("dead-letters an exhausted transient write with an encrypted payload", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockReturnValue(true);
    queryWithRetry.mockRejectedValue(pgError("08006"));
    const input = signedPut(kp);

    await expect(
      putCustomer(input, {
        sleep: noSleep,
        random: () => 0,
        logger: silentLogger,
        scheduleRecovery: false,
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", httpStatus: 503, retryable: true });

    const key = sep12DlqKey("put", input.account, "");
    expect(sep12KycDlq.size).toBe(1);
    expect(sep12KycDlq.has(key)).toBe(true);
    const entry = sep12KycDlq._entries.get(key);
    expect(JSON.stringify(entry)).not.toContain("ada@example.com");
    expect(entry.payload.enc).toBeTruthy();
    expect(sep12KycDlq.list()[0]).not.toHaveProperty("payload");
    expect(await metric("sep12_kyc_dlq_depth")).toBe(1);
  });

  it("recovers a dead-lettered put and treats a stale put as a no-op", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockReturnValue(true);
    queryWithRetry.mockRejectedValue(pgError("08006"));
    const input = signedPut(kp);
    await expect(
      putCustomer(input, {
        sleep: noSleep,
        random: () => 0,
        logger: silentLogger,
        scheduleRecovery: false,
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    const key = sep12DlqKey("put", input.account, "");
    sep12KycDlq._entries.get(key).nextRetryAt = 0;
    queryWithRetry.mockReset();
    queryWithRetry.mockResolvedValue({ rows: [{ id: "rec-1" }] });

    const result = await recoverSep12KycDlq({ query: queryWithRetry });
    expect(result).toMatchObject({ recovered: 1, failed: 0, exhausted: 0 });
    expect(sep12KycDlq.size).toBe(0);
    const [sql, params] = queryWithRetry.mock.calls[0];
    expect(sql).toContain("ON CONFLICT (stellar_account, memo)");
    expect(params).toEqual([
      input.account,
      "",
      JSON.stringify(goodFields),
      "ACCEPTED",
      input.timestamp,
    ]);

    // A stale replay (newer record already exists) is a successful no-op.
    queryWithRetry.mockRejectedValue(pgError("08006"));
    await expect(
      putCustomer(input, {
        sleep: noSleep,
        random: () => 0,
        logger: silentLogger,
        scheduleRecovery: false,
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    sep12KycDlq._entries.get(key).nextRetryAt = 0;
    queryWithRetry.mockReset();
    queryWithRetry.mockResolvedValue({ rows: [] });
    expect(await recoverSep12KycDlq({ query: queryWithRetry })).toMatchObject({ recovered: 1 });
    expect(sep12KycDlq.size).toBe(0);
  });

  it("dead-letters and conditionally replays a delete", async () => {
    const kp = StellarSdk.Keypair.random();
    const account = kp.publicKey();
    const timestamp = nowSeconds();
    const signature = signRequest(kp, { account, timestamp, fields: {}, operation: "delete" });
    isRetryablePoolError.mockReturnValue(true);
    queryWithRetry.mockRejectedValue(pgError("08006"));

    await expect(
      deleteCustomer(
        { account, timestamp, signature },
        { sleep: noSleep, random: () => 0, logger: silentLogger, scheduleRecovery: false },
      ),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    const key = sep12DlqKey("delete", account, "");
    expect(sep12KycDlq.has(key)).toBe(true);
    sep12KycDlq._entries.get(key).nextRetryAt = 0;
    queryWithRetry.mockReset();
    queryWithRetry.mockResolvedValue({ rows: [] });

    expect(await recoverSep12KycDlq({ query: queryWithRetry })).toMatchObject({ recovered: 1 });
    const [sql, params] = queryWithRetry.mock.calls[0];
    expect(sql).toContain("signed_at <= $3");
    expect(params).toEqual([account, "", timestamp]);
    expect(sep12KycDlq.size).toBe(0);
  });

  it("does not retry or dead-letter a non-transient failure", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockReturnValue(false);
    queryWithRetry.mockRejectedValue(pgError("23505", "duplicate"));

    await expect(
      putCustomer(signedPut(kp), {
        sleep: noSleep,
        random: () => 0,
        logger: silentLogger,
        scheduleRecovery: false,
      }),
    ).rejects.toMatchObject({ code: "DB_ERROR", httpStatus: 500 });
    expect(queryWithRetry).toHaveBeenCalledTimes(1);
    expect(sep12KycDlq.size).toBe(0);
  });

  it("isolates a poison-pill recovery failure", async () => {
    const kp = StellarSdk.Keypair.random();
    isRetryablePoolError.mockReturnValue(true);
    queryWithRetry.mockRejectedValue(pgError("08006"));
    const input = signedPut(kp);
    await expect(
      putCustomer(input, {
        sleep: noSleep,
        random: () => 0,
        logger: silentLogger,
        scheduleRecovery: false,
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    const key = sep12DlqKey("put", input.account, "");
    sep12KycDlq._entries.get(key).nextRetryAt = 0;
    queryWithRetry.mockReset();
    isRetryablePoolError.mockReturnValue(false);
    queryWithRetry.mockRejectedValue(pgError("23505", "duplicate"));

    const result = await recoverSep12KycDlq({ query: queryWithRetry });
    expect(result).toMatchObject({ exhausted: 1, recovered: 0 });
    expect(sep12KycDlq._entries.get(key).status).toBe("exhausted");
    expect(sep12KycDlq.size).toBe(1);
  });

  it("classifies retryable errors and throttles background recovery", async () => {
    expect(isSep12KycRetryable(null)).toBe(false);
    expect(isSep12KycRetryable({ retryable: false })).toBe(false);
    expect(isSep12KycRetryable({ retryable: true })).toBe(true);

    vi.useFakeTimers();
    try {
      const kp = StellarSdk.Keypair.random();
      isRetryablePoolError.mockReturnValue(true);
      queryWithRetry.mockRejectedValue(pgError("08006"));
      const input = signedPut(kp);
      await expect(
        putCustomer(input, {
          sleep: noSleep,
          random: () => 0,
          logger: silentLogger,
          scheduleRecovery: false,
        }),
      ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      const key = sep12DlqKey("put", input.account, "");
      sep12KycDlq._entries.get(key).nextRetryAt = 0;
      queryWithRetry.mockReset();
      queryWithRetry.mockResolvedValue({ rows: [{ id: "rec-1" }] });

      let now = 5_000_000;
      expect(scheduleSep12KycRecovery({ query: queryWithRetry, now: () => now, logger: silentLogger })).toBe(true);
      expect(scheduleSep12KycRecovery({ query: queryWithRetry, now: () => now + 500, logger: silentLogger })).toBe(false);
      await vi.runAllTimersAsync();
      expect(sep12KycDlq.size).toBe(0);

      now += 20_000;
      expect(scheduleSep12KycRecovery({ query: queryWithRetry, now: () => now, logger: silentLogger })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
