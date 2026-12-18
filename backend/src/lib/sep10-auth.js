import jwt from "jsonwebtoken";
import * as StellarSdk from "stellar-sdk";
import { randomBytes } from "node:crypto";
import { logger } from "./logger.js";

const DEFAULT_HOME_DOMAIN = "localhost";

const NETWORK = (process.env.STELLAR_NETWORK || "testnet").toLowerCase();
const NETWORK_PASSPHRASE =
  NETWORK === "public"
    ? StellarSdk.Networks.PUBLIC
    : StellarSdk.Networks.TESTNET;

export const CHALLENGE_EXPIRES_IN = 300;
export const MAX_CHALLENGE_XDR_BYTES = 8192;
export const MIN_CHALLENGE_NONCE_LENGTH = 16;
export const MAX_CHALLENGE_NONCE_BYTES = 64;
export const MAX_HOME_DOMAIN_BYTES = 59;
export const MAX_SESSION_TOKEN_BYTES = 4096;
export const MAX_MERCHANT_ID_LENGTH = 128;
export const MAX_EMAIL_LENGTH = 254;
export const SESSION_TOKEN_ALGORITHM = "HS256";

export const SEP10_SANITIZE_LIMITS = Object.freeze({
  maxDepth: 6,
  maxKeysPerObject: 32,
  maxArrayLength: 64,
  maxStringLength: MAX_CHALLENGE_XDR_BYTES,
});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// C0/C1 controls (except \t \n \r) and Unicode bidirectional override characters
// that can spoof addresses, domains, or log lines.
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
// eslint-disable-next-line no-control-regex
const STRICT_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const HOME_DOMAIN_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*(?::\d{1,5})?$/;
const JWT_STRUCTURE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7E]+$/;

const _sep10Metrics = {
  challengesGenerated: 0,
  challengesVerified: 0,
  validationFailures: 0,
  validationFailuresByCode: Object.create(null),
  payloadsSanitized: 0,
  droppedPrototypeKeys: 0,
  tokensIssued: 0,
  tokensVerified: 0,
  tokenVerificationFailures: 0,
  nonceReplays: 0,
  storeErrors: 0,
};

function recordValidationFailure(code, context = {}) {
  _sep10Metrics.validationFailures += 1;
  _sep10Metrics.validationFailuresByCode[code] =
    (_sep10Metrics.validationFailuresByCode[code] || 0) + 1;
  logger.warn({ code, ...context }, "sep10 validation failure");
}

export function getSep10AuthMetrics() {
  return {
    challengesGenerated: _sep10Metrics.challengesGenerated,
    challengesVerified: _sep10Metrics.challengesVerified,
    validationFailures: _sep10Metrics.validationFailures,
    validationFailuresByCode: { ..._sep10Metrics.validationFailuresByCode },
    payloadsSanitized: _sep10Metrics.payloadsSanitized,
    droppedPrototypeKeys: _sep10Metrics.droppedPrototypeKeys,
    tokensIssued: _sep10Metrics.tokensIssued,
    tokensVerified: _sep10Metrics.tokensVerified,
    tokenVerificationFailures: _sep10Metrics.tokenVerificationFailures,
    nonceReplays: _sep10Metrics.nonceReplays,
    storeErrors: _sep10Metrics.storeErrors,
  };
}

export function _resetSep10AuthMetricsForTests() {
  _sep10Metrics.challengesGenerated = 0;
  _sep10Metrics.challengesVerified = 0;
  _sep10Metrics.validationFailures = 0;
  _sep10Metrics.validationFailuresByCode = Object.create(null);
  _sep10Metrics.payloadsSanitized = 0;
  _sep10Metrics.droppedPrototypeKeys = 0;
  _sep10Metrics.tokensIssued = 0;
  _sep10Metrics.tokensVerified = 0;
  _sep10Metrics.tokenVerificationFailures = 0;
  _sep10Metrics.nonceReplays = 0;
  _sep10Metrics.storeErrors = 0;
}

export const NONCE_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_NONCE_CACHE = 10_000;
const STORE_RETRY_DELAYS_MS = [100, 300];

// nonce -> epoch ms after which the challenge can no longer verify (#1292).
// Entries only need to outlive their challenge's maxTime; after that the
// time-bound check rejects the challenge on its own.
const _usedNonces = new Map();
let _nonceCleanupTimer = null;

function getMaxNonceCache() {
  const configured = parseInt(process.env.SEP10_NONCE_CACHE_MAX ?? "", 10);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_NONCE_CACHE;
}

/**
 * Structured error for SEP-10 route/store failures (#587).
 */
export class Sep10AuthError extends Error {
  constructor(code, message, httpStatus = 400, { retryable = false, cause } = {}) {
    super(message);
    this.name = "Sep10AuthError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}

export function getHomeDomain() {
  const configured = process.env.HOME_DOMAIN;
  if (typeof configured === "string" && configured.trim().length > 0) {
    const check = validateAndSanitizeHomeDomain(configured);
    if (check.valid) return check.homeDomain;
    logger.warn({ code: check.code }, "Invalid HOME_DOMAIN configuration; falling back to localhost");
  }
  return DEFAULT_HOME_DOMAIN;
}

export function getNetworkPassphrase() {
  return NETWORK_PASSPHRASE;
}

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET environment variable is required for SEP-10 authentication");
  }
  return secret;
}

