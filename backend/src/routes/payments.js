import "dotenv/config";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger.js";
import express from "express";
import { paymentService } from "../services/paymentService.js";
import { validateUuidParam } from "../lib/validate-uuid.js";
import {
  paymentSessionZodSchema,
  paymentZodSchema,
  refundConfirmSchema,
  pathPaymentQuoteQuerySchema,
  paymentsListQuerySchema
} from "../lib/request-schemas.js";
import { validateRequest } from "../lib/validation.js";
import { createCreatePaymentRateLimit } from "../lib/create-payment-rate-limit.js";
import { createVerifyPaymentRateLimit } from "../lib/rate-limit.js";
import { createPathPaymentQuoteRateLimit } from "../lib/path-payment-quote-rate-limit.js";
import { requireApiKeyAuth } from "../lib/auth.js";
import { recaptchaMiddleware } from "../lib/recaptcha.js";
import { sendWebhook, isEventSubscribed } from "../lib/webhooks.js";
import { sendReceiptEmail } from "../lib/email.js";
import { renderReceiptEmail } from "../lib/email-templates.js";
import { resolveBrandingConfig } from "../lib/branding.js";
import { generatePaginationLinks } from "../lib/pagination-links.js";

import {
  connectRedisClient,
  getCachedPayment,
  setCachedPayment,
  invalidatePaymentCache,
} from "../lib/redis.js";
import { getPayloadForVersion } from "../webhooks/resolver.js";
import { streamManager } from "../lib/stream-manager.js";
import {
  exchangeRateQuoteRequests,
  exchangeRateQuoteDuration,
  exchangeRateSlippageApplied,
  paymentCreatedCounter,
  paymentConfirmedCounter,
  paymentConfirmationLatency,
  paymentFailedCounter,
} from "../lib/metrics.js";
import { sanitizeMetadataMiddleware } from "../lib/sanitize-metadata.js";
import { validatePaymentSession } from "../lib/payment-session-validator.js";
import { getSupabaseClient } from "../lib/supabase-client.js";
import { insertPaymentSessionWithRetry } from "../lib/payment-session-retry.js";
import {
  withPaymentSessionLock,
  PAYMENT_SESSION_IN_PROGRESS,
} from "../lib/payment-session-lock.js";
import { lookupIdempotentResponse } from "../lib/idempotency.js";
// Payment Processor Telemetry: every label is sanitised and validated before
// it reaches Prometheus (issue #1477); reads retry with backoff (#1479).
import {
  recordSessionTelemetry,
  recordVerificationTelemetry,
  recordStatusCacheTelemetry,
} from "../lib/payment-processor-telemetry.js";
import { retryProcessorRead } from "../lib/payment-processor-retry.js";
import {
  getExchangeRateQuote,
  NoPathFoundError,
  ExchangeRateValidationError,
} from "../services/exchangeRateService.js";
import {
  pathPaymentQuoteRequestsTotal,
  pathPaymentQuoteStageDuration,
  pathPaymentQuotePathHops,
  pathPaymentQuoteRate,
} from "../lib/path-payment-metrics.js";
import {
  findMatchingPayment,
  findAnyRecentPayment,
  getNetworkFeeStats,
  verifyTransactionSignature,
} from "../lib/stellar.js";


const defaultVerifyPaymentRateLimit = createVerifyPaymentRateLimit();

function isSignatureVerificationAccepted(result) {
  if (result === true) {
    return true;
  }

  return Boolean(result && typeof result === "object" && result.valid === true);
}

async function verifyTransactionSignatureIfAvailable(txHash) {
  if (typeof verifyTransactionSignature !== "function") {
    return { valid: true, skipped: true };
  }

  return verifyTransactionSignature(txHash);
}



function applyPaymentFilters(query, req) {
  const { status, asset, date_from: dateFrom, date_to: dateTo, search } = req.query || {};
  const { created_after: createdAfter, created_before: createdBefore } = req.query || {};

  if (typeof status === "string" && status.length > 0) {
    query = query.eq("status", status);
  }
  if (typeof asset === "string" && asset.length > 0) {
    query = query.eq("asset", asset);
  }
  if (typeof dateFrom === "string" && dateFrom.length > 0) {
    query = query.gte("created_at", `${dateFrom}T00:00:00.000Z`);
  }
  if (typeof dateTo === "string" && dateTo.length > 0) {
    query = query.lte("created_at", `${dateTo}T23:59:59.999Z`);
  }

  if (typeof createdAfter === "string" && createdAfter.length > 0) {
    query = query.gte("created_at", createdAfter);
  }

  if (typeof createdBefore === "string" && createdBefore.length > 0) {
    query = query.lte("created_at", createdBefore);
  }
  if (typeof search === "string" && search.trim().length > 0) {
    const term = search.trim().replaceAll(",", "\\,");
    let orQuery = `id.ilike.%${term}%,description.ilike.%${term}%,recipient.ilike.%${term}%`;
    const numTerm = Number(term);
    if (!isNaN(numTerm)) {
      orQuery += `,amount.eq.${numTerm}`;
    }
    query = query.or(orQuery);
  }
  return query;
}

/**
 * Parse `metadata[key]=value` query params and apply JSONB equality filters.
 *
 * Each `metadata[key]` entry is translated to a Supabase `.filter()` call
 * using the `cs` (contains) operator against a single-key JSON object, which
 * maps to the Postgres `@>` operator on a JSONB column.
 *
 * Only safe key names (alphanumeric + _ + -) are accepted to guard against
 * SQL injection.
 */
