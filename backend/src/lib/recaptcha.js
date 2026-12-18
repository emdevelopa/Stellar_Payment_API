/**
 * Optional Google reCAPTCHA v2/v3 verification middleware.
 *
 * When the environment variable RECAPTCHA_SECRET_KEY is set the middleware
 * verifies the `g-recaptcha-response` field in the request body against
 * Google's siteverify API.  When the variable is absent the middleware is a
 * transparent no-op, so deployments that haven't opted into reCAPTCHA are
 * unaffected.
 *
 * Concurrency & atomicity:
 *   - Token replay prevention uses a synchronous check-and-record, so a
 *     duplicate is rejected even while the first verification is in flight.
 *   - Only token fingerprints are retained in the bounded TTL cache.
 *   - Circuit breaker: after CIRCUIT_OPEN_THRESHOLD consecutive Google API
 *     failures the breaker opens and all subsequent requests fail fast
 *     (fail-open) until CIRCUIT_RESET_MS has elapsed.
 *   - Request timeout: each siteverify call is bounded by VERIFY_TIMEOUT_MS
 *     so a hanging Google response cannot stall the event loop indefinitely.
 */

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { logger } from "./logger.js";
import { recaptchaVerificationsTotal } from "./metrics.js";

const GOOGLE_VERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";

// --- tunables ---------------------------------------------------------------
function positiveIntegerEnv(name, fallback, maximum) {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : fallback;
}

const VERIFY_TIMEOUT_MS = positiveIntegerEnv("RECAPTCHA_TIMEOUT_MS", 5000, 30000);
const TOKEN_TTL_MS = positiveIntegerEnv("RECAPTCHA_TOKEN_TTL_MS", 120000, 3600000);
const TOKEN_CACHE_MAX = positiveIntegerEnv("RECAPTCHA_TOKEN_CACHE_MAX", 10000, 1000000);
const CIRCUIT_OPEN_THRESHOLD = positiveIntegerEnv("RECAPTCHA_CIRCUIT_THRESHOLD", 5, 100);
const CIRCUIT_RESET_MS = positiveIntegerEnv("RECAPTCHA_CIRCUIT_RESET_MS", 30000, 600000);
const TOKEN_MAX_LENGTH = 4096;
const ERROR_CODE_MAX_COUNT = 10;

// --- replay-prevention cache ------------------------------------------------
// SHA-256 token fingerprint → { usedAt: number }
const usedTokens = new Map();

function recordToken(token) {
  if (usedTokens.size >= TOKEN_CACHE_MAX) {
    // Evict the oldest entry to stay within the size cap.
    const oldest = usedTokens.keys().next().value;
    usedTokens.delete(oldest);
  }
  usedTokens.set(token, { usedAt: Date.now() });
}

function isTokenReused(token) {
  const entry = usedTokens.get(token);
  if (!entry) return false;
  if (Date.now() - entry.usedAt > TOKEN_TTL_MS) {
    usedTokens.delete(token);
    return false;
  }
  return true;
}

// Periodically sweep expired entries so the cache doesn't grow unbounded.
const TOKEN_SWEEP_INTERVAL_MS = Math.max(TOKEN_TTL_MS, 60_000);
let sweepTimer = null;
function ensureSweepScheduled() {
  if (sweepTimer !== null) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [token, entry] of usedTokens.entries()) {
      if (now - entry.usedAt > TOKEN_TTL_MS) usedTokens.delete(token);
    }
  }, TOKEN_SWEEP_INTERVAL_MS).unref?.() ?? sweepTimer;
}

// --- circuit breaker --------------------------------------------------------
const circuit = {
  failures: 0,
  openedAt: null,
  get isOpen() {
    if (this.openedAt === null) return false;
    if (Date.now() - this.openedAt >= CIRCUIT_RESET_MS) {
      this.failures = 0;
      this.openedAt = null;
      return false;
    }
    return true;
  },
  recordSuccess() { this.failures = 0; this.openedAt = null; },
  recordFailure() {
    this.failures += 1;
    if (this.failures >= CIRCUIT_OPEN_THRESHOLD) {
      this.openedAt = Date.now();
      logger.warn({ failures: this.failures }, "reCAPTCHA circuit breaker opened");
    }
  },
};

