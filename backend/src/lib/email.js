import { Resend } from "resend";
import { logger as defaultLogger } from "./logger.js";
import { retryWithBackoff, resolveBackoffOptions } from "./backoff-retry.js";
import { isRetryableSessionError } from "./payment-session-retry.js";
import { connectRedisClient } from "./redis.js";

// ---------------------------------------------------------------------------
// Input validation & sanitization (#1636)
// ---------------------------------------------------------------------------

/** RFC-ish email local@domain check (pragmatic, rejects header injection). */
const EMAIL_ADDRESS_RE = /^[^\s@,;:<>"'\\]+@[^\s@.,;:<>"'\\]+(?:\.[^\s@.,;:<>"'\\]+)+$/;
const MAX_SUBJECT_LENGTH = 200;
const MAX_HTML_LENGTH = 512_000;
const MAX_TO_LENGTH = 254;

/**
 * Strip CR/LF and control chars that could enable SMTP header injection,
 * and collapse whitespace runs.
 */
export function sanitizeHeaderText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\r\n\u2028\u2029\u0000-\u001F\u007F]+/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** Remove nulls and other disallowed control characters from HTML bodies. */
export function sanitizeEmailHtml(html) {
  if (typeof html !== "string") return "";
  return html
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/**
 * Validate and sanitize a single email payload.
 * @returns {{ ok: true, value: { to: string, subject: string, html: string } } | { ok: false, error: TypeError }}
 */
export function validateEmailMessage(message) {
  if (!message || typeof message !== "object") {
    return { ok: false, error: new TypeError("email: message must be an object") };
  }
  const to = typeof message.to === "string" ? message.to.trim() : "";
  if (!to || to.length > MAX_TO_LENGTH || !EMAIL_ADDRESS_RE.test(to)) {
    return { ok: false, error: new TypeError("email: `to` must be a valid email address") };
  }
  const subject = sanitizeHeaderText(message.subject);
  if (!subject) {
    return { ok: false, error: new TypeError("email: `subject` must be a non-empty string") };
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    return { ok: false, error: new TypeError("email: `subject` exceeds " + MAX_SUBJECT_LENGTH + " characters") };
  }
  const html = sanitizeEmailHtml(message.html);
  if (!html || html.length > MAX_HTML_LENGTH) {
    return { ok: false, error: new TypeError("email: `html` must be a non-empty string within size limits") };
  }
  return { ok: true, value: { to, subject, html } };
}

// ---------------------------------------------------------------------------
// Distributed Redis caching + throughput telemetry (#1637)
// ---------------------------------------------------------------------------

const EMAIL_CACHE_PREFIX = "email:send:";
const EMAIL_CACHE_TTL_SEC = 90;

/** In-process throughput counters (durable mirrors optionally flushed to Redis). */
const throughput = {
  attempted: 0,
  sent: 0,
  failed: 0,
  cacheHits: 0,
  validationRejected: 0,
  inFlight: 0,
  totalDurationMs: 0,
};

export function getEmailThroughputSnapshot() {
  return { ...throughput };
}

/** Test hook — reset counters between cases. */
export function resetEmailThroughputSnapshot() {
  throughput.attempted = 0;
  throughput.sent = 0;
  throughput.failed = 0;
  throughput.cacheHits = 0;
  throughput.validationRejected = 0;
  throughput.inFlight = 0;
  throughput.totalDurationMs = 0;
}

function cacheKeyFor({ to, subject, html }) {
  // Cheap stable key: length + prefix of body avoids hashing megabytes.
  return `${EMAIL_CACHE_PREFIX}${to}|${subject}|${html.length}|${html.slice(0, 64)}`;
}

async function getRedisSafe() {
  try {
    return await connectRedisClient();
  } catch {
    return null;
  }
}

/** True when an identical send was already recorded in Redis within the TTL. */
export async function wasRecentlySent(payload, client = null) {
  const redis = client ?? (await getRedisSafe());
  if (!redis?.get) return false;
  try {
    const hit = await redis.get(cacheKeyFor(payload));
    return Boolean(hit);
  } catch {
    return false;
  }
}

/** Mark payload as sent so short-window duplicate delivery can be skipped. */
export async function markRecentlySent(payload, client = null) {
  const redis = client ?? (await getRedisSafe());
  if (!redis?.set) return;
  try {
    await redis.set(cacheKeyFor(payload), "1", { EX: EMAIL_CACHE_TTL_SEC });
  } catch {
    // Cache is best-effort; never fail the send path.
  }
}

/** Publish throughput counters to Redis for multi-instance visibility. */
export async function flushEmailThroughput(client = null) {
  const redis = client ?? (await getRedisSafe());
  if (!redis?.set) return;
  try {
    await redis.set("email:throughput", JSON.stringify(getEmailThroughputSnapshot()), {
      EX: 60,
    });
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Resend client (lazy singleton)
// ---------------------------------------------------------------------------

/** @type {Resend | null} */
let resendClient = null;

function getClient() {
  if (!resendClient) {
    resendClient = new Resend(process.env.RESEND_API_KEY);
  }
  return resendClient;
}

const FROM_ADDRESS =
  process.env.RECEIPT_FROM_EMAIL || "receipts@notifications.dripsnetwork.com";

// ---------------------------------------------------------------------------
// Concurrency limiter (semaphore)
// ---------------------------------------------------------------------------

/**
 * Maximum simultaneous outbound Resend calls. Configurable via
 * EMAIL_CONCURRENCY env var; defaults to 5, capped at 20.
 */
function getConcurrencyLimit() {
  const n = Number(process.env.EMAIL_CONCURRENCY);
  if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
  return 5;
}

/** Lightweight counting semaphore for capping concurrent sends. */
class Semaphore {
  #limit;
  #active = 0;
  #queue = [];

  constructor(limit) {
    this.#limit = limit;
  }

  async acquire() {
    if (this.#active < this.#limit) {
      this.#active += 1;
      return;
    }
    await new Promise((resolve) => this.#queue.push(resolve));
    this.#active += 1;
  }

  release() {
    this.#active -= 1;
    if (this.#queue.length > 0) {
      const next = this.#queue.shift();
      next();
    }
  }
}

let _semaphore = null;
function getSemaphore() {
  if (!_semaphore) {
    _semaphore = new Semaphore(getConcurrencyLimit());
  }
  return _semaphore;
}

// ---------------------------------------------------------------------------
// Retry configuration
// ---------------------------------------------------------------------------

const EMAIL_RETRY_SPEC = {
  envPrefix: "EMAIL_RETRY",
  defaults: { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 5_000 },
  maxAttemptsCeiling: 5,
  maxDelayCeilingMs: 30_000,
};

/** Classify a Resend API error object as transient or not. */
function isRetryableEmailError(err) {
  if (!err || typeof err !== "object") return false;
  // Resend returns a plain object with statusCode on API errors
  const status = err.statusCode ?? err.status ?? null;
  if (status !== null) {
    if (status === 429 || status === 408) return true;
    if (status >= 500 && status !== 501) return true;
    return false;
  }
  return isRetryableSessionError(err);
}

// ---------------------------------------------------------------------------
// Core send with retry + concurrency control
// ---------------------------------------------------------------------------

/**
 * Sends a receipt email via Resend with concurrency control and retry backoff.
 *
 * @param {{ to: string, subject: string, html: string }} options
 * @param {{ logger?: object, retryOptions?: object }} [ctx]
 * @returns {Promise<{ ok: boolean, error?: unknown, attempts?: number }>}
 */
export async function sendReceiptEmail({ to, subject, html }, ctx = {}) {
  const log = ctx.logger ?? defaultLogger;

  const validated = validateEmailMessage({ to, subject, html });
  if (!validated.ok) {
    throughput.validationRejected += 1;
    return { ok: false, error: validated.error };
  }
  const payload = validated.value;

  // Distributed short-window dedup cache — skip identical payload within TTL.
  const redisClient = ctx.redis ?? null;
  if (await wasRecentlySent(payload, redisClient)) {
    throughput.cacheHits += 1;
    void flushEmailThroughput(redisClient);
    log.info({ to: payload.to }, "sendReceiptEmail: skipped duplicate (redis cache)");
    return { ok: true, attempts: 0, cached: true };
  }

  const resolved = resolveBackoffOptions(ctx.retryOptions ?? {}, process.env, EMAIL_RETRY_SPEC);
  const semaphore = getSemaphore();
  const start = Date.now();
  let attempts = 0;
  throughput.attempted += 1;
  throughput.inFlight += 1;

  await semaphore.acquire();
  try {
    const result = await retryWithBackoff(
      async () => {
        attempts += 1;
        const client = getClient();
        const { error } = await client.emails.send({
          from: FROM_ADDRESS,
          to: payload.to,
          subject: payload.subject,
          html: payload.html,
        });
        if (error) {
          const err = Object.assign(new Error(error.message ?? "Resend API error"), error);
          throw err;
        }
      },
      {
        resolved,
        label: "sendReceiptEmail",
        shouldRetry: isRetryableEmailError,
        context: { to: payload.to },
        logger: log,
      },
    );

    void result; // retryWithBackoff returns undefined here (void function)
    const durationMs = Date.now() - start;
    throughput.sent += 1;
    throughput.totalDurationMs += durationMs;
    void markRecentlySent(payload, redisClient);
    void flushEmailThroughput(redisClient);
    log.info({ to: payload.to, durationMs, attempts }, "Receipt email sent");
    return { ok: true, attempts };
  } catch (err) {
    const durationMs = Date.now() - start;
    throughput.failed += 1;
    throughput.totalDurationMs += durationMs;
    void flushEmailThroughput(redisClient);
    log.error(
      { to: payload.to, durationMs, attempts, err: err?.message },
      "Receipt email failed",
    );
    return { ok: false, error: err, attempts };
  } finally {
    throughput.inFlight -= 1;
    semaphore.release();
  }
}

// ---------------------------------------------------------------------------
// Batch send â€” validates all recipients first, then dispatches atomically
// ---------------------------------------------------------------------------

/**
 * @typedef {{ to: string, subject: string, html: string }} EmailMessage
 * @typedef {{ index: number, to: string, error: unknown, attempts?: number }} BatchEmailFailure
 * @typedef {{ sent: number, failed: number, failures: BatchEmailFailure[] }} BatchEmailReport
 */

/**
 * Sends multiple receipt emails, validating every recipient before dispatching
 * any send so the caller can detect bad inputs up front. Dispatches eligible
 * messages concurrently (bounded by the shared semaphore) and collects
 * per-message results without aborting the whole batch on a partial failure.
 *
 * @param {EmailMessage[]} messages
 * @param {{ logger?: object, retryOptions?: object }} [ctx]
 * @returns {Promise<BatchEmailReport>}
 */
export async function sendBatchEmails(messages, ctx = {}) {
  const log = ctx.logger ?? defaultLogger;

  if (!Array.isArray(messages) || messages.length === 0) {
    return { sent: 0, failed: 0, failures: [] };
  }

  // Validate-first: collect every malformed entry before sending anything.
  /** @type {BatchEmailFailure[]} */
  const validationFailures = [];
  /** @type {Array<{ index: number, msg: EmailMessage }>} */
  const eligible = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const validated = validateEmailMessage(msg);
    if (!validated.ok) {
      validationFailures.push({
        index: i,
        to: msg?.to ?? "",
        error: validated.error,
      });
    } else {
      eligible.push({ index: i, msg: validated.value });
    }
  }

  if (eligible.length === 0) {
    log.warn({ count: validationFailures.length }, "sendBatchEmails: all messages failed validation");
    return { sent: 0, failed: validationFailures.length, failures: validationFailures };
  }

  log.info(
    { total: messages.length, eligible: eligible.length, invalid: validationFailures.length },
    "sendBatchEmails: dispatching",
  );

  // Dispatch all eligible messages concurrently; each is bounded by the semaphore.
  const dispatchResults = await Promise.allSettled(
    eligible.map(({ index, msg }) =>
      sendReceiptEmail(msg, ctx).then((res) => ({ index, msg, res })),
    ),
  );

  /** @type {BatchEmailFailure[]} */
  const sendFailures = [];
  let sent = 0;

  for (const outcome of dispatchResults) {
    // Promise.allSettled only rejects if sendReceiptEmail itself throws, which
    // it is not designed to do â€” it always returns {ok, error}. Guard anyway.
    if (outcome.status === "rejected") {
      // We cannot recover the index here; mark as unknown
      sendFailures.push({ index: -1, to: "unknown", error: outcome.reason });
      continue;
    }
    const { index, msg, res } = outcome.value;
    if (res.ok) {
      sent += 1;
    } else {
      sendFailures.push({ index, to: msg.to, error: res.error, attempts: res.attempts });
    }
  }

  const allFailures = [...validationFailures, ...sendFailures];

  log.info(
    { sent, failed: allFailures.length },
    "sendBatchEmails: complete",
  );

  return { sent, failed: allFailures.length, failures: allFailures };
}