function stopNonceCleanup() {
  if (!_nonceCleanupTimer) return;
  clearInterval(_nonceCleanupTimer);
  _nonceCleanupTimer = null;
}

/**
 * Drop nonces whose challenges have expired (#1292).
 * @returns {number} how many entries were removed
 */
export function pruneExpiredNonces(nowMs = Date.now()) {
  let removed = 0;
  for (const [nonce, expiresAtMs] of _usedNonces) {
    if (expiresAtMs <= nowMs) {
      _usedNonces.delete(nonce);
      removed += 1;
    }
  }
  if (_usedNonces.size === 0) stopNonceCleanup();
  return removed;
}

function startNonceCleanup() {
  if (_nonceCleanupTimer) return;
  _nonceCleanupTimer = setInterval(() => pruneExpiredNonces(), NONCE_SWEEP_INTERVAL_MS);
  if (_nonceCleanupTimer.unref) _nonceCleanupTimer.unref();
}

/**
 * Keep the cache under its hard cap. Expired entries go first; if the cache
 * is still full of live nonces, the oldest are evicted (Map preserves
 * insertion order) rather than wiping the whole cache, which previously
 * discarded every live nonce at once and reopened replay for all of them.
 */
function enforceNonceCacheLimit() {
  const max = getMaxNonceCache();
  if (_usedNonces.size < max) return;

  pruneExpiredNonces();

  let evicted = 0;
  for (const nonce of _usedNonces.keys()) {
    if (_usedNonces.size < max) break;
    _usedNonces.delete(nonce);
    evicted += 1;
  }

  if (evicted > 0) {
    logger.warn({ evicted, max }, "sep10 nonce cache full; evicted oldest live nonces");
  }
}

/**
 * Atomically claim a challenge nonce (#1295).
 * The check and the insert run in the same synchronous tick, so two concurrent
 * verify requests for the same challenge can never both succeed.
 * @param {string} nonce
 * @param {number} [expiresAtSec] challenge maxTime; the entry is kept until then
 * @returns {boolean} true if the nonce was claimed, false if already used.
 */
export function consumeChallengeNonce(nonce, expiresAtSec) {
  if (
    typeof nonce !== "string" ||
    nonce.length < MIN_CHALLENGE_NONCE_LENGTH ||
    Buffer.byteLength(nonce, "utf8") > MAX_CHALLENGE_NONCE_BYTES ||
    STRICT_CONTROL_CHARS_RE.test(nonce)
  ) {
    return false;
  }

  const nowMs = Date.now();
  const existing = _usedNonces.get(nonce);
  if (existing !== undefined && existing > nowMs) {
    _sep10Metrics.nonceReplays += 1;
    return false;
  }

  enforceNonceCacheLimit();

  const expiresAtMs =
    Number.isFinite(expiresAtSec) && expiresAtSec > 0
      ? (expiresAtSec + 1) * 1000
      : nowMs + CHALLENGE_EXPIRES_IN * 1000;
  _usedNonces.set(nonce, expiresAtMs);
  startNonceCleanup();
  return true;
}

/**
 * Give a claimed nonce back when no session token was issued for it, e.g. the
 * merchant store was temporarily unavailable and the client was told to retry.
 */
export function releaseChallengeNonce(nonce) {
  if (typeof nonce !== "string" || nonce.length === 0 || STRICT_CONTROL_CHARS_RE.test(nonce)) return;
  _usedNonces.delete(nonce);
  if (_usedNonces.size === 0) stopNonceCleanup();
}

export function _resetNonceCacheForTests() {
  _usedNonces.clear();
  stopNonceCleanup();
}

export function _getNonceCacheStatsForTests() {
  return { size: _usedNonces.size, sweeping: _nonceCleanupTimer !== null };
}

function getServerSigningKey() {
  return process.env.SEP10_SERVER_SIGNING_KEY;
}

// ---------------------------------------------------------------------------
// Server keypair cache (#1030).
// The secret is decoded once and reused: per-request `fromSecret` calls are
// wasted ed25519 decodes, and re-reading env per call means a rotated/invalid
// secret fails different requests differently. Validity is established at
// first use (fail-fast with a clear error); tests reset via
// `_resetServerKeypairCacheForTests` when they swap the env.
// ---------------------------------------------------------------------------
let _serverKeypair = null;

export function getServerKeypair() {
  if (_serverKeypair) return _serverKeypair;
  const secret = getServerSigningKey();
  if (!secret) {
    throw new Error("SEP-0010 server signing key not configured");
  }
  try {
    _serverKeypair = StellarSdk.Keypair.fromSecret(secret);
  } catch {
    _serverKeypair = null;
    throw new Error("SEP-0010 server signing key is invalid (not a decodable secret seed)");
  }
  return _serverKeypair;
}

export function _resetServerKeypairCacheForTests() {
  _serverKeypair = null;
}

/**
 * Normalise a thrown value into an Error (#1293).
 * A store client rejecting with `null`/`undefined` would otherwise be rethrown
 * as-is, and `next(undefined)` makes Express treat the request as successful
 * and leave it hanging.
 */
