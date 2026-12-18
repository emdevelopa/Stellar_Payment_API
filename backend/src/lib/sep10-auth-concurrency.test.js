import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import * as StellarSdk from "stellar-sdk";
import {
  DistributedSep10NonceStore,
  RELEASE_SEP10_NONCE_SCRIPT,
  claimChallengeNonceAtomic,
  consumeChallengeNonceWithOwner,
  generateChallenge,
  getSep10AuthMetrics,
  initSep10NonceStore,
  lookupMerchantByStellarAddress,
  releaseChallengeNonce,
  releaseChallengeNonceAtomic,
  verifyChallengeAtomic,
  _resetNonceCacheForTests,
  _resetSep10AuthMetricsForTests,
  _resetSep10NonceStoreForTests,
  _resetServerKeypairCacheForTests,
} from "./sep10-auth.js";

function createFakeRedis() {
  const data = new Map();
  return {
    isOpen: true,
    data,
    set: vi.fn(async (key, value, options = {}) => {
      if (options?.NX && data.has(key)) return null;
      data.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key) => (data.has(key) ? data.get(key) : null)),
    del: vi.fn(async (key) => (data.delete(key) ? 1 : 0)),
    eval: vi.fn(async (script, { keys, arguments: args }) => {
      if (script !== RELEASE_SEP10_NONCE_SCRIPT) return 0;
      const [key] = keys;
      const [token] = args;
      if (data.get(key) === token) {
        data.delete(key);
        return 1;
      }
      return 0;
    }),
  };
}

describe("SEP-0010 concurrency control & atomic nonce handling (#1692)", () => {
  let serverKeypair;
  let clientKeypair;

  beforeAll(() => {
    process.env.JWT_SECRET = "test-jwt-secret";
    process.env.HOME_DOMAIN = "localhost";
    serverKeypair = StellarSdk.Keypair.random();
    clientKeypair = StellarSdk.Keypair.random();
  });

  beforeEach(() => {
    _resetServerKeypairCacheForTests();
    process.env.SEP10_SERVER_SIGNING_KEY = serverKeypair.secret();
    _resetNonceCacheForTests();
    _resetSep10NonceStoreForTests();
    _resetSep10AuthMetricsForTests();
  });

  afterEach(() => {
    _resetNonceCacheForTests();
    _resetSep10NonceStoreForTests();
  });

  it("enforces owner-token matching on local nonce release", () => {
    const nonce = "nonce-owner-token-123456";
    const first = consumeChallengeNonceWithOwner(nonce, Math.floor(Date.now() / 1000) + 120);
    expect(first.claimed).toBe(true);
    expect(first.ownerToken).toBeTruthy();

    // Another caller with the wrong token cannot release the active owner's claim.
    expect(releaseChallengeNonce(nonce, "wrong-owner-token")).toBe(false);
    expect(consumeChallengeNonceWithOwner(nonce).claimed).toBe(false);

    // Matching owner token releases cleanly.
    expect(releaseChallengeNonce(nonce, first.ownerToken)).toBe(true);
    const second = consumeChallengeNonceWithOwner(nonce);
    expect(second.claimed).toBe(true);
    expect(second.ownerToken).not.toBe(first.ownerToken);
  });

  it("prevents cross-pod replay via DistributedSep10NonceStore and rolls back local claim", async () => {
    const redis = createFakeRedis();
    const storeA = new DistributedSep10NonceStore({ redisClient: redis });
    const storeB = new DistributedSep10NonceStore({ redisClient: redis });

    const xdr = generateChallenge(clientKeypair.publicKey(), "localhost");
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, StellarSdk.Networks.TESTNET);
    tx.sign(clientKeypair);
    const signedXdr = tx.toXDR();

    // Pod A claims first.
    const podA = await verifyChallengeAtomic(signedXdr, clientKeypair.publicKey(), "localhost", {
      nonceStore: storeA,
    });
    expect(podA.valid).toBe(true);
    expect(podA.ownerToken).toBeTruthy();

    // Clear pod-local memory to simulate a separate Node instance hitting the same Redis.
    _resetNonceCacheForTests();

    const podB = await verifyChallengeAtomic(signedXdr, clientKeypair.publicKey(), "localhost", {
      nonceStore: storeB,
    });
    expect(podB.valid).toBe(false);
    expect(podB.code).toBe("NONCE_REPLAY");

    // Pod A releases with its owner token; Pod B can now verify on retry.
    const released = await releaseChallengeNonceAtomic(podA.nonce, podA.ownerToken, {
      nonceStore: storeA,
    });
    expect(released).toBe(true);
    expect(redis.data.size).toBe(0);

    const retry = await verifyChallengeAtomic(signedXdr, clientKeypair.publicKey(), "localhost", {
      nonceStore: storeB,
    });
    expect(retry.valid).toBe(true);
  });

  it("supports Redis clients without eval via GET+DEL owner check and fails open on Redis error", async () => {
    const redisNoEval = {
      isOpen: true,
      store: new Map(),
      async set(key, value, opts) {
        if (opts?.NX && this.store.has(key)) return null;
        this.store.set(key, value);
        return "OK";
      },
      async get(key) {
        return this.store.get(key) ?? null;
      },
      async del(key) {
        return this.store.delete(key) ? 1 : 0;
      },
    };

    const store = initSep10NonceStore(redisNoEval);
    const claim = await claimChallengeNonceAtomic("nonce-no-eval-1234567", undefined, {
      nonceStore: store,
    });
    expect(claim.claimed).toBe(true);

    // Wrong token must not delete the remote key.
    expect(await store.release("nonce-no-eval-1234567", "bad-token")).toBe(false);
    expect(redisNoEval.store.size).toBe(1);

    // Correct token deletes it.
    expect(await releaseChallengeNonceAtomic("nonce-no-eval-1234567", claim.ownerToken, { nonceStore: store })).toBe(true);
    expect(redisNoEval.store.size).toBe(0);

    // Failing Redis falls back to local atomic lock and records store error.
    const brokenRedis = {
      isOpen: true,
      set: vi.fn(async () => {
        throw new Error("ECONNRESET");
      }),
    };
    const brokenStore = new DistributedSep10NonceStore({ redisClient: brokenRedis });
    const fallbackClaim = await claimChallengeNonceAtomic("nonce-broken-redis-123", undefined, {
      nonceStore: brokenStore,
    });
    expect(fallbackClaim.claimed).toBe(true);
    expect(getSep10AuthMetrics().storeErrors).toBeGreaterThanOrEqual(1);
  });

  it("coalesces concurrent merchant lookups for the same account on the same client", async () => {
    let calls = 0;
    const supabaseClient = {
      from() {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          is() {
            return this;
          },
          limit() {
            return this;
          },
          async maybeSingle() {
            calls += 1;
            await new Promise((r) => setTimeout(r, 20));
            return { data: { id: "m-coalesced", email: "m@example.com" }, error: null };
          },
        };
      },
    };

    const acct = clientKeypair.publicKey();
    const results = await Promise.all([
      lookupMerchantByStellarAddress(acct, supabaseClient),
      lookupMerchantByStellarAddress(acct, supabaseClient),
      lookupMerchantByStellarAddress(acct, supabaseClient),
    ]);

    expect(calls).toBe(1);
    expect(results.every((r) => r.id === "m-coalesced")).toBe(true);
    expect(getSep10AuthMetrics().coalescedMerchantLookups).toBe(2);

    // Subsequent sequential call performs a fresh lookup.
    await lookupMerchantByStellarAddress(acct, supabaseClient);
    expect(calls).toBe(2);
  });
});
