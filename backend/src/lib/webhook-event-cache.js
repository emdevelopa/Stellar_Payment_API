/**
 * Webhook Event Dispatcher Cache — Issue #1100
 *
 * Implements robust caching mechanism for webhook event dispatching
 * to reduce redundant processing and improve performance.
 *
 * Features:
 * - Event payload caching with TTL
 * - Delivery attempt tracking and deduplication
 * - Merchant subscription caching
 * - Circuit breaker for failed deliveries
 * - Metrics integration
 */

import { createHash } from "crypto";
import { logger } from "./logger.js";
import {
  webhookEventCacheHitTotal,
  webhookEventCacheMissTotal,
  webhookEventCacheSize,
  webhookEventDeduplicationCacheSize,
  webhookEventDeliveryAttemptsCached,
} from "./metrics.js";

const DEFAULT_CACHE_TTL = 300000;
const DEFAULT_MAX_ENTRIES = 10000;
export const DEDUPLICATION_WINDOW = 86400000;
export const MAX_RETRY_ATTEMPTS = 5;

// Input validation constants
const MAX_MERCHANT_ID_LENGTH = 128;
const MAX_EVENT_TYPE_LENGTH = 64;
const MAX_PAYMENT_ID_LENGTH = 128;
const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_PAYLOAD_BYTES = 1_048_576; // 1 MiB
const SAFE_STRING_PATTERN = /^[\w\-.:@/]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function sanitizeMerchantId(merchantId) {
  assertNonEmptyString(merchantId, "merchantId");
  if (merchantId.length > MAX_MERCHANT_ID_LENGTH) {
    throw new RangeError(`merchantId exceeds maximum length of ${MAX_MERCHANT_ID_LENGTH}`);
  }
  if (!SAFE_STRING_PATTERN.test(merchantId)) {
    throw new TypeError(`merchantId contains disallowed characters`);
  }
  return merchantId.trim();
}

function sanitizeEventType(eventType) {
  assertNonEmptyString(eventType, "eventType");
  if (eventType.length > MAX_EVENT_TYPE_LENGTH) {
    throw new RangeError(`eventType exceeds maximum length of ${MAX_EVENT_TYPE_LENGTH}`);
  }
  if (!SAFE_STRING_PATTERN.test(eventType)) {
    throw new TypeError(`eventType contains disallowed characters`);
  }
  return eventType.trim();
}

function sanitizePaymentId(paymentId) {
  assertNonEmptyString(paymentId, "paymentId");
  if (paymentId.length > MAX_PAYMENT_ID_LENGTH) {
    throw new RangeError(`paymentId exceeds maximum length of ${MAX_PAYMENT_ID_LENGTH}`);
  }
  if (!SAFE_STRING_PATTERN.test(paymentId) && !UUID_PATTERN.test(paymentId)) {
    throw new TypeError(`paymentId contains disallowed characters`);
  }
  return paymentId.trim();
}

function sanitizeWebhookUrl(webhookUrl) {
  assertNonEmptyString(webhookUrl, "webhookUrl");
  if (webhookUrl.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new RangeError(`webhookUrl exceeds maximum length of ${MAX_WEBHOOK_URL_LENGTH}`);
  }
  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    throw new TypeError(`webhookUrl is not a valid URL`);
  }
  if (!["https:", "http:"].includes(parsed.protocol)) {
    throw new TypeError(`webhookUrl must use http or https`);
  }
  return webhookUrl.trim();
}