function toError(value, label) {
  if (value instanceof Error) return value;
  const message =
    value && typeof value.message === "string"
      ? value.message
      : `${label} failed with a non-error rejection`;
  const error = new Error(message);
  if (value && typeof value === "object") {
    if (value.code !== undefined) error.code = value.code;
    if (value.status !== undefined) error.status = value.status;
  }
  return error;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRetryableSep10StoreError(error) {
  if (!error) return false;
  const message = String(error.message || "");
  return (
    /fetch failed|timeout|ECONNRESET|ETIMEDOUT|502|503|504|temporarily unavailable/i.test(
      message,
    ) || error.code === "PGRST000"
  );
}

/**
 * Retry transient store failures before surfacing a retryable 503 (#587).
 */
export async function withSep10StoreRecovery(fn, label) {
  let lastError = null;

  for (let attempt = 0; attempt <= STORE_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await fn();
    } catch (thrown) {
      const err = toError(thrown, label);
      lastError = err;
      if (!isRetryableSep10StoreError(err) || attempt === STORE_RETRY_DELAYS_MS.length) {
        if (isRetryableSep10StoreError(err)) {
          _sep10Metrics.storeErrors += 1;
          logger.warn({ label, attempt }, "sep10 store temporarily unavailable");
          throw new Sep10AuthError(
            "SERVICE_UNAVAILABLE",
            "Authentication store temporarily unavailable, please retry",
            503,
            { retryable: true, cause: err },
          );
        }
        _sep10Metrics.storeErrors += 1;
        throw err;
      }
      await sleep(STORE_RETRY_DELAYS_MS[attempt]);
    }
  }

  throw lastError;
}

/**
 * Sanitize a string for SEP-10 input boundaries: NFC-normalize, strip unsafe
 * control/bidi characters, and enforce maximum length.
 *
 * @param {unknown} value
 * @param {{ trim?: boolean, maxLength?: number }} [options]
 * @returns {string}
 */
export function sanitizeSep10String(
  value,
  { trim = true, maxLength = SEP10_SANITIZE_LIMITS.maxStringLength } = {},
) {
  if (typeof value !== "string") {
    throw new Sep10AuthError("INVALID_INPUT", "Expected string value", 400);
  }
  const cleaned = value.normalize("NFC").replace(UNSAFE_CONTROL_CHARS_RE, "");
  const normalized = trim ? cleaned.trim() : cleaned;
  if (normalized.length > maxLength) {
    throw new Sep10AuthError(
      "INPUT_TOO_LONG",
      `Input exceeds maximum length of ${maxLength} characters`,
      400,
    );
  }
  return normalized;
}

/**
 * Recursively sanitize an untrusted SEP-10 JSON payload.
 * Drops prototype-pollution keys (__proto__, constructor, prototype), strips
 * unsafe control/bidi characters, rejects unsupported/non-finite types, and
 * bounds depth, key count, array length, and string length.
 *
 * @param {unknown} value
 * @param {Partial<typeof SEP10_SANITIZE_LIMITS>} [limits]
 * @param {{ droppedKeys?: string[] }} [report]
 */
