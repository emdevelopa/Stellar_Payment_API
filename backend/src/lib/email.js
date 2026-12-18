import { Resend } from "resend";
import { logger as defaultLogger } from "./logger.js";
import { retryWithBackoff, resolveBackoffOptions } from "./backoff-retry.js";
import { isRetryableSessionError } from "./payment-session-retry.js";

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

  if (!to || typeof to !== "string") {
    return { ok: false, error: new TypeError("sendReceiptEmail: `to` must be a non-empty string") };
  }

  const resolved = resolveBackoffOptions(ctx.retryOptions ?? {}, process.env, EMAIL_RETRY_SPEC);
  const semaphore = getSemaphore();
  const start = Date.now();
  let attempts = 0;

  await semaphore.acquire();
  try {
    const result = await retryWithBackoff(
      async () => {
        attempts += 1;
        const client = getClient();
        const { error } = await client.emails.send({
          from: FROM_ADDRESS,
          to,
          subject,
          html,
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
        context: { to },
        logger: log,
      },
    );

    void result; // retryWithBackoff returns undefined here (void function)
    log.info({ to, durationMs: Date.now() - start, attempts }, "Receipt email sent");
    return { ok: true, attempts };
  } catch (err) {
    log.error(
      { to, durationMs: Date.now() - start, attempts, err: err?.message },
      "Receipt email failed",
    );
    return { ok: false, error: err, attempts };
  } finally {
    semaphore.release();
  }
}

// ---------------------------------------------------------------------------
// Batch send — validates all recipients first, then dispatches atomically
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
    if (!msg || typeof msg.to !== "string" || !msg.to) {
      validationFailures.push({
        index: i,
        to: msg?.to ?? "",
        error: new TypeError(`messages[${i}]: \`to\` must be a non-empty string`),
      });
    } else {
      eligible.push({ index: i, msg });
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
    // it is not designed to do — it always returns {ok, error}. Guard anyway.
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
