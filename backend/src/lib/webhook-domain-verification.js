import { randomBytes } from "node:crypto";

const VERIFICATION_METADATA_KEY = "webhook_domain_verification";
const VERIFICATION_FILE_PATH = "/.well-known/stellar-pay-verification.txt";
const VERIFICATION_TIMEOUT_MS = 5_000;

// Allowed URL schemes for webhook endpoints.
const ALLOWED_SCHEMES = new Set(["https:", "http:"]);

// Maximum lengths to guard against oversized inputs.
const MAX_URL_LENGTH = 2_048;
const MAX_DOMAIN_LENGTH = 253;
const MAX_BODY_LENGTH = 65_536; // 64 KiB — prevents memory exhaustion on large responses

// Token format: spv_ prefix followed by exactly 48 hex chars.
const VERIFICATION_TOKEN_RE = /^spv_[a-f0-9]{48}$/;

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

/**
 * Validates and normalizes a webhook URL string.
 *
 * @param {unknown} rawUrl
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }}
 */
function validateWebhookUrl(rawUrl) {
  if (rawUrl === null || rawUrl === undefined || rawUrl === "") {
    return { ok: false, reason: "webhookUrl is required." };
  }
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "webhookUrl must be a string." };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "webhookUrl must not be blank." };
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return {
      ok: false,
      reason: `webhookUrl exceeds the maximum allowed length of ${MAX_URL_LENGTH} characters.`,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "webhookUrl is not a valid URL." };
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    return {
      ok: false,
      reason: `webhookUrl scheme "${parsed.protocol}" is not allowed. Use https or http.`,
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.length > MAX_DOMAIN_LENGTH) {
    return { ok: false, reason: "webhookUrl hostname is missing or too long." };
  }

  // Reject raw IP addresses — verification is domain-based.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return {
      ok: false,
      reason: "webhookUrl must use a domain name, not a raw IP address.",
    };
  }
  // Reject IPv6 bracket notation.
  if (hostname.startsWith("[")) {
    return {
      ok: false,
      reason: "webhookUrl must use a domain name, not an IPv6 address.",
    };
  }

  return { ok: true, url: parsed };
}

/**
 * Sanitizes a string field: trims whitespace and removes ASCII control chars.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function sanitizeString(value) {
  if (typeof value !== "string") return null;
  // Strip C0 control characters (U+0000–U+001F) except normal whitespace variants
  // that trim() already removes, plus DEL (U+007F).
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
}

/**
 * Validates that a verification token has the expected format.
 *
 * @param {unknown} token
 * @returns {boolean}
 */
function isValidVerificationToken(token) {
  return typeof token === "string" && VERIFICATION_TOKEN_RE.test(token);
}

// ---------------------------------------------------------------------------
// Internal normalization helpers (unchanged public API)
// ---------------------------------------------------------------------------

function normalizeMetadata(metadata) {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? { ...metadata }
    : {};
}

function normalizeVerification(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return null;
  }

  return {
    status: record.status === "verified" ? "verified" : "unverified",
    domain: sanitizeString(record.domain),
    verification_token: isValidVerificationToken(record.verification_token)
      ? record.verification_token
      : null,
    verification_file_url: sanitizeString(record.verification_file_url),
    checked_at: sanitizeString(record.checked_at),
    verified_at: sanitizeString(record.verified_at),
    failure_reason: sanitizeString(record.failure_reason),
  };
}

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

/**
 * Returns the well-known verification file URL for a given webhook URL.
 *
 * @param {string} webhookUrl - A valid webhook URL.
 * @returns {string}
 * @throws {Error} When webhookUrl fails validation.
 */
export function getWebhookVerificationFileUrl(webhookUrl) {
  const validation = validateWebhookUrl(webhookUrl);
  if (!validation.ok) {
    throw new Error(`Invalid webhookUrl: ${validation.reason}`);
  }
  return `${validation.url.origin}${VERIFICATION_FILE_PATH}`;
}

/**
 * Returns the lowercase hostname for a given webhook URL.
 *
 * @param {string} webhookUrl - A valid webhook URL.
 * @returns {string}
 * @throws {Error} When webhookUrl fails validation.
 */
export function getWebhookVerificationDomain(webhookUrl) {
  const validation = validateWebhookUrl(webhookUrl);
  if (!validation.ok) {
    throw new Error(`Invalid webhookUrl: ${validation.reason}`);
  }
  return validation.url.hostname.toLowerCase();
}

function buildVerificationToken() {
  return `spv_${randomBytes(24).toString("hex")}`;
}

// ---------------------------------------------------------------------------
// State management
// ---------------------------------------------------------------------------

/**
 * Reads the stored domain-verification record from metadata, optionally
 * cross-checking it against the current webhook URL's domain.
 *
 * @param {object|null} metadata
 * @param {string} [webhookUrl]
 * @returns {object|null}
 */
export function readWebhookDomainVerification(metadata, webhookUrl = "") {
  const current = normalizeVerification(
    normalizeMetadata(metadata)[VERIFICATION_METADATA_KEY],
  );

  if (!current) {
    return null;
  }

  if (webhookUrl) {
    const validation = validateWebhookUrl(webhookUrl);
    if (!validation.ok) {
      return null;
    }
    const currentDomain = validation.url.hostname.toLowerCase();
    if (current.domain !== currentDomain) {
      return null;
    }
  }

  return current;
}