export function sanitizeSep10Payload(value, limits = {}, report = {}) {
  const opts = { ...SEP10_SANITIZE_LIMITS, ...limits };
  const dropped = report.droppedKeys ?? (report.droppedKeys = []);
  const seen = new WeakSet();

  function walk(node, depth, path) {
    if (node === null) return null;

    switch (typeof node) {
      case "string":
        if (node.length > opts.maxStringLength) {
          throw new Sep10AuthError(
            "PAYLOAD_STRING_TOO_LONG",
            `String at ${path} exceeds ${opts.maxStringLength} characters`,
            400,
          );
        }
        return node.normalize("NFC").replace(UNSAFE_CONTROL_CHARS_RE, "");
      case "number":
        if (!Number.isFinite(node)) {
          throw new Sep10AuthError("INVALID_PAYLOAD", `Number at ${path} must be finite`, 400);
        }
        return node;
      case "boolean":
        return node;
      case "undefined":
      case "function":
      case "symbol":
        return undefined;
      case "bigint":
        throw new Sep10AuthError("INVALID_PAYLOAD", `BigInt at ${path} is not allowed`, 400);
      default:
        break;
    }

    if (node instanceof Date) {
      if (Number.isNaN(node.getTime())) {
        throw new Sep10AuthError("INVALID_PAYLOAD", `Invalid date at ${path}`, 400);
      }
      return node.toISOString();
    }

    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      throw new Sep10AuthError("INVALID_PAYLOAD", `Binary data at ${path} is not allowed`, 400);
    }

    if (seen.has(node)) {
      throw new Sep10AuthError("INVALID_PAYLOAD", `Circular reference at ${path}`, 400);
    }

    if (depth >= opts.maxDepth) {
      throw new Sep10AuthError(
        "PAYLOAD_DEPTH_EXCEEDED",
        `Payload nesting exceeds maximum depth of ${opts.maxDepth}`,
        400,
      );
    }

    seen.add(node);
    try {
      if (Array.isArray(node)) {
        if (node.length > opts.maxArrayLength) {
          throw new Sep10AuthError(
            "PAYLOAD_ARRAY_TOO_LARGE",
            `Array at ${path} exceeds ${opts.maxArrayLength} items`,
            400,
          );
        }
        const outArr = [];
        for (let i = 0; i < node.length; i += 1) {
          const item = walk(node[i], depth + 1, `${path}[${i}]`);
          outArr.push(item === undefined ? null : item);
        }
        return outArr;
      }

      // Check own keys including non-enumerable prototype keys like JSON-parsed
      // `["__proto__"]` via Object.keys + explicit ownPropertyNames guard.
      const ownNames = Object.getOwnPropertyNames(node);
      if (ownNames.length > opts.maxKeysPerObject) {
        throw new Sep10AuthError(
          "PAYLOAD_TOO_MANY_KEYS",
          `Object at ${path} exceeds ${opts.maxKeysPerObject} keys`,
          400,
        );
      }

      const outObj = {};
      for (const key of ownNames) {
        if (FORBIDDEN_KEYS.has(key)) {
          dropped.push(path === "$" ? key : `${path}.${key}`);
          _sep10Metrics.droppedPrototypeKeys += 1;
          continue;
        }
        const cleanedKey = key.normalize("NFC").replace(UNSAFE_CONTROL_CHARS_RE, "");
        if (FORBIDDEN_KEYS.has(cleanedKey)) {
          dropped.push(path === "$" ? key : `${path}.${key}`);
          _sep10Metrics.droppedPrototypeKeys += 1;
          continue;
        }
        const sanitizedValue = walk(node[key], depth + 1, `${path}.${cleanedKey}`);
        if (sanitizedValue !== undefined) {
          Object.defineProperty(outObj, cleanedKey, {
            value: sanitizedValue,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      return outObj;
    } finally {
      seen.delete(node);
    }
  }

  _sep10Metrics.payloadsSanitized += 1;
  const sanitized = walk(value, 0, "$");
  if (dropped.length > 0) {
    logger.warn({ droppedCount: dropped.length, droppedKeys: dropped }, "sep10 dropped forbidden keys");
  }
  return sanitized;
}

/**
 * Validate and normalize a SEP-0010 home domain.
 * Ensures the domain has valid hostname characters and leaves room for the
 * `" auth"` suffix inside Stellar's 64-byte manageData key limit.
 *
 * @param {unknown} homeDomain
 * @returns {{ valid: true, homeDomain: string } | { valid: false, error: string, code: string }}
 */
export function validateAndSanitizeHomeDomain(homeDomain) {
  if (typeof homeDomain !== "string") {
    return { valid: false, error: "Home domain must be a string", code: "INVALID_HOME_DOMAIN" };
  }
  if (STRICT_CONTROL_CHARS_RE.test(homeDomain)) {
    return {
      valid: false,
      error: "Home domain contains invalid control characters",
      code: "INVALID_HOME_DOMAIN",
    };
  }
  const trimmed = homeDomain.normalize("NFC").trim();
  if (trimmed.length === 0) {
    return { valid: false, error: "Home domain is required", code: "INVALID_HOME_DOMAIN" };
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_HOME_DOMAIN_BYTES) {
    return {
      valid: false,
      error: `Home domain exceeds ${MAX_HOME_DOMAIN_BYTES} bytes`,
      code: "INVALID_HOME_DOMAIN",
    };
  }
  if (!HOME_DOMAIN_RE.test(trimmed)) {
    return { valid: false, error: "Invalid home domain format", code: "INVALID_HOME_DOMAIN" };
  }
  if (trimmed.includes(":")) {
    const portStr = trimmed.split(":")[1];
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { valid: false, error: "Invalid home domain port", code: "INVALID_HOME_DOMAIN" };
    }
  }
  return { valid: true, homeDomain: trimmed };
}

/**
 * Validate and sanitize a client Stellar Ed25519 public key (G...).
 *
 * @param {unknown} clientAccountId
 * @returns {{ valid: true, account: string } | { valid: false, error: string, code: string }}
 */
export function validateAndSanitizeStellarAccount(clientAccountId) {
  if (typeof clientAccountId !== "string") {
    return { valid: false, error: "Invalid client account", code: "INVALID_ACCOUNT" };
  }
  if (STRICT_CONTROL_CHARS_RE.test(clientAccountId)) {
    return { valid: false, error: "Invalid client account", code: "INVALID_ACCOUNT" };
  }
  const trimmed = clientAccountId.normalize("NFC").trim();
  if (trimmed.length !== 56 || !StellarSdk.StrKey.isValidEd25519PublicKey(trimmed)) {
    return { valid: false, error: "Invalid client account", code: "INVALID_ACCOUNT" };
  }
  try {
    StellarSdk.Keypair.fromPublicKey(trimmed);
    return { valid: true, account: trimmed };
  } catch {
    return { valid: false, error: "Invalid client account", code: "INVALID_ACCOUNT" };
  }
}

/**
 * Guard against oversized, control-character-injected, or malformed challenge XDR before parsing (#588).
 * @returns {{ valid: true, sanitizedXdr: string } | { valid: false, error: string }}
 */
export function validateChallengeXdr(challengeXdr) {
  if (typeof challengeXdr !== "string") {
    return { valid: false, error: "Missing challenge transaction" };
  }

  if (STRICT_CONTROL_CHARS_RE.test(challengeXdr)) {
    return { valid: false, error: "Invalid challenge transaction encoding" };
  }

  const trimmed = challengeXdr.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: "Missing challenge transaction" };
  }

  if (trimmed.length > MAX_CHALLENGE_XDR_BYTES) {
    return { valid: false, error: "Challenge transaction exceeds maximum size" };
  }

  if (trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    return { valid: false, error: "Invalid challenge transaction encoding" };
  }

  return { valid: true, sanitizedXdr: trimmed };
}