const SAFE_METADATA_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function applyMetadataFilters(query, rawQuery) {
  const metadataParam = rawQuery.metadata;
  if (!metadataParam || typeof metadataParam !== "object" || Array.isArray(metadataParam)) {
    return query;
  }
  for (const [key, value] of Object.entries(metadataParam)) {
    if (!SAFE_METADATA_KEY_RE.test(key)) continue;
    if (typeof value !== "string") continue;
    query = query.filter("metadata", "cs", JSON.stringify({ [key]: value }));
  }
  return query;
}

function createPaymentsRouter({
  verifyPaymentRateLimit = defaultVerifyPaymentRateLimit,
  pathPaymentQuoteRateLimit,
  redisClient,
} = {}) {
  const router = express.Router();
  const createPaymentRateLimit = createCreatePaymentRateLimit({ redisClient });
  const quoteRateLimit =
    pathPaymentQuoteRateLimit ?? createPathPaymentQuoteRateLimit({ redisClient });
  const pathPaymentQuoteRateLimit = createPathPaymentQuoteRateLimit({
    redisClient,
    autoRecovery: true,
  });

  /**
   * @swagger
   * /api/create-payment:
   *   post:
   *     summary: Create a new payment session request
   *     tags: [Payments]
   *     parameters:
   *       - in: header
   *         name: Idempotency-Key
   *         schema:
   *           type: string
   *         description: Optional unique key for idempotent requests. Use UUID or request ID. Responses are cached for 24 hours.
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [amount, asset, recipient]
   *             properties:
   *               amount:
   *                 type: number
   *                 description: Payment amount (must be positive and at least 0.01 XLM for native payments)
   *               asset:
   *                 type: string
   *                 description: Asset code (e.g. XLM, USDC)
   *               asset_issuer:
   *                 type: string
   *                 description: Asset issuer (optional for standard assets like USDC; PLUTO resolves these automatically)
   *               recipient:
   *                 type: string
   *                 description: Stellar address of the recipient
   *               description:
   *                 type: string
   *               memo:
   *                 type: string
   *               memo_type:
   *                 type: string
   *                 enum: [text, id, hash, return]
   *               webhook_url:
   *                 type: string
   *               client_id:
   *                 type: string
   *                 description: Merchant-defined client/store identifier for segmentation
   *               branding_overrides:
   *                 type: object
   *                 properties:
   *                   primary_color:
   *                     type: string
   *                     example: "#5ef2c0"
   *                   secondary_color:
   *                     type: string
   *                     example: "#b8ffe2"
   *                   background_color:
   *                     type: string
   *                     example: "#050608"
   *     responses:
   *       201:
   *         description: Payment created
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 payment_id:
   *                   type: string
   *                 payment_link:
   *                   type: string
   *                 status:
   *                   type: string
   *                 branding_config:
   *                   type: object
   *       200:
   *         description: Duplicate request — cached response returned from idempotency key
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 payment_id:
   *                   type: string
   *                 payment_link:
   *                   type: string
   *                 status:
   *                   type: string
   *       400:
   *         description: Validation error or invalid Idempotency-Key
   *       409:
   *         description: A concurrent request with the same Idempotency-Key is still being processed (code PAYMENT_SESSION_IN_PROGRESS). Retry shortly to receive the cached response.
   *       429:
   *         description: Too many requests
   */
  /**
   * Issue #1450: serialize concurrent requests that share an Idempotency-Key
   * (per merchant, across instances) so they can never create two sessions.
   * The loser of the race gets 409; a request that acquires the lock after
   * its twin finished replays the cached idempotent response.
   */
  async function createSession(req, res, next) {
    const idempotencyKey = req.idempotency?.key ?? req.get?.("Idempotency-Key") ?? null;
    try {
      await withPaymentSessionLock(
        { merchantId: req.merchant?.id, idempotencyKey },
        async (lock) => {
          if (lock && req.idempotency?.payloadHash) {
            const replay = await lookupIdempotentResponse({
              redisClient: await connectRedisClient(),
              merchantId: req.merchant.id,
              idempotencyKey,
              payloadHash: req.idempotency.payloadHash,
            }).catch((err) => {
              logger.warn({ err: err?.message }, "Idempotency replay lookup failed; continuing");
              return null;
            });
            if (replay?.status === "hit") {
              return res.status(201).json(replay.response);
            }
            if (replay?.status === "mismatch") {
              return res.status(400).json({
                error: "Idempotency-Key already used with a different request payload",
              });
            }
          }
          return createSessionUnlocked(req, res);
        },
      );
    } catch (err) {
      if (err.code === PAYMENT_SESSION_IN_PROGRESS) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      logger.error({ err, merchantId: req.merchant?.id }, "DEBUG: createSession error");
      if (err.status === 400 && err.details) {
        return res.status(400).json({ error: err.message, ...err.details });
      }
      next(err);
    }
  }

  async function createSessionUnlocked(req, res) {
    const sessionStart = Date.now();
    const supabase = await getSupabaseClient();
    logger.info({ merchantId: req.merchant?.id, amount: req.body?.amount, asset: req.body?.asset }, "DEBUG: createSession started");

    // Sanitization, strict payload checks and shared business rules
    // (issues #1087, #1447) with validator metrics/health (#1448).
    const validation = validatePaymentSession({
      body: req.body,
      merchant: req.merchant,
      source: "http",
    });
    if (!validation.ok) {
      const { rejection } = validation;
      const assetLabel = req.body?.asset;
      paymentFailedCounter.inc({
        asset: assetLabel,
        reason: rejection.reason === "issuer_not_allowed" ? "invalid_issuer" : rejection.reason,
      });
      recordSessionTelemetry({ asset: assetLabel, outcome: "validation_failed", durationSeconds: (Date.now() - sessionStart) / 1000 });
      return res.status(400).json({
        error: rejection.message,
        ...(rejection.rule === "limits" ? rejection.details : {}),
      });
    }
    const body = validation.payload;
    const { asset, assetIssuer } = validation;

    const isSandbox = body.sandbox === true;
    const baseId = randomUUID();
    const paymentId = isSandbox ? `test_${baseId}` : baseId;
    const now = new Date().toISOString();
    const paymentLinkBase =
      process.env.PAYMENT_LINK_BASE || "http://localhost:3000";
    const paymentLink = `${paymentLinkBase}/pay/${paymentId}`;
    const resolvedBrandingConfig = resolveBrandingConfig({
      merchantBranding: req.merchant.branding_config,
      brandingOverrides: body.branding_overrides,
    });

    const metadata =
      body.metadata && typeof body.metadata === "object"
        ? { ...body.metadata }
        : {};
    metadata.branding_config = resolvedBrandingConfig;

    const payload = {
      id: paymentId,
      merchant_id: req.merchant.id,
      amount: body.amount,
      asset,
      asset_issuer: assetIssuer || null,
      recipient: body.recipient,
      description: body.description || null,
      memo: body.message || body.memo || null,
      memo_type: body.message ? "text" : (body.memo_type || null),
      webhook_url: body.webhook_url || null,
      client_id: body.client_id || null,
      status: "pending",
      tx_id: null,
      metadata,
      sandbox: isSandbox,
      created_at: now,
    };

    // Issue #1449: transient persistence failures are retried with
    // exponential backoff; validation/constraint errors are not.
    try {
      await insertPaymentSessionWithRetry(supabase, payload);
    } catch (insertError) {
      insertError.status = 500;
      recordSessionTelemetry({ asset: body.asset, outcome: "persistence_failed", durationSeconds: (Date.now() - sessionStart) / 1000 });
      throw insertError;
    }

    // Only record production metrics for non-sandbox payments.
    if (!isSandbox) {
      paymentCreatedCounter.inc({ asset: body.asset });
      recordSessionTelemetry({ asset: body.asset, outcome: "created", durationSeconds: (Date.now() - sessionStart) / 1000 });
    }

    logger.info({ paymentId: paymentId }, "DEBUG: createSession success");
    res.status(201).json({
      payment_id: paymentId,
      payment_link: paymentLink,
      status: "pending",
      sandbox: isSandbox,
      branding_config: resolvedBrandingConfig,
    });
  }

  router.post("/create-payment", createPaymentRateLimit, recaptchaMiddleware(), validateRequest({ body: paymentSessionZodSchema }), sanitizeMetadataMiddleware, createSession);
  router.post("/sessions", createPaymentRateLimit, validateRequest({ body: paymentSessionZodSchema }), sanitizeMetadataMiddleware, createSession);
  router.post("/support-transactions", createPaymentRateLimit, validateRequest({ body: paymentZodSchema }), sanitizeMetadataMiddleware, createSession);

  /**
   * @swagger
   * /api/payment-status/{id}:
   *   get:
   *     summary: Get the status of a payment
   *     tags: [Payments]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *         description: Payment ID
   *     responses:
   *       200:
   *         description: Payment details
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 payment:
   *                   type: object
   *       404:
   *         description: Payment not found
   */
  router.get(
    "/payment-status/:id",
    validateUuidParam(),
    async (req, res, next) => {
      try {
        const supabase = await getSupabaseClient();
        // --- Redis read-through cache ---
        // Scoped by req.merchant?.id (issue #1311): this route is reachable
        // both anonymously (a customer following their payment_link) and by
        // an authenticated merchant, and a cache hit must reflect the same
        // merchant_id scoping the uncached query below applies — otherwise
        // whichever caller populates the cache first decides what every
        // later caller for that payment id sees, bypassing the scoping
        // entirely on a cache hit.
        const redis = await connectRedisClient();
        const cached = await getCachedPayment(redis, req.params.id, req.merchant?.id);
        if (cached) {
          recordStatusCacheTelemetry(true);
          return res.json({ payment: cached });
        }
        recordStatusCacheTelemetry(false);

        const baseFields =
          "id, merchant_id, amount, asset, asset_issuer, recipient, description, memo, memo_type, status, tx_id, metadata, created_at";
        const withMerchantJoin = `${baseFields}, merchants(branding_config)`;

        const runPaymentQuery = async ({ includeJoin, includeDeletedFilter }) => {
          let query = supabase
            .from("payments")
            .select(includeJoin ? withMerchantJoin : baseFields);

          if (req.merchant?.id) {
            query = query.eq("merchant_id", req.merchant.id);
          }

          query = query.eq("id", req.params.id);
          if (includeDeletedFilter) {
            query = query.is("deleted_at", null);
          }

          const { data, error } = await query.maybeSingle();
          return { data, error, includeJoin };
        };

        // Schema-tolerant fallback order for local/dev databases:
        // 1) join + deleted_at filter (latest schema)
        // 2) join only
        // 3) base fields + deleted_at filter
        // 4) base fields only
        const attempts = [
          { includeJoin: true, includeDeletedFilter: true },
          { includeJoin: true, includeDeletedFilter: false },
          { includeJoin: false, includeDeletedFilter: true },
          { includeJoin: false, includeDeletedFilter: false },
        ];

        let data = null;
        let queryError = null;
        let usedJoin = false;
        for (const attempt of attempts) {
          // Transient read failures are retried with backoff before falling
          // back to the next schema shape (issue #1479).
          const result = await retryProcessorRead("status_lookup", () => runPaymentQuery(attempt));
          if (!result.error) {
            data = result.data;
            usedJoin = result.includeJoin;
            queryError = null;
            break;
          }
          queryError = result.error;
        }

        if (queryError) {
          queryError.status = 500;
          throw queryError;
        }

        if (!data) {
          return res.status(404).json({ error: "Payment not found" });
        }

        const metadataBranding = data.metadata?.branding_config || null;
        let merchantBranding = usedJoin ? data.merchants?.branding_config || null : null;
        if (!merchantBranding && data.merchant_id) {
          const { data: merchantData } = await supabase
            .from("merchants")
            .select("branding_config")
            .eq("id", data.merchant_id)
            .maybeSingle();
          merchantBranding = merchantData?.branding_config || null;
        }
        const brandingConfig = metadataBranding || merchantBranding || null;

        const response = {
          ...data,
          branding_config: brandingConfig,
        };
        delete response.merchants;

        // Only cache confirmed/completed payments — never cache pending
        // so status changes are immediately visible to pollers
        if (data.status === "confirmed" || data.status === "completed") {
          await setCachedPayment(redis, req.params.id, response, req.merchant?.id);
        }

        // Prevent HTTP-level caching so 304 responses never mask status changes
        res.setHeader("Cache-Control", "no-store");
        res.json({ payment: response });
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * @swagger
   * /api/stream/{id}:
   *   get:
   *     summary: Subscribe to real-time status updates for a payment
   *     tags: [Payments]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *         description: Payment ID
   *     responses:
   *       200:
   *         description: SSE stream
   */
  router.get("/stream/:id", validateUuidParam(), (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    streamManager.addClient(req.params.id, res);
  });

  router.get("/network-fee", async (req, res, next) => {
    try {
      const fee = await getNetworkFeeStats(1);
      res.json({
        network_fee: {
          network: fee.network,
          horizon_url: fee.horizonUrl,
          operation_count: fee.operationCount,
          stroops: fee.totalFeeStroops,
          xlm: fee.totalFeeXlm,
          last_ledger_base_fee: fee.lastLedgerBaseFee,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * @swagger
   * /api/verify-payment/{id}:
   *   post:
   *     summary: Verify a payment on the Stellar network
   *     tags: [Payments]
   */
  router.post(
    "/verify-payment/:id",
    verifyPaymentRateLimit,
    validateUuidParam(),
    async (req, res, next) => {
      const verifyStart = Date.now();
      // Records the granular verification outcome exactly once per attempt
      // (issue #1088). Skipped for 404s where no asset context exists.
      let verifyOutcomeRecorded = false;
      const recordVerificationOutcome = (outcome, asset) => {
        if (verifyOutcomeRecorded) return;
        verifyOutcomeRecorded = true;
        recordVerificationTelemetry({ asset: asset || "unknown", outcome, durationSeconds: (Date.now() - verifyStart) / 1000 });
      };
      try {
        const supabase = await getSupabaseClient();
        // A fresh query per attempt: PostgREST builders are single-use. The
        // lookup is a read, so transient failures are retried (issue #1479).
        const buildVerifyQuery = () => {
          let query = supabase
            .from("payments")
            .select(
              "id, merchant_id, amount, asset, asset_issuer, recipient, status, tx_id, memo, memo_type, webhook_url, metadata, created_at, merchants(webhook_secret, webhook_version, webhook_custom_headers, notification_email, email, business_name, subscribed_events)"
            );

          if (req.merchant?.id) {
            query = query.eq("merchant_id", req.merchant.id);
          }

          return query.eq("id", req.params.id).is("deleted_at", null).maybeSingle();
        };

        const { data, error } = await retryProcessorRead("verify_lookup", buildVerifyQuery);

        console.log("DEBUG: Supabase query finished. data exists:", !!data, "error:", !!error);

        if (error) {
          error.status = 500;
          throw error;
        }

        if (!data) {
          return res.status(404).json({ error: "Payment not found" });
        }

        if (data.status === "confirmed") {
          recordVerificationOutcome("already_confirmed", data.asset);
          return res.json({
            status: "confirmed",
            tx_id: data.tx_id,
            ledger_url: `https://stellar.expert/explorer/testnet/tx/${data.tx_id}`,
          });
        }

        const match = await findMatchingPayment({
          recipient: data.recipient,
          amount: data.amount,
          assetCode: data.asset,
          assetIssuer: data.asset_issuer,
          memo: data.memo,
          memoType: data.memo_type,
          createdAt: data.created_at,
        });

        if (match) {
          const signatureResult = await verifyTransactionSignatureIfAvailable(match.transaction_hash);
          if (!isSignatureVerificationAccepted(signatureResult)) {
            recordVerificationOutcome("signature_invalid", data.asset);
            return res.json({ status: "pending" });
          }
        }

        if (!match) {
          // Check if a payment arrived but with the wrong amount
          console.log("DEBUG: No match found, calling findAnyRecentPayment");
          const anyPayment = await findAnyRecentPayment({
            recipient: data.recipient,
            assetCode: data.asset,
            assetIssuer: data.asset_issuer,
            createdAt: data.created_at,
          });
          console.log("DEBUG: findAnyRecentPayment finished. anyPayment exists:", !!anyPayment);

          if (anyPayment) {
            const received = Number(anyPayment.received_amount);
            const expected = Number(data.amount);
            const diff = received - expected;

            if (diff < -0.0000001) {
              // Underpayment — mark as failed with details.
              // Conditional on status = "pending" (issue #1310, same class
              // of race as the exact-match path below): two concurrent
              // verify calls both reading "pending" before either writes
              // must not both apply a terminal transition and both report
              // success — only the call whose UPDATE actually matched a row
              // proceeds past this point.
              const { data: underpaymentUpdated } = await supabase
                .from("payments")
                .update({
                  status: "failed",
                  tx_id: anyPayment.transaction_hash,
                  metadata: {
                    ...(data.metadata || {}),
                    failure_reason: "underpayment",
                    expected_amount: expected,
                    received_amount: received,
                    shortfall: Number((expected - received).toFixed(7)),
                  },
                })
                .eq("id", data.id)
                .eq("status", "pending")
                .select("id")
                .maybeSingle();

              if (!underpaymentUpdated) {
                recordVerificationOutcome("tx_claim_conflict", data.asset);
                return res.json({ status: "pending" }); // already processed concurrently
              }

              const redis = await connectRedisClient();
              await invalidatePaymentCache(redis, data.id, data.merchant_id);

              recordVerificationOutcome("underpayment", data.asset);
              return res.status(402).json({
                status: "failed",
                reason: "underpayment",
                expected_amount: expected,
                received_amount: received,
                shortfall: Number((expected - received).toFixed(7)),
                tx_id: anyPayment.transaction_hash,
                message: `Payment received but amount was too low. Expected ${expected} ${data.asset}, received ${received} ${data.asset}.`,
              });
            }

            if (diff > 0.0000001) {
              // Overpayment — still confirm but flag it. Same conditional-
              // update guard as underpayment above (issue #1310).
              const createdAt = new Date(data.created_at);
              const latencySeconds = (new Date() - createdAt) / 1000;

              const { data: overpaymentUpdated } = await supabase
                .from("payments")
                .update({
                  status: "confirmed",
                  tx_id: anyPayment.transaction_hash,
                  completion_duration_seconds: Math.floor(latencySeconds),
                  metadata: {
                    ...(data.metadata || {}),
                    overpayment: true,
                    expected_amount: expected,
                    received_amount: received,
                    excess: Number((received - expected).toFixed(7)),
                  },
                })
                .eq("id", data.id)
                .eq("status", "pending")
                .select("id")
                .maybeSingle();

              if (!overpaymentUpdated) {
                recordVerificationOutcome("tx_claim_conflict", data.asset);
                return res.json({ status: "pending" }); // already processed concurrently
              }

              const redis = await connectRedisClient();
              await invalidatePaymentCache(redis, data.id, data.merchant_id);

              recordVerificationOutcome("overpayment", data.asset);
              return res.json({
                status: "confirmed",
                tx_id: anyPayment.transaction_hash,
                overpayment: true,
                expected_amount: expected,
                received_amount: received,
                excess: Number((received - expected).toFixed(7)),
                message: `Payment confirmed. Note: overpayment of ${Number((received - expected).toFixed(7))} ${data.asset} received.`,
              });
            }
          }

          recordVerificationOutcome("pending_no_match", data.asset);
          return res.json({ status: "pending" });
        }

        // Guard: use a DB-level conditional update to prevent race conditions
        // where two concurrent requests confirm the same tx_hash on different payments.
        // Only update if tx_id is still NULL (not yet claimed by another payment).
        const { data: existing } = await supabase
          .from("payments")
          .select("id")
          .eq("tx_id", match.transaction_hash)
          .neq("id", data.id)
          .maybeSingle();

        if (existing) {
          recordVerificationOutcome("tx_claim_conflict", data.asset);
          return res.json({ status: "pending" });
        }

        // Calculate latency from creation to confirmation
        const createdAt = new Date(data.created_at);
        const now = new Date();
        const latencySeconds = (now - createdAt) / 1000;

        const { data: updated, error: updateError } = await supabase
          .from("payments")
          .update({
            status: "confirmed",
            tx_id: match.transaction_hash,
            completion_duration_seconds: Math.floor(latencySeconds)
          })
          .eq("id", data.id)
          .eq("status", "pending")
          .is("tx_id", null)   // atomic claim — only if not already taken
          .select("id")
          .maybeSingle();

        if (updateError) {
          if (updateError.code === "23505") {
            recordVerificationOutcome("tx_claim_conflict", data.asset);
            return res.json({ status: "pending" }); // another payment claimed this tx
          }
          updateError.status = 500;
          throw updateError;
        }

        if (!updated) {
          recordVerificationOutcome("tx_claim_conflict", data.asset);
          return res.json({ status: "pending" }); // already processed
        }

        // --- Invalidate cache so next poll sees confirmed status immediately ---
        const redis = await connectRedisClient();
        await invalidatePaymentCache(redis, data.id, data.merchant_id);
        // Record metrics for confirmation
        paymentConfirmedCounter.inc({ asset: data.asset });
        paymentConfirmationLatency.observe({ asset: data.asset }, latencySeconds);
        recordVerificationOutcome("confirmed", data.asset);

        // Emit real-time event to the merchant's private room (issue #229)
        console.log("DEBUG: confirmed logic started. ID:", data.id);
        const io = req.app.locals.io;
        if (io && data.merchant_id) {
          io.to(`merchant:${data.merchant_id}`).emit("payment:confirmed", {
            id: data.id,
            amount: data.amount,
            asset: data.asset,
            asset_issuer: data.asset_issuer,
            recipient: data.recipient,
            tx_id: match.transaction_hash,
            confirmed_at: new Date().toISOString(),
          });
        }

        // Notify customer via SSE (issue #89)
        console.log("DEBUG: Calling streamManager.notify");
        streamManager.notify(data.id, "payment.confirmed", {
          status: "confirmed",
          tx_id: match.transaction_hash,
        });

        const merchantSecret = data.merchants?.webhook_secret;
        const merchantVersion = data.merchants?.webhook_version || "v1";

        const webhookPayload = getPayloadForVersion(
          merchantVersion,
          "payment.confirmed",
          {
            payment_id: data.id,
            amount: data.amount,
            asset: data.asset,
            asset_issuer: data.asset_issuer,
            recipient: data.recipient,
            tx_id: match.transaction_hash,
          }
        );
        let webhookResult = { ok: true, skipped: true };
        if (isEventSubscribed(data.merchants, "payment.confirmed")) {
          webhookResult = await sendWebhook(
            data.webhook_url,
            webhookPayload,
            merchantSecret,
            data.id,
            data.merchants?.webhook_custom_headers ?? {}
          );
        }
        if (!webhookResult.ok && !webhookResult.skipped) {
          console.warn("Webhook failed", webhookResult);
        }

        // Fire-and-forget receipt email — must not block the response
        const receiptTo =
          data.merchants?.notification_email || data.merchants?.email;

        if (receiptTo) {
          const receiptHtml = renderReceiptEmail({
            payment: { ...data, tx_id: match.transaction_hash },
            merchant: data.merchants,
          });
          Promise.resolve()
            .then(() =>
              sendReceiptEmail({
                to: receiptTo,
                subject: `Payment Receipt – ${data.id}`,
                html: receiptHtml,
              })
            )
            .then((result) => {
              if (!result.ok) {
                console.warn("Receipt email failed", result.error);
              }
            })
            .catch((err) => {
              console.warn("Receipt email error", err);
            });
        }

        res.json({
          status: "confirmed",
          tx_id: match.transaction_hash,
          ledger_url: `https://stellar.expert/explorer/testnet/tx/${match.transaction_hash}`,
          webhook: webhookResult,
        });
      } catch (err) {
        recordVerificationOutcome("error", err?.asset);
        console.error("VERIFY_ROUTE_ERROR:", err);
        next(err);
      }
    }
  );

  /**
   * @swagger
   * /api/payments:
   *   get:
   *     summary: Get paginated list of payments for the authenticated merchant
   *     tags: [Payments]
   *     security:
   *       - ApiKeyAuth: []
   *     parameters:
   *       - in: query
   *         name: page
   *         schema:
   *           type: integer
   *           default: 1
   *         description: Page number (1-indexed)
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 10
   *         description: Number of results per page (max 100)
   *       - in: query
   *         name: client_id
   *         schema:
   *           type: string
   *         description: Filter payments by merchant-defined client identifier
   *     responses:
   *       200:
   *         description: Paginated payments
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 payments:
   *                   type: array
   *                   items:
   *                     type: object
   *                 total_count:
   *                   type: integer
   *                 total_pages:
   *                   type: integer
   *                 page:
   *                   type: integer
   *                 limit:
   *                   type: integer
   *                 links:
   *                   type: object
   *                   properties:
   *                     next:
   *                       type: string
   *                       description: URL to the next page
   *                     previous:
   *                       type: string
   *                       description: URL to the previous page
   *       401:
   *         description: Missing or invalid API key
   */
  router.get("/payments", validateRequest({ query: paymentsListQuerySchema }), async (req, res, next) => {
    try {
      const result = await paymentService.getMerchantPayments(req.merchant.id, req.query);

      res.json({
        ...result,
        ...generatePaginationLinks(req, result.page, result.limit, result.total_pages),
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * @swagger
   * /api/metrics/7day:
   *   get:
   *     summary: Get 7-day rolling payment volume metrics
   *     tags: [Metrics]
   *     security:
   *       - ApiKeyAuth: []
   *     responses:
   *       200:
   *         description: Daily volume data for past 7 days
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 data:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       date:
   *                         type: string
   *                         description: Date in YYYY-MM-DD format
   *                       volume:
   *                         type: number
   *                         description: Total payment amount for that day
   *                       count:
   *                         type: integer
   *                         description: Number of payments on that day
   *                 total_volume:
   *                   type: number
   *                   description: Total volume across all 7 days
   *                 total_payments:
   *                   type: integer
   *                   description: Total payment count across all 7 days
   *       401:
   *         description: Missing or invalid API key
   */
  router.get("/metrics/7day", async (req, res, next) => {
    try {
      const result = await paymentService.getRollingMetrics(req.merchant.id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  /**
   * @swagger
   * /api/payments/{id}/refund:
   *   post:
   *     summary: Generate a refund transaction for a confirmed payment
   *     tags: [Payments]
   *     security:
   *       - ApiKeyAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *         description: Payment ID
   *     responses:
   *       200:
   *         description: Refund transaction XDR
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 xdr:
   *                   type: string
   *                   description: Transaction XDR to sign and submit
   *                 hash:
   *                   type: string
   *                   description: Transaction hash
   *                 instructions:
   *                   type: string
   *       400:
   *         description: Payment not eligible for refund
   *       404:
   *         description: Payment not found
   */
  router.post(
    "/payments/:id/refund",
    validateUuidParam(),
    async (req, res, next) => {
      try {
        const result = await paymentService.generateRefundTx(req.params.id, req.merchant.id);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * @swagger
   * /api/payments/{id}/refund/confirm:
   *   post:
   *     summary: Confirm a refund transaction has been submitted
   *     tags: [Payments]
   *     security:
   *       - ApiKeyAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *         description: Payment ID
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [tx_hash]
   *             properties:
   *               tx_hash:
   *                 type: string
   *                 description: Submitted refund transaction hash
   *     responses:
   *       200:
   *         description: Refund confirmed
   *       404:
   *         description: Payment not found
   */
  router.post(
    "/payments/:id/refund/confirm",
    validateUuidParam(),
    validateRequest({ body: refundConfirmSchema }),
    async (req, res, next) => {
      try {
        const { tx_hash } = req.body;

        // Delegates to paymentService.confirmRefundTx, which verifies
        // tx_hash against the refund transaction generateRefundTx produced
        // and confirms it landed on-chain before marking the payment
        // refunded (issue #1309) — this route previously duplicated an
        // older, unverified version of this logic inline.
        await paymentService.confirmRefundTx(req.params.id, req.merchant.id, tx_hash);

        res.json({
          status: "refunded",
          refund_tx_hash: tx_hash,
          message: "Refund confirmed successfully",
        });
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * @swagger
   * /api/anchor/sep24/deposit:
   *   post:
   *     summary: Initiate a SEP-0024 hosted deposit (fiat → Stellar token)
   *     description: >
   *       Starts an interactive deposit flow with a Stellar anchor (e.g. Circle,
   *       MoneyGram). Returns a URL the frontend should open in a popup — the anchor
   *       hosts the deposit form, so no bank details are ever sent to this API.
   *     tags: [Anchor / SEP-0024]
   *     security:
   *       - ApiKeyAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [asset_code, account]
   *             properties:
   *               asset_code:
   *                 type: string
   *                 description: Stellar asset code to deposit (e.g. USDC, EURC)
   *                 example: USDC
   *               account:
   *                 type: string
   *                 description: User's Stellar public key that will receive the tokens
   *               amount:
   *                 type: number
   *                 description: Optional pre-fill amount for the deposit form
   *               anchor_domain:
   *                 type: string
   *                 description: Anchor domain override (defaults to ANCHOR_DOMAIN env var)
   *                 example: testanchor.stellar.org
   *     responses:
   *       200:
   *         description: Interactive deposit URL from the anchor
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 type:
   *                   type: string
   *                   example: interactive_customer_info_needed
   *                 url:
   *                   type: string
   *                   description: Open this URL in a popup for the user to complete the deposit
   *                 id:
   *                   type: string
   *                   description: Anchor transaction ID — use this to poll /anchor/sep24/transaction/:id
   *                 anchor_domain:
   *                   type: string
   *       400:
   *         description: Missing required fields
   *       500:
   *         description: ANCHOR_DOMAIN not configured
   *       502:
   *         description: Anchor request failed
   */
  router.get(
    "/path-payment-quote/:id",
    // This route sits outside the `/api/payments` prefix that app.js gates
    // with requireApiKeyAuth(), so without its own auth here it was
    // completely unauthenticated: any caller could read another merchant's
    // payment amount/asset/recipient by id, and generate live Horizon quotes
    // against it for free (issue #1309).
    requireApiKeyAuth(),
    quoteRateLimit,
    validateUuidParam(),
    validateRequest({ query: pathPaymentQuoteQuerySchema }),
    async (req, res, next) => {
      const startTime = Date.now();
      const sourceAsset = req.query.source_asset;
      const sourceAssetIssuer = req.query.source_asset_issuer || null;
      const assetLabels = { source_asset: sourceAsset, dest_asset: "pending" };

      try {
        const supabase = await getSupabaseClient();
        const sourceAccount = req.query.source_account;

        const { data, error } = await supabase
          .from("payments")
          .select("id, amount, asset, asset_issuer, recipient, status")
          .eq("id", req.params.id)
          .eq("merchant_id", req.merchant.id)
          .is("deleted_at", null)
          .maybeSingle();

        pathPaymentQuoteStageDuration.observe(
          { stage: "payment_lookup" },
          (Date.now() - startTime) / 1000,
        );

        if (error) {
          error.status = 500;
          throw error;
        }

        if (!data) {
          exchangeRateQuoteRequests.inc({ ...assetLabels, result: "error" });
          pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "not_found" });
          return res.status(404).json({ error: "Payment not found" });
        }

        assetLabels.dest_asset = data.asset;

        if (data.status !== "pending") {
          exchangeRateQuoteRequests.inc({ ...assetLabels, result: "not_pending" });
          exchangeRateQuoteDuration.observe(
            { ...assetLabels, result: "not_pending" },
            (Date.now() - startTime) / 1000,
          );
          pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "not_pending" });
          return res.status(409).json({
            error: "Path payment quote is only available for pending payments",
            status: data.status,
          });
        }

        const sameAsset =
          sourceAsset.toUpperCase() === data.asset.toUpperCase() &&
          sourceAssetIssuer === (data.asset_issuer || null);

        if (sameAsset) {
          exchangeRateQuoteRequests.inc({ ...assetLabels, result: "same_asset" });
          exchangeRateQuoteDuration.observe(
            { ...assetLabels, result: "same_asset" },
            (Date.now() - startTime) / 1000,
          );
          pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "same_asset" });
          return res.status(400).json({
            error:
              "Source asset is the same as destination asset. Use a direct payment.",
          });
        }

        const quoteStart = Date.now();
        let quote;
        try {
          quote = await getExchangeRateQuote({
            sourceAssetCode: sourceAsset,
            sourceAssetIssuer,
            destAssetCode: data.asset,
            destAssetIssuer: data.asset_issuer,
            destAmount: String(data.amount),
            sourceAccount,
          });
        } catch (err) {
          if (err instanceof NoPathFoundError) {
            pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "no_path" });
            return res.status(404).json({
              error: "No path found for this asset pair",
            });
          }
          if (err instanceof ExchangeRateValidationError) {
            pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "invalid_params" });
            return res.status(400).json({ error: err.message, field: err.field });
          }
          throw err;
        }
        pathPaymentQuoteStageDuration.observe(
          { stage: "horizon_quote" },
          (Date.now() - quoteStart) / 1000,
        );

        // Cached quotes never reach Horizon, so count them here to keep
        // exchange_rate_* success semantics from #1045 (issue #1047).
        if (quote.cached) {
          exchangeRateQuoteRequests.inc({ ...assetLabels, result: "success" });
          exchangeRateQuoteDuration.observe(
            { ...assetLabels, result: "success" },
            (Date.now() - startTime) / 1000,
          );
        }

        exchangeRateSlippageApplied.inc({ slippage_pct: String(quote.slippage) });
        pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "success" });
        pathPaymentQuotePathHops.observe(quote.path.length);
        pathPaymentQuoteRate.observe({
          source_asset: quote.sourceAsset,
          dest_asset: assetLabels.dest_asset,
        }, parseFloat(quote.sourceAmount) / parseFloat(quote.destinationAmount));

        res.json({
          source_asset: quote.sourceAsset,
          source_asset_issuer: quote.sourceAssetIssuer,
          source_amount: quote.sourceAmount,
          send_max: quote.sendMax,
          destination_asset: data.asset,
          destination_asset_issuer: data.asset_issuer,
          destination_amount: String(data.amount),
          path: quote.path,
          slippage: quote.slippage,
        });
      } catch (err) {
        exchangeRateQuoteRequests.inc({ ...assetLabels, result: "error" });
        exchangeRateQuoteDuration.observe(
          { ...assetLabels, result: "error" },
          (Date.now() - startTime) / 1000,
        );
        pathPaymentQuoteRequestsTotal.inc({ ...assetLabels, outcome: "error" });
        next(err);
      }
    }
  );

  /**
   * @swagger
   * /api/anchor/sep24/withdraw:
   *   post:
   *     summary: Initiate a SEP-0024 hosted withdrawal
   *     tags: [Anchor / SEP-0024]
   */
  router.post("/anchor/sep24/withdraw", async (req, res, next) => {
    try {
      const { asset_code, account } = req.body || {};
      if (!asset_code || !account) {
        return res.status(400).json({
          error: "asset_code and account are required",
        });
      }
      return res.status(501).json({
        error: "SEP-24 withdrawal is not enabled on this deployment",
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * @swagger
   * /api/anchor/sep24/transaction/{id}:
   *   get:
   *     summary: Poll the status of a SEP-0024 anchor transaction
   *     description: >
   *       Fetches the current status of a deposit or withdrawal transaction
   *       from an anchor.
   *     tags: [Anchor / SEP-0024]
   *     security:
   *       - ApiKeyAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *         description: Anchor transaction ID returned from /deposit or /withdraw
   *     responses:
   *       501:
   *         description: Endpoint is not enabled on this deployment
   */
  router.get("/anchor/sep24/transaction/:id", async (req, res) => {
    return res.status(501).json({
      error: "SEP-24 transaction polling is not enabled on this deployment",
    });
  });

  /**
   * @swagger
   * /api/payments/{id}:
   *   delete:
   *     summary: Soft delete a payment (preserves audit logs)
   *     tags: [Payments]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *         description: Payment ID
   *     responses:
   *       200:
   *         description: Payment soft deleted
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 message:
   *                   type: string
   *                 payment_id:
   *                   type: string
   *                 deleted_at:
   *                   type: string
   *       404:
   *         description: Payment not found
   *       410:
   *         description: Payment already deleted
   */
  router.delete("/payments/:id", validateUuidParam(), async (req, res, next) => {
    try {
      const supabase = await getSupabaseClient();
      // First check if payment exists and is not already deleted
      const { data: existing, error: fetchError } = await supabase
        .from("payments")
        .select("id, deleted_at, merchant_id")
        .eq("id", req.params.id)
        .maybeSingle();

      if (fetchError) {
        fetchError.status = 500;
        throw fetchError;
      }

      if (!existing) {
        return res.status(404).json({ error: "Payment not found" });
      }

      // Verify merchant owns this payment
      if (req.merchant?.id && existing.merchant_id !== req.merchant.id) {
        return res.status(403).json({ error: "Forbidden" });
      }

      if (existing.deleted_at) {
        return res.status(410).json({
          error: "Payment already deleted",
          deleted_at: existing.deleted_at
        });
      }

      // Soft delete by setting deleted_at timestamp
      const now = new Date().toISOString();
      const { error: updateError } = await supabase
        .from("payments")
        .update({ deleted_at: now })
        .eq("id", req.params.id);

      if (updateError) {
        updateError.status = 500;
        throw updateError;
      }

      // A deleted payment must stop being served from the status and
      // details caches (#1775). Best effort: a cache error never fails the delete.
      try {
        const redis = await connectRedisClient();
        await invalidatePaymentCache(redis, req.params.id, existing.merchant_id);
      } catch (cacheErr) {
        console.error("Payment cache invalidation after soft delete failed:", cacheErr.message);
      }

      res.json({
        message: "Payment soft deleted successfully",
        payment_id: req.params.id,
        deleted_at: now
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default createPaymentsRouter;