/**
 * Creates or reuses a domain-verification state for a webhook URL.
 *
 * When `webhookUrl` is falsy, any existing verification record is cleared.
 * When a valid token already exists for the same domain it is preserved so
 * callers can re-verify without issuing a new challenge.
 *
 * @param {string} webhookUrl
 * @param {object|null} metadata
 * @returns {{ metadata: object, verification: object|null }}
 * @throws {Error} When webhookUrl is non-empty but fails validation.
 */
export function createWebhookDomainVerificationState(webhookUrl, metadata) {
  const nextMetadata = normalizeMetadata(metadata);

  if (!webhookUrl) {
    delete nextMetadata[VERIFICATION_METADATA_KEY];
    return { metadata: nextMetadata, verification: null };
  }

  const validation = validateWebhookUrl(webhookUrl);
  if (!validation.ok) {
    throw new Error(`Invalid webhookUrl: ${validation.reason}`);
  }

  const existing = readWebhookDomainVerification(nextMetadata, webhookUrl);
  if (existing?.verification_token) {
    return { metadata: nextMetadata, verification: existing };
  }

  const domain = validation.url.hostname.toLowerCase();
  const verificationFileUrl = `${validation.url.origin}${VERIFICATION_FILE_PATH}`;

  const verification = {
    status: "unverified",
    domain,
    verification_token: buildVerificationToken(),
    verification_file_url: verificationFileUrl,
    checked_at: null,
    verified_at: null,
    failure_reason: null,
  };

  nextMetadata[VERIFICATION_METADATA_KEY] = verification;

  return { metadata: nextMetadata, verification };
}

// ---------------------------------------------------------------------------
// Verification runner
// ---------------------------------------------------------------------------

/**
 * Performs the HTTP challenge check against the well-known verification file.
 *
 * The response body is capped at {@link MAX_BODY_LENGTH} bytes to prevent
 * memory exhaustion from unexpectedly large responses. The token match is
 * performed only against lines that contain exclusively printable ASCII
 * characters, preventing trivially injected matches via control sequences.
 *
 * @param {object} params
 * @param {string} params.webhookUrl
 * @param {object|null} params.metadata
 * @param {function} [params.fetchImpl]
 * @returns {Promise<{ metadata: object, verification: object }>}
 * @throws {Error} When verification is not configured or webhookUrl is invalid.
 */
export async function verifyWebhookDomain({
  webhookUrl,
  metadata,
  fetchImpl = fetch,
}) {
  if (!webhookUrl) {
    throw new Error("Webhook domain verification is not configured.");
  }

  const urlValidation = validateWebhookUrl(webhookUrl);
  if (!urlValidation.ok) {
    throw new Error(`Invalid webhookUrl: ${urlValidation.reason}`);
  }

  const nextMetadata = normalizeMetadata(metadata);
  const verification = readWebhookDomainVerification(nextMetadata, webhookUrl);

  if (!verification?.verification_token) {
    throw new Error("Webhook domain verification is not configured.");
  }

  const checkedAt = new Date().toISOString();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), VERIFICATION_TIMEOUT_MS);

  try {
    const response = await fetchImpl(verification.verification_file_url, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "text/plain" },
    });

    if (!response.ok) {
      throw new Error(
        `Verification file request failed with status ${response.status}.`,
      );
    }

    // Cap the response body to prevent memory exhaustion.
    let body;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_LENGTH) {
          reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
      body = new TextDecoder().decode(
        chunks.reduce((acc, chunk) => {
          const merged = new Uint8Array(acc.byteLength + chunk.byteLength);
          merged.set(acc);
          merged.set(chunk, acc.byteLength);
          return merged;
        }, new Uint8Array()),
      );
    } else {
      body = await response.text();
      if (body.length > MAX_BODY_LENGTH) {
        body = body.slice(0, MAX_BODY_LENGTH);
      }
    }

    // Only compare lines that consist entirely of printable ASCII characters
    // to guard against control-character injection tricks.
    const matches = body
      .split(/\r?\n/g)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && /^[\x20-\x7E]+$/.test(line))
      .includes(verification.verification_token);

    const nextVerification = {
      ...verification,
      status: matches ? "verified" : "unverified",
      checked_at: checkedAt,
      verified_at: matches ? verification.verified_at || checkedAt : null,
      failure_reason: matches
        ? null
        : `Verification token not found at ${verification.verification_file_url}.`,
    };

    nextMetadata[VERIFICATION_METADATA_KEY] = nextVerification;

    return { metadata: nextMetadata, verification: nextVerification };
  } catch (err) {
    const nextVerification = {
      ...verification,
      status: "unverified",
      checked_at: checkedAt,
      verified_at: null,
      failure_reason:
        err instanceof Error
          ? err.name === "AbortError"
            ? "Verification file request timed out."
            : err.message
          : "Verification failed.",
    };

    nextMetadata[VERIFICATION_METADATA_KEY] = nextVerification;

    return { metadata: nextMetadata, verification: nextVerification };
  } finally {
    clearTimeout(timeoutId);
  }
}