/**
 * Validate and sanitize a SEP-10 `/auth/challenge` or `/auth/verify` payload
 * object with strict key allowlisting.
 */
export function validateSep10ChallengePayload(payload) {
  const sanitized = sanitizeSep10Payload(payload);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    recordValidationFailure("INVALID_PAYLOAD");
    throw new Sep10AuthError("INVALID_PAYLOAD", "Challenge payload must be an object", 400);
  }
  const extraKeys = Object.keys(sanitized).filter((k) => k !== "account");
  if (extraKeys.length > 0) {
    recordValidationFailure("UNKNOWN_FIELDS", { extraKeys });
    throw new Sep10AuthError(
      "UNKNOWN_FIELDS",
      `Unexpected fields in challenge payload: ${extraKeys.join(", ")}`,
      400,
    );
  }
  const accountCheck = validateAndSanitizeStellarAccount(sanitized.account);
  if (!accountCheck.valid) {
    recordValidationFailure(accountCheck.code);
    throw new Sep10AuthError(accountCheck.code, "Invalid client Stellar account", 400);
  }
  return { account: accountCheck.account };
}

export function validateSep10VerifyPayload(payload) {
  const sanitized = sanitizeSep10Payload(payload);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    recordValidationFailure("INVALID_PAYLOAD");
    throw new Sep10AuthError("INVALID_PAYLOAD", "Verification payload must be an object", 400);
  }
  const extraKeys = Object.keys(sanitized).filter((k) => k !== "transaction");
  if (extraKeys.length > 0) {
    recordValidationFailure("UNKNOWN_FIELDS", { extraKeys });
    throw new Sep10AuthError(
      "UNKNOWN_FIELDS",
      `Unexpected fields in verification payload: ${extraKeys.join(", ")}`,
      400,
    );
  }
  const xdrCheck = validateChallengeXdr(sanitized.transaction);
  if (!xdrCheck.valid) {
    recordValidationFailure("INVALID_XDR");
    throw new Sep10AuthError("INVALID_XDR", xdrCheck.error, 400);
  }
  return { transaction: xdrCheck.sanitizedXdr };
}

export function generateChallenge(clientAccountId, homeDomain = getHomeDomain()) {
  // Cached singleton — decoded once, never re-read per request.
  const serverKeypair = getServerKeypair();

  const accountCheck = validateAndSanitizeStellarAccount(clientAccountId);
  if (!accountCheck.valid) {
    recordValidationFailure("INVALID_ACCOUNT", { stage: "generateChallenge" });
    throw new Error("Invalid client Stellar account");
  }

  const domainCheck = validateAndSanitizeHomeDomain(homeDomain);
  if (!domainCheck.valid) {
    recordValidationFailure(domainCheck.code, { stage: "generateChallenge" });
    throw new Sep10AuthError(domainCheck.code, domainCheck.error, 400);
  }

  const sanitizedAccount = accountCheck.account;
  const sanitizedDomain = domainCheck.homeDomain;
  const nonce = randomBytes(32).toString("base64");

  const now = Math.floor(Date.now() / 1000);
  const minTime = now.toString();
  const maxTime = (now + CHALLENGE_EXPIRES_IN).toString();

  const account = new StellarSdk.Account(serverKeypair.publicKey(), "-1");

  const transaction = new StellarSdk.TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: NETWORK_PASSPHRASE,
    timebounds: {
      minTime,
      maxTime,
    },
  })
    .addOperation(
      StellarSdk.Operation.manageData({
        name: `${sanitizedDomain} auth`,
        value: nonce,
        source: sanitizedAccount,
      }),
    )
    .build();

  transaction.sign(serverKeypair);
  _sep10Metrics.challengesGenerated += 1;

  return transaction.toXDR();
}

/**
 * Verify a signed SEP-0010 challenge transaction.
 * On success the challenge nonce is consumed and returned so the caller can
 * release it if it fails to issue a session token.
 * @returns {{ valid: boolean, nonce?: string, error?: string, code?: string }}
 */