// --- core verify call -------------------------------------------------------
function normalizeToken(value) {
  if (typeof value !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const token = value.trim();
  if (!token || token.length > TOKEN_MAX_LENGTH) return null;
  return token;
}

function tokenFingerprint(token) {
  return createHash("sha256").update(token).digest("hex");
}

function sanitizedErrorCodes(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(code => typeof code === "string" && /^[a-z0-9_-]{1,64}$/i.test(code))
    .slice(0, ERROR_CODE_MAX_COUNT);
}

function sanitizedVerificationResult(result) {
  if (!result || typeof result !== "object" || typeof result.success !== "boolean") {
    throw new Error("Invalid siteverify response");
  }
  if (result.score !== undefined &&
      (typeof result.score !== "number" || !Number.isFinite(result.score) || result.score < 0 || result.score > 1)) {
    throw new Error("Invalid siteverify score");
  }

  const safeResult = { success: result.success };
  if (result.score !== undefined) safeResult.score = result.score;
  for (const field of ["action", "hostname", "challenge_ts"]) {
    const value = result[field];
    if (typeof value === "string" && value.length <= 255 && !/[\u0000-\u001f\u007f]/.test(value)) {
      safeResult[field] = value;
    }
  }
  if (!result.success) safeResult["error-codes"] = sanitizedErrorCodes(result["error-codes"]);
  return safeResult;
}

/** Calls Google with a bounded timeout and validates the provider response. */
async function callSiteverify(secret, token, remoteip) {
  const params = new URLSearchParams({ secret, response: token });
  if (remoteip) params.append("remoteip", remoteip);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);

  try {
    const res = await fetch(GOOGLE_VERIFY_URL, {
      method: "POST",
      body: params,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("siteverify HTTP error");
    const data = sanitizedVerificationResult(await res.json());
    circuit.recordSuccess();
    return data;
  } catch (err) {
    circuit.recordFailure();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// --- middleware factory -----------------------------------------------------
/**
 * Express middleware factory.
 *
 * Usage:
 *   import { recaptchaMiddleware } from "../lib/recaptcha.js";
 *   router.post("/create-payment", recaptchaMiddleware(), ...);
 *
 * Configuration (env vars):
 *   RECAPTCHA_SECRET_KEY       – server-side secret. Feature disabled when absent.
 *   RECAPTCHA_MIN_SCORE        – minimum v3 score (0.0–1.0), default 0.5.
 *   RECAPTCHA_TIMEOUT_MS       – siteverify call timeout, default 5000.
 *   RECAPTCHA_TOKEN_TTL_MS     – replay-prevention window, default 120000.
 *   RECAPTCHA_TOKEN_CACHE_MAX  – max cached token fingerprints, default 10000.
 *   RECAPTCHA_CIRCUIT_THRESHOLD – consecutive failures before circuit opens, default 5.
 *   RECAPTCHA_CIRCUIT_RESET_MS  – circuit reset window, default 30000.
 */
export function recaptchaMiddleware() {
  const secret = process.env.RECAPTCHA_SECRET_KEY;

  // No secret configured → middleware is a transparent pass-through.
  if (!secret) {
    return (_req, _res, next) => next();
  }

  ensureSweepScheduled();

  const configuredMinScore = Number(process.env.RECAPTCHA_MIN_SCORE ?? "0.5");
  const minScore = Number.isFinite(configuredMinScore) && configuredMinScore >= 0 && configuredMinScore <= 1
    ? configuredMinScore
    : 0.5;

  return async (req, res, next) => {
    const token = normalizeToken(req.body?.["g-recaptcha-response"]);

    if (!token) {
      const suppliedToken = req.body?.["g-recaptcha-response"];
      const isMissing = suppliedToken === undefined || suppliedToken === null || suppliedToken === "";
      recaptchaVerificationsTotal.inc({ outcome: isMissing ? "missing" : "invalid" });
      return res.status(400).json({
        error: isMissing ? "reCAPTCHA token required" : "reCAPTCHA token is invalid",
        code: isMissing ? "RECAPTCHA_MISSING" : "RECAPTCHA_INVALID",
      });
    }

    // This synchronous check-and-record is atomic within the Node event loop.
    const fingerprint = tokenFingerprint(token);
    if (isTokenReused(fingerprint)) {
      recaptchaVerificationsTotal.inc({ outcome: "replay" });
      return res.status(403).json({
        error: "reCAPTCHA token has already been used",
        code: "RECAPTCHA_REPLAYED",
      });
    }

    // Claim the token before awaiting Google so concurrent reuse is rejected.
    recordToken(fingerprint);

    // Fail open when the circuit is open to avoid blocking legitimate users
    // during a Google outage.
    if (circuit.isOpen) {
      logger.warn("reCAPTCHA circuit open — failing open");
      recaptchaVerificationsTotal.inc({ outcome: "circuit_open" });
      req.recaptcha = { success: true, circuitOpen: true };
      return next();
    }

    let result;
    try {
      const remoteip = isIP(req.ip) ? req.ip : undefined;
      result = await callSiteverify(secret, token, remoteip);
    } catch (err) {
      recaptchaVerificationsTotal.inc({ outcome: "error" });
      logger.warn({ errorType: err?.name ?? "Error" }, "reCAPTCHA verification error (failing open)");
      req.recaptcha = { success: true, verificationUnavailable: true };
      return next();
    }

    if (!result.success) {
      recaptchaVerificationsTotal.inc({ outcome: "rejected" });
      const codes = sanitizedErrorCodes(result["error-codes"]);
      return res.status(403).json({
        error: "reCAPTCHA verification failed",
        code: "RECAPTCHA_FAILED",
        details: codes,
      });
    }

    // reCAPTCHA v3 returns a score; v2 does not.
    if (typeof result.score === "number" && result.score < minScore) {
      recaptchaVerificationsTotal.inc({ outcome: "low_score" });
      return res.status(403).json({
        error: "reCAPTCHA score too low",
        code: "RECAPTCHA_SCORE_LOW",
        score: result.score,
      });
    }

    req.recaptcha = result;
    recaptchaVerificationsTotal.inc({ outcome: "accepted" });
    return next();
  };
}

// Exported for testing only.
export const _internals = { usedTokens, circuit };
