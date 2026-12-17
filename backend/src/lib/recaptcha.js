/**
 * Optional Google reCAPTCHA v2/v3 verification middleware.
 *
 * When the environment variable RECAPTCHA_SECRET_KEY is set the middleware
 * verifies the `g-recaptcha-response` field in the request body against
 * Google's siteverify API.  When the variable is absent the middleware is a
 * transparent no-op, so deployments that haven't opted into reCAPTCHA are
 * unaffected.
 *
 * Concurrency & atomicity enhancements (issue #1742):
 *   - Per-token in-flight deduplication: concurrent requests carrying the
 *     same token share one outbound siteverify call instead of fan-out.
 *   - Atomic token replay prevention: each token is recorded in a TTL cache
 *     immediately on first use; a second request reusing the token is refused
 *     even when the first request is still in flight.
 *   - Circuit breaker: after CIRCUIT_OPEN_THRESHOLD consecutive Google API
 *     failures the breaker opens and all subsequent requests fail fast
 *     (fail-open) until CIRCUIT_RESET_MS has elapsed.
 *   - Request timeout: each siteverify call is bounded by VERIFY_TIMEOUT_MS
 *     so a hanging Google response cannot stall the event loop indefinitely.
 */

import { recaptchaVerificationsTotal } from "./metrics.js";

const GOOGLE_VERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";

// --- tunables ---------------------------------------------------------------
const VERIFY_TIMEOUT_MS = parseInt(process.env.RECAPTCHA_TIMEOUT_MS ?? "5000", 10);
const TOKEN_TTL_MS = parseInt(process.env.RECAPTCHA_TOKEN_TTL_MS ?? "120000", 10); // 2 min
const TOKEN_CACHE_MAX = parseInt(process.env.RECAPTCHA_TOKEN_CACHE_MAX ?? "10000", 10);
const CIRCUIT_OPEN_THRESHOLD = parseInt(process.env.RECAPTCHA_CIRCUIT_THRESHOLD ?? "5", 10);
const CIRCUIT_RESET_MS = parseInt(process.env.RECAPTCHA_CIRCUIT_RESET_MS ?? "30000", 10);

// --- in-flight deduplication map --------------------------------------------
// token → Promise<verifyResult>  (cleared when the promise settles)
const inFlight = new Map();

// --- replay-prevention cache ------------------------------------------------
// token → { usedAt: number }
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
/**
 * Calls the Google siteverify endpoint, bounded by VERIFY_TIMEOUT_MS.
 */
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
    const data = await res.json();
    circuit.recordSuccess();
    return data;
  } catch (err) {
    circuit.recordFailure();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify a token, coalescing concurrent requests for the same token into a
 * single outbound call.  The in-flight promise is removed once it settles so
 * the same token can be re-verified if it somehow arrives again (the replay
 * check upstream will block it, but cleanup is still correct).
 */
function verifyCaptchaToken(secret, token, remoteip) {
  if (inFlight.has(token)) {
    return inFlight.get(token);
  }

  const promise = callSiteverify(secret, token, remoteip).finally(() => {
    inFlight.delete(token);
  });

  inFlight.set(token, promise);
  return promise;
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
 *   RECAPTCHA_TOKEN_CACHE_MAX  – max cached tokens, default 10000.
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

  const minScore = parseFloat(process.env.RECAPTCHA_MIN_SCORE ?? "0.5");

  return async (req, res, next) => {
    const token = req.body?.["g-recaptcha-response"];

    if (!token) {
      recaptchaVerificationsTotal.inc({ outcome: "missing" });
      return res.status(400).json({
        error: "reCAPTCHA token required",
        code: "RECAPTCHA_MISSING",
      });
    }

    // Atomic replay prevention: reject before any network call.
    if (isTokenReused(token)) {
      return res.status(403).json({
        error: "reCAPTCHA token has already been used",
        code: "RECAPTCHA_REPLAYED",
      });
    }

    // Mark the token as used immediately so concurrent requests with the
    // same token are rejected even while the in-flight call is pending.
    recordToken(token);

    // Fail open when the circuit is open to avoid blocking legitimate users
    // during a Google outage.
    if (circuit.isOpen) {
      logger.warn("reCAPTCHA circuit open — failing open");
      req.recaptcha = { success: true, circuitOpen: true };
      return next();
    }

    try {
      const remoteip =
        req.ip ||
        req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
        undefined;

      const result = await verifyCaptchaToken(secret, token, remoteip);

      if (!result.success) {
        recaptchaVerificationsTotal.inc({ outcome: "rejected" });
        const codes = result["error-codes"] ?? [];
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

      // Attach the verification result for downstream handlers.
      req.recaptcha = result;
      recaptchaVerificationsTotal.inc({ outcome: "accepted" });
      return next();
    } catch (err) {
      // Network / timeout failure: fail open with a warning so a Google
      recaptchaVerificationsTotal.inc({ outcome: "error" });
      // Network or parse failure: fail open with a warning so a Google
      // outage never blocks legitimate payments.
      logger.warn({ err: err.message }, "reCAPTCHA verification error (failing open)");
      req.recaptcha = { success: true, error: err.message };
      return next();
    }
  };
}

// Exported for testing only.
export const _internals = { inFlight, usedTokens, circuit };