export function verifyChallenge(challengeXdr, clientAccountId, homeDomain = getHomeDomain()) {
  // Cached singleton — same instance that signed the challenge.
  let serverKeypair;
  try {
    serverKeypair = getServerKeypair();
  } catch {
    recordValidationFailure("NOT_CONFIGURED", { stage: "verifyChallenge" });
    return { valid: false, error: "SEP-0010 not configured", code: "NOT_CONFIGURED" };
  }

  const xdrValidation = validateChallengeXdr(challengeXdr);
  if (!xdrValidation.valid) {
    recordValidationFailure("INVALID_XDR", { stage: "verifyChallenge" });
    return { valid: false, error: xdrValidation.error, code: "INVALID_XDR" };
  }

  const accountCheck = validateAndSanitizeStellarAccount(clientAccountId);
  if (!accountCheck.valid) {
    recordValidationFailure("INVALID_ACCOUNT", { stage: "verifyChallenge" });
    return { valid: false, error: "Invalid client account", code: "INVALID_ACCOUNT" };
  }

  const domainCheck = validateAndSanitizeHomeDomain(homeDomain);
  if (!domainCheck.valid) {
    recordValidationFailure(domainCheck.code, { stage: "verifyChallenge" });
    return { valid: false, error: domainCheck.error, code: domainCheck.code };
  }

  const sanitizedXdr = xdrValidation.sanitizedXdr;
  const sanitizedAccount = accountCheck.account;
  const sanitizedDomain = domainCheck.homeDomain;

  try {
    const transaction = new StellarSdk.TransactionBuilder.fromXDR(
      sanitizedXdr,
      NETWORK_PASSPHRASE,
    );

    // A FeeBumpTransaction proxies `operations` but has no `timeBounds`, which
    // previously crashed the time-bound destructuring below (#1293).
    if (!(transaction instanceof StellarSdk.Transaction)) {
      recordValidationFailure("INVALID_STRUCTURE", { reason: "not_transaction" });
      return { valid: false, error: "Invalid challenge structure", code: "INVALID_STRUCTURE" };
    }

    // SEP-10: the challenge must be sourced from the server account with
    // sequence number 0 so it can never be submitted to the network (#1294).
    if (transaction.source !== serverKeypair.publicKey() || transaction.sequence !== "0") {
      recordValidationFailure("INVALID_STRUCTURE", { reason: "source_or_sequence" });
      return {
        valid: false,
        error: "Challenge was not issued by this server",
        code: "INVALID_STRUCTURE",
      };
    }

    if (!Array.isArray(transaction.operations) || transaction.operations.length !== 1) {
      recordValidationFailure("INVALID_STRUCTURE", { reason: "operations_count" });
      return { valid: false, error: "Invalid challenge structure", code: "INVALID_STRUCTURE" };
    }

    const operation = transaction.operations[0];
    if (!operation || operation.type !== "manageData") {
      recordValidationFailure("INVALID_OPERATION");
      return { valid: false, error: "Invalid operation type", code: "INVALID_OPERATION" };
    }

    if (operation.source !== sanitizedAccount) {
      recordValidationFailure("ACCOUNT_MISMATCH");
      return { valid: false, error: "Client account mismatch", code: "ACCOUNT_MISMATCH" };
    }

    const expectedName = `${sanitizedDomain} auth`;
    if (operation.name !== expectedName) {
      recordValidationFailure("HOME_DOMAIN_MISMATCH");
      return { valid: false, error: "Challenge data name mismatch", code: "HOME_DOMAIN_MISMATCH" };
    }

    const valueStr =
      typeof operation.value === "string" ? operation.value : operation.value?.toString("utf8");
    if (
      typeof valueStr !== "string" ||
      valueStr.length < MIN_CHALLENGE_NONCE_LENGTH ||
      Buffer.byteLength(valueStr, "utf8") > MAX_CHALLENGE_NONCE_BYTES ||
      STRICT_CONTROL_CHARS_RE.test(valueStr) ||
      !PRINTABLE_ASCII_RE.test(valueStr)
    ) {
      recordValidationFailure("INVALID_NONCE");
      return { valid: false, error: "Invalid challenge nonce", code: "INVALID_NONCE" };
    }

    if (!transaction.timeBounds) {
      recordValidationFailure("INVALID_TIME_BOUNDS", { reason: "missing" });
      return { valid: false, error: "Challenge missing time bounds", code: "INVALID_TIME_BOUNDS" };
    }

    const now = Math.floor(Date.now() / 1000);
    const minTime = parseInt(transaction.timeBounds.minTime, 10);
    const maxTime = parseInt(transaction.timeBounds.maxTime, 10);

    if (!Number.isFinite(minTime) || !Number.isFinite(maxTime)) {
      recordValidationFailure("INVALID_TIME_BOUNDS", { reason: "non_finite" });
      return { valid: false, error: "Challenge missing time bounds", code: "INVALID_TIME_BOUNDS" };
    }

    // Reject unbounded (maxTime 0) or overly long windows, which would keep a
    // leaked signed challenge usable far beyond CHALLENGE_EXPIRES_IN (#1294).
    if (maxTime === 0 || maxTime - minTime > CHALLENGE_EXPIRES_IN) {
      recordValidationFailure("INVALID_TIME_BOUNDS", { reason: "window_invalid" });
      return { valid: false, error: "Invalid challenge time bounds", code: "INVALID_TIME_BOUNDS" };
    }

    if (now < minTime || now > maxTime) {
      recordValidationFailure("CHALLENGE_EXPIRED");
      return { valid: false, error: "Challenge expired", code: "CHALLENGE_EXPIRED" };
    }

    const clientKeypair = StellarSdk.Keypair.fromPublicKey(sanitizedAccount);
    const signatureCheck = verifyChallengeSignatures(transaction, serverKeypair, clientKeypair);
    if (!signatureCheck.valid) {
      recordValidationFailure(signatureCheck.code, { stage: "signatures" });
      return signatureCheck;
    }

    // Claim the nonce only after every check has passed (#1295). Claiming it
    // earlier let an unsigned or tampered copy of an intercepted challenge
    // "burn" the nonce before the legitimate client submitted it.
    if (!consumeChallengeNonce(valueStr, maxTime)) {
      recordValidationFailure("NONCE_REPLAY");
      return { valid: false, error: "Challenge nonce already used", code: "NONCE_REPLAY" };
    }

    _sep10Metrics.challengesVerified += 1;
    return { valid: true, nonce: valueStr };
  } catch (err) {
    // Fail closed, but keep a trace so unexpected parser failures are visible.
    recordValidationFailure("AUTHENTICATION_FAILED", { err: err?.message });
    logger.warn({ err: err?.message }, "sep10 challenge verification failed unexpectedly");
    return { valid: false, error: "Authentication failed", code: "AUTHENTICATION_FAILED" };
  }
}