function validatePayload(payload) {
  if (payload === null || payload === undefined) {
    throw new TypeError(`payload must not be null or undefined`);
  }
  if (typeof payload !== "object") {
    throw new TypeError(`payload must be an object`);
  }
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`payload exceeds maximum size of ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return payload;
}

class WebhookEventCache {
  constructor(options = {}) {
    this.ttl = options.ttl || DEFAULT_CACHE_TTL;
    this.maxEntries = options.maxEntries || DEFAULT_MAX_ENTRIES;
    this.payloadCache = new Map();
    this.deliveryAttempts = new Map();
    this.merchantSubscriptions = new Map();
    this.circuitBreakers = new Map();
  }

  generateEventKey(merchantId, eventType, paymentId) {
    merchantId = sanitizeMerchantId(merchantId);
    eventType = sanitizeEventType(eventType);
    paymentId = sanitizePaymentId(paymentId);
    return `${merchantId}:${eventType}:${paymentId}`;
  }

  generatePayloadHash(payload) {
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }

  generateDeduplicationKey(merchantId, webhookUrl, payloadHash) {
    merchantId = sanitizeMerchantId(merchantId);
    webhookUrl = sanitizeWebhookUrl(webhookUrl);
    return `${merchantId}:${webhookUrl}:${payloadHash}`;
  }

  getPayload(merchantId, eventType, paymentId) {
    const key = this.generateEventKey(merchantId, eventType, paymentId);
    const cached = this.payloadCache.get(key);

    if (cached && typeof cached.timestamp === "number" && Date.now() - cached.timestamp < this.ttl) {
      webhookEventCacheHitTotal.inc({ event_type: eventType });
      logger.debug({ key }, "Webhook payload cache hit");
      return cached.payload;
    }

    if (cached) {
      this.payloadCache.delete(key);
    }

    webhookEventCacheMissTotal.inc({ event_type: eventType });
    return null;
  }

  setPayload(merchantId, eventType, paymentId, payload) {
    validatePayload(payload);
    const key = this.generateEventKey(merchantId, eventType, paymentId);

    if (this.payloadCache.size >= this.maxEntries) {
      const firstKey = this.payloadCache.keys().next().value;
      this.payloadCache.delete(firstKey);
    }

    this.payloadCache.set(key, {
      payload,
      timestamp: Date.now(),
    });

    webhookEventCacheSize.set(this.payloadCache.size);
    logger.debug({ key, eventType }, "Webhook payload cached");
  }

  shouldDeduplicate(merchantId, webhookUrl, payload) {
    const payloadHash = this.generatePayloadHash(payload);
    const dedupeKey = this.generateDeduplicationKey(merchantId, webhookUrl, payloadHash);
    const cached = this.deliveryAttempts.get(dedupeKey);

    if (cached) {
      const timeSinceLastAttempt = Date.now() - cached.lastAttempt;
      const withinWindow = timeSinceLastAttempt < DEDUPLICATION_WINDOW;
      const withinRetryLimit = cached.attempts < MAX_RETRY_ATTEMPTS;

      if (withinWindow && withinRetryLimit) {
        webhookEventDeliveryAttemptsCached.inc({ action: "deduplicated" });
        return true;
      }

      if (!withinWindow) {
        this.deliveryAttempts.delete(dedupeKey);
      }
    }

    return false;
  }

  recordDeliveryAttempt(merchantId, webhookUrl, payload) {
    const payloadHash = this.generatePayloadHash(payload);
    const dedupeKey = this.generateDeduplicationKey(merchantId, webhookUrl, payloadHash);
    const cached = this.deliveryAttempts.get(dedupeKey);

    if (cached) {
      cached.attempts++;
      cached.lastAttempt = Date.now();
      cached.failureReasons.push({
        timestamp: Date.now(),
        reason: "delivery_failed",
      });
    } else {
      this.deliveryAttempts.set(dedupeKey, {
        attempts: 1,
        lastAttempt: Date.now(),
        failureReasons: [],
        payloadHash,
      });
    }

    if (this.deliveryAttempts.size >= this.maxEntries) {
      const oldestKey = this.deliveryAttempts.keys().next().value;
      this.deliveryAttempts.delete(oldestKey);
    }

    webhookEventDeduplicationCacheSize.set(this.deliveryAttempts.size);
  }

  recordDeliverySuccess(merchantId, webhookUrl, payload) {
    const payloadHash = this.generatePayloadHash(payload);
    const dedupeKey = this.generateDeduplicationKey(merchantId, webhookUrl, payloadHash);
    this.deliveryAttempts.delete(dedupeKey);
    webhookEventDeduplicationCacheSize.set(this.deliveryAttempts.size);
    webhookEventDeliveryAttemptsCached.inc({ action: "success" });
  }

  getDeliveryAttemptCount(merchantId, webhookUrl, payload) {
    const payloadHash = this.generatePayloadHash(payload);
    const dedupeKey = this.generateDeduplicationKey(merchantId, webhookUrl, payloadHash);
    const cached = this.deliveryAttempts.get(dedupeKey);
    return cached ? cached.attempts : 0;
  }

  cacheSubscriptions(merchantId, subscriptions) {
    merchantId = sanitizeMerchantId(merchantId);
    if (!Array.isArray(subscriptions)) {
      throw new TypeError(`subscriptions must be an array`);
    }
    const key = `subscriptions:${merchantId}`;
    this.merchantSubscriptions.set(key, {
      subscriptions,
      timestamp: Date.now(),
    });

    logger.debug(
      { merchantId, count: subscriptions.length },
      "Webhook subscriptions cached"
    );
  }

  getSubscriptions(merchantId) {
    merchantId = sanitizeMerchantId(merchantId);
    const key = `subscriptions:${merchantId}`;
    const cached = this.merchantSubscriptions.get(key);

    if (cached && Date.now() - cached.timestamp < this.ttl) {
      return cached.subscriptions;
    }

    if (cached) {
      this.merchantSubscriptions.delete(key);
    }

    return null;
  }

  invalidateSubscriptions(merchantId) {
    const key = `subscriptions:${merchantId}`;
    this.merchantSubscriptions.delete(key);
    logger.debug({ merchantId }, "Webhook subscriptions cache invalidated");
  }

  openCircuitBreaker(merchantId, webhookUrl, reason = "max_failures") {
    const key = `cb:${merchantId}:${webhookUrl}`;
    this.circuitBreakers.set(key, {
      opened: true,
      reason,
      timestamp: Date.now(),
      failureCount: 0,
    });

    logger.warn(
      { merchantId, webhookUrl, reason },
      "Circuit breaker opened for webhook"
    );
  }

  closeCircuitBreaker(merchantId, webhookUrl) {
    const key = `cb:${merchantId}:${webhookUrl}`;
    this.circuitBreakers.delete(key);
    logger.info(
      { merchantId, webhookUrl },
      "Circuit breaker closed for webhook"
    );
  }

  isCircuitBreakerOpen(merchantId, webhookUrl) {
    const key = `cb:${merchantId}:${webhookUrl}`;
    const cb = this.circuitBreakers.get(key);

    if (!cb) return false;

    const timeSinceFail = Date.now() - cb.timestamp;
    const resetThreshold = 300000;

    if (timeSinceFail > resetThreshold) {
      this.closeCircuitBreaker(merchantId, webhookUrl);
      return false;
    }

    return cb.opened;
  }

  incrementCircuitBreakerFailures(merchantId, webhookUrl) {
    const key = `cb:${merchantId}:${webhookUrl}`;
    const cb = this.circuitBreakers.get(key);

    if (cb) {
      cb.failureCount++;
      if (cb.failureCount >= 5) {
        this.openCircuitBreaker(merchantId, webhookUrl, "failure_threshold_exceeded");
      }
    }
  }

  getStats() {
    return {
      payloadCacheSize: this.payloadCache.size,
      deduplicationCacheSize: this.deliveryAttempts.size,
      subscriptionsCacheSize: this.merchantSubscriptions.size,
      circuitBreakerCount: this.circuitBreakers.size,
    };
  }

  clear() {
    this.payloadCache.clear();
    this.deliveryAttempts.clear();
    this.merchantSubscriptions.clear();
    this.circuitBreakers.clear();
    webhookEventCacheSize.set(0);
    webhookEventDeduplicationCacheSize.set(0);

    logger.info("Webhook event cache cleared");
  }

  clearExpiredEntries() {
    const now = Date.now();
    let expiredCount = 0;

    for (const [key, entry] of this.payloadCache.entries()) {
      if (now - entry.timestamp > this.ttl) {
        this.payloadCache.delete(key);
        expiredCount++;
      }
    }

    for (const [key, entry] of this.deliveryAttempts.entries()) {
      if (now - entry.lastAttempt > DEDUPLICATION_WINDOW) {
        this.deliveryAttempts.delete(key);
        expiredCount++;
      }
    }

    for (const [key, entry] of this.merchantSubscriptions.entries()) {
      if (now - entry.timestamp > this.ttl) {
        this.merchantSubscriptions.delete(key);
        expiredCount++;
      }
    }

    webhookEventCacheSize.set(this.payloadCache.size);
    webhookEventDeduplicationCacheSize.set(this.deliveryAttempts.size);

    if (expiredCount > 0) {
      logger.debug({ expiredCount }, "Expired webhook cache entries cleaned");
    }

    return expiredCount;
  }
}

export const webhookEventCache = new WebhookEventCache();

export function getWebhookEventCache(options) {
  return new WebhookEventCache(options);
}
