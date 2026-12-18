import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { _internals, recaptchaMiddleware } from "../../src/lib/recaptcha.js";
import { recaptchaVerificationsTotal } from "../../src/lib/metrics.js";

function makeApp(envSecret) {
  const app = express();
  app.use(express.json());

  // Temporarily set the env var for this app instance
  if (envSecret) process.env.RECAPTCHA_SECRET_KEY = envSecret;
  else delete process.env.RECAPTCHA_SECRET_KEY;

  app.post("/test", recaptchaMiddleware(), (req, res) => {
    res.json({ ok: true, recaptcha: req.recaptcha ?? null });
  });

  return app;
}

describe("recaptchaMiddleware", () => {
  afterEach(() => {
    delete process.env.RECAPTCHA_SECRET_KEY;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    _internals.usedTokens.clear();
    _internals.circuit.recordSuccess();
  });

  it("is a no-op when RECAPTCHA_SECRET_KEY is not set", async () => {
    const app = makeApp(undefined);
    const res = await request(app).post("/test").send({ amount: 10 });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("returns 400 when token is missing and secret is configured", async () => {
    const app = makeApp("test-secret");
    const res = await request(app).post("/test").send({ amount: 10 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("RECAPTCHA_MISSING");
  });

  it("rejects non-string, oversized, and control-character tokens without calling Google", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const app = makeApp("test-secret");

    for (const token of [123, "x".repeat(4097), "bad\u0000token"]) {
      const res = await request(app).post("/test").send({ "g-recaptcha-response": token });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("RECAPTCHA_INVALID");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 403 when Google returns success=false", async () => {
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      json: async () => ({
        success: false,
        "error-codes": ["invalid-input-response", "bad\ncode", 12],
      }),
    }));

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "bad-token" });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("RECAPTCHA_FAILED");
    expect(res.body.details).toEqual(["invalid-input-response"]);
  });

  it("returns 403 when v3 score is below minimum", async () => {
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      json: async () => ({ success: true, score: 0.1 }),
    }));

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "low-score-token" });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("RECAPTCHA_SCORE_LOW");
  });

  it("passes through and attaches result when verification succeeds", async () => {
    recaptchaVerificationsTotal.reset();
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      json: async () => ({ success: true, score: 0.9, privatePayload: "must not be forwarded" }),
    }));

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "good-token" });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.recaptcha.success).toBe(true);
    expect(res.body.recaptcha.privatePayload).toBeUndefined();
    expect((await recaptchaVerificationsTotal.get()).values).toContainEqual(
      expect.objectContaining({ labels: { outcome: "accepted" }, value: 1 }),
    );
  });

  it("fails open (next()) when Google call throws a network error", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("network error"); });

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "any-token" });

    // Should not block the request on Google outage
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.recaptcha.verificationUnavailable).toBe(true);
  });

  it("fails open on malformed provider payloads without exposing provider data", async () => {
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      json: async () => ({ success: "yes", token: "provider-secret" }),
    }));

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "malformed-response-token" });

    expect(res.status).toBe(200);
    expect(res.body.recaptcha).toEqual({ success: true, verificationUnavailable: true });
    expect(JSON.stringify(res.body)).not.toContain("provider-secret");
  });

  it("fails open for non-2xx and invalid-score provider responses", async () => {
    const responses = [
      { ok: false, json: async () => ({ success: true }) },
      { ok: true, json: async () => ({ success: true, score: 2 }) },
    ];
    vi.stubGlobal("fetch", async () => responses.shift());

    const app = makeApp("test-secret");
    for (const token of ["http-error-token", "invalid-score-token"]) {
      const res = await request(app)
        .post("/test")
        .send({ "g-recaptcha-response": token });
      expect(res.status).toBe(200);
      expect(res.body.recaptcha).toEqual({ success: true, verificationUnavailable: true });
    }
  });

  it("fails open without calling Google when the circuit is open", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (let failure = 0; failure < 5; failure += 1) {
      _internals.circuit.recordFailure();
    }

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "circuit-open-token" });

    expect(res.status).toBe(200);
    expect(res.body.recaptcha.circuitOpen).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("atomically rejects concurrent reuse while the first verification is pending", async () => {
    let markStarted;
    let releaseFetch;
    const started = new Promise(resolve => { markStarted = resolve; });
    const pendingFetch = new Promise(resolve => { releaseFetch = resolve; });
    const fetchMock = vi.fn(async () => {
      markStarted();
      await pendingFetch;
      return { ok: true, json: async () => ({ success: true, score: 0.9 }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const app = makeApp("test-secret");
    const firstRequest = request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "concurrent-token" });
    await started;

    const secondResponse = await request(app)
      .post("/test")
      .send({ "g-recaptcha-response": "concurrent-token" });
    releaseFetch();
    const firstResponse = await firstRequest;

    expect(secondResponse.status).toBe(403);
    expect(secondResponse.body.code).toBe("RECAPTCHA_REPLAYED");
    expect(firstResponse.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([..._internals.usedTokens.keys()].every(key => /^[a-f0-9]{64}$/.test(key))).toBe(true);
  });

  it("ignores spoofed X-Forwarded-For values", async () => {
    let sentBody;
    vi.stubGlobal("fetch", async (_url, options) => {
      sentBody = options.body;
      return { ok: true, json: async () => ({ success: true, score: 0.9 }) };
    });

    const app = makeApp("test-secret");
    const res = await request(app)
      .post("/test")
      .set("X-Forwarded-For", "198.51.100.20")
      .send({ "g-recaptcha-response": "ip-validation-token" });

    expect(res.status).toBe(200);
    expect(sentBody.get("remoteip")).not.toBe("198.51.100.20");
  });
});