/**
 * SEP-10 allows exactly two signatures on a verified challenge: the server's
 * and the client's (#585). Anything more is rejected before any Ed25519 work.
 */
export const SEP10_MAX_CHALLENGE_SIGNATURES = 2;

/**
 * Cryptographically verify a challenge's signatures (#585).
 *
 * Each decorated signature is classified exactly once. Its 4-byte hint must
 * match the candidate signer's `signatureHint()` before the (comparatively
 * expensive) Ed25519 verification runs against the transaction hash, so a
 * junk signature never costs a verify and each real one costs one. The count
 * cap bounds the worst case: without it, a forged challenge carrying the
 * network maximum of 20 signatures forced ~60 verifications per request.
 *
 * @returns {{ valid: true } | { valid: false, error: string, code: string }}
 */
export function verifyChallengeSignatures(transaction, serverKeypair, clientKeypair) {
  const signatures = Array.isArray(transaction.signatures) ? transaction.signatures : [];

  if (signatures.length > SEP10_MAX_CHALLENGE_SIGNATURES) {
    return {
      valid: false,
      error: "Challenge carries unrecognized signatures",
      code: "UNRECOGNIZED_SIGNATURE",
    };
  }

  const txHash = transaction.hash();
  const serverHint = serverKeypair.signatureHint();
  const clientHint = clientKeypair.signatureHint();

  const signedBy = (keypair, hint, decorated) => {
    try {
      return decorated.hint().equals(hint) && keypair.verify(txHash, decorated.signature());
    } catch {
      return false;
    }
  };

  let serverSigned = false;
  let clientSigned = false;
  let unrecognized = false;
  for (const decorated of signatures) {
    if (!serverSigned && signedBy(serverKeypair, serverHint, decorated)) {
      serverSigned = true;
    } else if (!clientSigned && signedBy(clientKeypair, clientHint, decorated)) {
      clientSigned = true;
    } else {
      // A third-party key, a forged/tampered signature, or a duplicate.
      unrecognized = true;
    }
  }

  if (!serverSigned) {
    return { valid: false, error: "Server signature missing", code: "SERVER_SIGNATURE_MISSING" };
  }
  if (!clientSigned) {
    return {
      valid: false,
      error: "Client signature missing or invalid",
      code: "CLIENT_SIGNATURE_INVALID",
    };
  }
  // SEP-10: no signatures other than the server's and the client's (#1294).
  if (unrecognized) {
    return {
      valid: false,
      error: "Challenge carries unrecognized signatures",
      code: "UNRECOGNIZED_SIGNATURE",
    };
  }
  return { valid: true };
}

/**
 * Look up a merchant by Stellar recipient with transient-error recovery (#587).
 */
export async function lookupMerchantByStellarAddress(clientAccount, supabaseClient) {
  const accountCheck = validateAndSanitizeStellarAccount(clientAccount);
  if (!accountCheck.valid) {
    recordValidationFailure("INVALID_ACCOUNT", { stage: "lookupMerchantByStellarAddress" });
    throw new Sep10AuthError(
      "INVALID_ACCOUNT",
      typeof clientAccount !== "string" || clientAccount.length === 0
        ? "Stellar account is required"
        : "Invalid client Stellar account",
      400,
    );
  }
  if (!supabaseClient || typeof supabaseClient.from !== "function") {
    throw new Error("SEP-10 merchant lookup requires a store client");
  }

  return withSep10StoreRecovery(async () => {
    const response = await supabaseClient
      .from("merchants")
      .select("id, email, business_name, notification_email")
      .eq("recipient", accountCheck.account)
      .is("deleted_at", null)
      // Two rows are enough to tell "exactly one" from "ambiguous", so stop
      // there instead of reading every merchant sharing the address (#586).
      // Served by idx_merchants_sep10_active_recipient as an index-only scan.
      .limit(2)
      .maybeSingle();

    if (!response) {
      throw new Error("SEP-10 merchant lookup returned no response");
    }

    const { data, error } = response;

    if (error) {
      // `merchants.recipient` is not unique. When several merchants share the
      // address, maybeSingle() reports PGRST116; refuse to authenticate rather
      // than surface a 500 or risk binding the session to the wrong merchant.
      if (error.code === "PGRST116") {
        logger.warn("sep10 merchant lookup matched multiple merchants for one Stellar address");
        throw new Sep10AuthError(
          "AMBIGUOUS_MERCHANT",
          "Multiple merchant accounts are linked to this Stellar address",
          409,
        );
      }
      if (isRetryableSep10StoreError(error)) {
        throw error;
      }
      error.status = 500;
      throw error;
    }

    return data ?? null;
  }, "sep10_merchant_lookup");
}

function sanitizeSessionIdentity(merchantId, email) {
  if (merchantId === null || merchantId === undefined || merchantId === "") {
    throw new Error("Cannot issue a session token without a merchant id");
  }
  if (typeof merchantId !== "string" && typeof merchantId !== "number") {
    throw new Sep10AuthError("INVALID_MERCHANT_ID", "Invalid merchant identifier type", 400);
  }
  if (typeof merchantId === "number" && !Number.isFinite(merchantId)) {
    throw new Sep10AuthError("INVALID_MERCHANT_ID", "Merchant identifier must be finite", 400);
  }

  const rawId = String(merchantId);
  if (STRICT_CONTROL_CHARS_RE.test(rawId)) {
    throw new Sep10AuthError(
      "INVALID_MERCHANT_ID",
      "Merchant identifier contains invalid control characters",
      400,
    );
  }
  const cleanId = rawId.normalize("NFC").trim();
  if (cleanId.length === 0) {
    throw new Error("Cannot issue a session token without a merchant id");
  }
  if (cleanId.length > MAX_MERCHANT_ID_LENGTH) {
    throw new Sep10AuthError(
      "INVALID_MERCHANT_ID",
      `Merchant identifier exceeds ${MAX_MERCHANT_ID_LENGTH} characters`,
      400,
    );
  }

  let cleanEmail;
  if (email !== undefined && email !== null) {
    if (typeof email !== "string") {
      throw new Sep10AuthError("INVALID_EMAIL", "Session email must be a string", 400);
    }
    if (STRICT_CONTROL_CHARS_RE.test(email)) {
      throw new Sep10AuthError(
        "INVALID_EMAIL",
        "Session email contains invalid control characters",
        400,
      );
    }
    cleanEmail = email.normalize("NFC").trim();
    if (cleanEmail.length > MAX_EMAIL_LENGTH) {
      throw new Sep10AuthError(
        "INVALID_EMAIL",
        `Session email exceeds ${MAX_EMAIL_LENGTH} characters`,
        400,
      );
    }
  }

  return { merchantId: typeof merchantId === "number" ? merchantId : cleanId, email: cleanEmail };
}

export function generateSessionToken(merchantId, email) {
  // Never mint a token whose subject is null/undefined (#1293).
  const sanitized = sanitizeSessionIdentity(merchantId, email);

  const token = jwt.sign(
    {
      id: sanitized.merchantId,
      email: sanitized.email,
      merchant_id: sanitized.merchantId,
    },
    getJwtSecret(),
    { algorithm: SESSION_TOKEN_ALGORITHM, expiresIn: "24h" },
  );
  _sep10Metrics.tokensIssued += 1;
  return token;
}

export function verifySessionToken(token) {
  if (typeof token !== "string") {
    _sep10Metrics.tokenVerificationFailures += 1;
    return { valid: false, error: "Invalid or expired session token" };
  }
  if (STRICT_CONTROL_CHARS_RE.test(token)) {
    _sep10Metrics.tokenVerificationFailures += 1;
    return { valid: false, error: "Invalid or expired session token" };
  }
  const trimmed = token.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_SESSION_TOKEN_BYTES ||
    !JWT_STRUCTURE_RE.test(trimmed)
  ) {
    _sep10Metrics.tokenVerificationFailures += 1;
    return { valid: false, error: "Invalid or expired session token" };
  }

  try {
    // Pin the algorithm so a token can't pick its own verification scheme (#1294).
    const rawPayload = jwt.verify(trimmed, getJwtSecret(), {
      algorithms: [SESSION_TOKEN_ALGORITHM],
    });
    const payload = sanitizeSep10Payload(rawPayload);
    if (
      !payload ||
      typeof payload !== "object" ||
      payload.id === undefined ||
      payload.id === null ||
      payload.id === "" ||
      payload.merchant_id === undefined ||
      payload.merchant_id === null ||
      payload.merchant_id === "" ||
      String(payload.id) !== String(payload.merchant_id)
    ) {
      _sep10Metrics.tokenVerificationFailures += 1;
      logger.warn("sep10 session token missing or mismatched merchant claims");
      return { valid: false, error: "Invalid or expired session token" };
    }
    _sep10Metrics.tokensVerified += 1;
    return { valid: true, payload };
  } catch {
    _sep10Metrics.tokenVerificationFailures += 1;
    return { valid: false, error: "Invalid or expired session token" };
  }
}
