/**
 * Concurrency control and atomic transaction handling for the
 * Stellar Trustline Lifecycle Manager (issue #1702).
 */

import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';

const { mockQueryWithRetry, mockPool, mockVerifyTransactionSignature } = vi.hoisted(() => ({
  mockQueryWithRetry: vi.fn(),
  mockPool: { connect: vi.fn() },
  mockVerifyTransactionSignature: vi.fn(),
}));

vi.mock('./db.js', () => ({ queryWithRetry: mockQueryWithRetry, pool: mockPool }));
vi.mock('./stellar.js', () => ({
  verifyTransactionSignature: mockVerifyTransactionSignature,
  withHorizonRetry: vi.fn(),
  isValidStellarAccountId: vi.fn(),
  isValidAssetCode: vi.fn(),
}));
vi.mock('./rate-limit.js', () => ({
  createRedisRateLimitStore: vi.fn(),
  RATE_LIMIT_REDIS_PREFIX: 'rl:',
}));
vi.mock('stellar-sdk', () => ({
  Horizon: { Server: vi.fn() },
  Networks: {},
  Transaction: vi.fn(),
}));
vi.mock('express-rate-limit', () => ({ default: vi.fn(), ipKeyGenerator: vi.fn() }));
vi.mock('./logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  TrustlineConcurrencyError,
  TrustlineKeyedMutex,
  TrustlineSingleFlight,
  TrustlineSignatureVerifier,
  TrustlineQueryOptimizer,
  TrustlineManager,
  TrustlineErrorRecovery,
  trustlineAdvisoryLockId,
  withTrustlineTransaction,
} from './trustline-manager.js';
import {
  resetTrustlineManagerMetrics,
  trustlineTransactionsTotal,
  trustlineLockAcquisitionsTotal,
  trustlineSingleFlightJoinsTotal,
} from './trustline-manager-metrics.js';

const TX_HASH = 'a'.repeat(64);
const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function counterValue(metric, labels) {
  const { values } = await metric.get();
  const match = values.find((v) =>
    Object.entries(labels ?? {}).every(([k, val]) => v.labels[k] === val),
  );
  return match ? match.value : 0;
}

/**
 * Fake pg client. `respond(sql, params)` may return a result or throw;
 * BEGIN/COMMIT/ROLLBACK/advisory lock succeed unless overridden.
 */
function makeClient(respond = () => ({ rows: [] })) {
  const client = {
    query: vi.fn(async (sql, params) => respond(sql, params)),
    release: vi.fn(),
  };
  return client;
}

function sqlCalls(client) {
  return client.query.mock.calls.map(([sql]) => sql.trim().split(/\s+/).slice(0, 3).join(' '));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTrustlineManagerMetrics();
  TrustlineErrorRecovery.resetCircuitBreaker();
});

describe('TrustlineKeyedMutex', () => {
  test('runs callers for the same key one at a time, in arrival order', async () => {
    const mutex = new TrustlineKeyedMutex();
    const order = [];
    const gates = [deferred(), deferred(), deferred()];

    const runs = gates.map((gate, i) =>
      mutex.runExclusive('merchant:1', async () => {
        order.push(`start-${i}`);
        await gate.promise;
        order.push(`end-${i}`);
      }),
    );

    await Promise.resolve();
    expect(order).toEqual(['start-0']);
    expect(mutex.getStats()).toEqual({ keys: 1, held: 1, waiting: 2 });

    gates[0].resolve();
    await runs[0];
    gates[1].resolve();
    await runs[1];
    gates[2].resolve();
    await runs[2];

    expect(order).toEqual(['start-0', 'end-0', 'start-1', 'end-1', 'start-2', 'end-2']);
    expect(mutex.getStats()).toEqual({ keys: 0, held: 0, waiting: 0 });
  });

  test('does not block callers for different keys', async () => {
    const mutex = new TrustlineKeyedMutex();
    const gate = deferred();
    const slow = mutex.runExclusive('a', () => gate.promise);

    await expect(mutex.runExclusive('b', async () => 'b-done')).resolves.toBe('b-done');

    gate.resolve('a-done');
    await expect(slow).resolves.toBe('a-done');
  });

  test('releases the lock when the critical section throws', async () => {
    const mutex = new TrustlineKeyedMutex();
    await expect(
      mutex.runExclusive('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(mutex.isLocked('k')).toBe(false);
    await expect(mutex.runExclusive('k', async () => 'ok')).resolves.toBe('ok');
  });

  test('rejects with LOCK_TIMEOUT after timeoutMs and drops the waiter', async () => {
    vi.useFakeTimers();
    try {
      const mutex = new TrustlineKeyedMutex({ timeoutMs: 100 });
      const release = await mutex.acquire('k');
      const waiting = mutex.acquire('k');
      const assertion = expect(waiting).rejects.toMatchObject({
        name: 'TrustlineConcurrencyError',
        code: 'LOCK_TIMEOUT',
        retryable: true,
      });

      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(mutex.getStats().waiting).toBe(0);

      release();
      expect(mutex.isLocked('k')).toBe(false);
      expect(await counterValue(trustlineLockAcquisitionsTotal, { outcome: 'timeout' })).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('rejects with LOCK_QUEUE_FULL once maxWaiters are queued', async () => {
    const mutex = new TrustlineKeyedMutex({ maxWaiters: 1 });
    const release = await mutex.acquire('k');
    const queued = mutex.acquire('k');

    await expect(mutex.acquire('k')).rejects.toMatchObject({ code: 'LOCK_QUEUE_FULL' });

    release();
    const releaseQueued = await queued;
    releaseQueued();
    expect(mutex.getStats()).toEqual({ keys: 0, held: 0, waiting: 0 });
  });

  test('ignores a second call to the same release function', async () => {
    const mutex = new TrustlineKeyedMutex();
    const release = await mutex.acquire('k');
    const next = mutex.acquire('k');

    release();
    const releaseNext = await next;
    release(); // must not release the lock now held by `next`

    expect(mutex.isLocked('k')).toBe(true);
    releaseNext();
    expect(mutex.isLocked('k')).toBe(false);
  });

  test.each([[''], [undefined], [42], ['x'.repeat(257)]])(
    'rejects invalid key %#',
    async (key) => {
      const mutex = new TrustlineKeyedMutex();
      expect(() => mutex.acquire(key)).toThrow(TrustlineConcurrencyError);
    },
  );
});

describe('TrustlineSingleFlight', () => {
  test('coalesces concurrent calls for the same key into one execution', async () => {
    const flight = new TrustlineSingleFlight();
    const gate = deferred();
    const fn = vi.fn(() => gate.promise);

    const a = flight.run('k', fn);
    const b = flight.run('k', fn);
    expect(flight.size).toBe(1);

    gate.resolve('result');
    await expect(Promise.all([a, b])).resolves.toEqual(['result', 'result']);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(flight.size).toBe(0);
    expect(await counterValue(trustlineSingleFlightJoinsTotal)).toBe(1);
  });

  test('shares a rejection with every joined caller, then starts fresh', async () => {
    const flight = new TrustlineSingleFlight();
    const fn = vi.fn().mockRejectedValueOnce(new Error('horizon down')).mockResolvedValue('ok');

    const a = flight.run('k', fn);
    const b = flight.run('k', fn);
    await expect(a).rejects.toThrow('horizon down');
    await expect(b).rejects.toThrow('horizon down');

    await expect(flight.run('k', fn)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('trustlineAdvisoryLockId', () => {
  test('is deterministic, signed 64-bit, and key-specific', () => {
    const id = trustlineAdvisoryLockId('merchant:1');
    expect(trustlineAdvisoryLockId('merchant:1')).toBe(id);
    expect(trustlineAdvisoryLockId('merchant:2')).not.toBe(id);

    const value = BigInt(id);
    expect(value >= -(2n ** 63n) && value < 2n ** 63n).toBe(true);
  });

  test('never embeds the raw key (no SQL injection surface)', () => {
    const id = trustlineAdvisoryLockId("x'); DROP TABLE merchants;--");
    expect(id).toMatch(/^-?\d+$/);
  });
});

describe('withTrustlineTransaction', () => {
  test('runs BEGIN, the advisory lock, the work and COMMIT on one client', async () => {
    const client = makeClient((sql) => (sql.startsWith('SELECT 1') ? { rows: [{ ok: 1 }] } : { rows: [] }));
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    const result = await withTrustlineTransaction((c) => c.query('SELECT 1'), {
      pool,
      lockKey: 'merchant:1',
    });

    expect(result).toEqual({ rows: [{ ok: 1 }] });
    expect(sqlCalls(client)).toEqual([
      'BEGIN ISOLATION LEVEL',
      'SELECT pg_advisory_xact_lock($1::bigint)',
      'SELECT 1',
      'COMMIT',
    ]);
    expect(client.query.mock.calls[1][1]).toEqual([trustlineAdvisoryLockId('merchant:1')]);
    expect(client.release).toHaveBeenCalledWith(false);
    expect(await counterValue(trustlineTransactionsTotal, { outcome: 'committed' })).toBe(1);
  });

  test('skips the advisory lock when no lockKey is given', async () => {
    const client = makeClient();
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    await withTrustlineTransaction(async () => 'done', { pool });

    expect(sqlCalls(client)).toEqual(['BEGIN ISOLATION LEVEL', 'COMMIT']);
  });

  test('rolls back and wraps the error when the work fails', async () => {
    const client = makeClient();
    const pool = { connect: vi.fn().mockResolvedValue(client) };
    const cause = new Error('insert failed');

    const error = await withTrustlineTransaction(
      async () => {
        throw cause;
      },
      { pool },
    ).catch((e) => e);

    expect(error).toBeInstanceOf(TrustlineConcurrencyError);
    expect(error.code).toBe('TRANSACTION_FAILED');
    expect(error.cause).toBe(cause);
    expect(error.retryable).toBe(false);
    expect(sqlCalls(client)).toEqual(['BEGIN ISOLATION LEVEL', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledWith(false);
    expect(await counterValue(trustlineTransactionsTotal, { outcome: 'rolled_back' })).toBe(1);
  });

  test('retries the whole transaction on a serialization failure', async () => {
    const first = makeClient();
    const second = makeClient();
    const pool = { connect: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second) };
    const conflict = Object.assign(new Error('could not serialize access'), { code: '40001' });
    const work = vi.fn().mockRejectedValueOnce(conflict).mockResolvedValueOnce('second try');

    await expect(
      withTrustlineTransaction(work, { pool, isolationLevel: 'serializable' }),
    ).resolves.toBe('second try');

    expect(work).toHaveBeenCalledTimes(2);
    expect(first.query.mock.calls[0][0]).toBe('BEGIN ISOLATION LEVEL SERIALIZABLE');
    expect(sqlCalls(first)).toContain('ROLLBACK');
    expect(sqlCalls(second)).toContain('COMMIT');
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(second.release).toHaveBeenCalledTimes(1);
    expect(await counterValue(trustlineTransactionsTotal, { outcome: 'retried' })).toBe(1);
  });

  test('gives up after maxAttempts deadlocks', async () => {
    const pool = { connect: vi.fn(async () => makeClient()) };
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });

    const error = await withTrustlineTransaction(
      async () => {
        throw deadlock;
      },
      { pool, maxAttempts: 2 },
    ).catch((e) => e);

    expect(error.code).toBe('TRANSACTION_FAILED');
    expect(error.retryable).toBe(true);
    expect(error.attempts).toBe(2);
    expect(pool.connect).toHaveBeenCalledTimes(2);
  });

  test('discards the connection when ROLLBACK itself fails', async () => {
    const client = makeClient((sql) => {
      if (sql === 'ROLLBACK') throw new Error('connection lost');
      return { rows: [] };
    });
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    await expect(
      withTrustlineTransaction(
        async () => {
          throw new Error('work failed');
        },
        { pool },
      ),
    ).rejects.toMatchObject({ code: 'TRANSACTION_FAILED' });

    expect(client.release).toHaveBeenCalledWith(true);
  });

  test('reports CONNECTION_FAILED when no client can be obtained', async () => {
    const pool = { connect: vi.fn().mockRejectedValue(new Error('too many clients')) };

    await expect(withTrustlineTransaction(async () => 'x', { pool })).rejects.toMatchObject({
      code: 'CONNECTION_FAILED',
      retryable: true,
    });
  });

  test('rejects unsupported isolation levels before touching the pool', async () => {
    const pool = { connect: vi.fn() };

    await expect(
      withTrustlineTransaction(async () => 'x', { pool, isolationLevel: 'READ UNCOMMITTED; --' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('uses the shared db pool by default', async () => {
    const client = makeClient();
    mockPool.connect.mockResolvedValue(client);

    await withTrustlineTransaction(async () => 'x');

    expect(mockPool.connect).toHaveBeenCalledTimes(1);
  });
});

describe('TrustlineSignatureVerifier single-flight', () => {
  let verifier;

  beforeEach(() => {
    verifier = new TrustlineSignatureVerifier();
    mockVerifyTransactionSignature.mockResolvedValue({
      valid: true,
      reason: 'ok',
      isMultiSig: false,
      signatureCount: 1,
      thresholdMet: true,
    });
    vi.spyOn(verifier, 'verifyTrustlineOperation').mockResolvedValue({
      valid: true,
      operationType: 'changeTrust',
      assetCode: 'USDC',
      assetIssuer: 'GISSUER',
      limit: '1000',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('concurrent verifications of the same tx share one Horizon round-trip', async () => {
    const results = await Promise.all([
      verifier.verifyTrustlineSignature(TX_HASH),
      verifier.verifyTrustlineSignature(TX_HASH),
      verifier.verifyTrustlineSignature(TX_HASH, 'changeTrust'),
    ]);

    expect(mockVerifyTransactionSignature).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.valid)).toBe(true);
    expect(results[1]).toBe(results[0]);
  });

  test('different expected operations are verified independently', async () => {
    await Promise.all([
      verifier.verifyTrustlineSignature(TX_HASH, { expectedOperation: 'changeTrust' }),
      verifier.verifyTrustlineSignature(TX_HASH, { expectedOperation: 'allowTrust' }),
    ]);

    expect(mockVerifyTransactionSignature).toHaveBeenCalledTimes(2);
  });

  test('skipCache bypasses coalescing', async () => {
    await Promise.all([
      verifier.verifyTrustlineSignature(TX_HASH, { skipCache: true }),
      verifier.verifyTrustlineSignature(TX_HASH, { skipCache: true }),
    ]);

    expect(mockVerifyTransactionSignature).toHaveBeenCalledTimes(2);
  });

  test('clearCache during a flight keeps that result out of the cache', async () => {
    const gate = deferred();
    mockVerifyTransactionSignature.mockReturnValueOnce(gate.promise);

    const inFlight = verifier.verifyTrustlineSignature(TX_HASH);
    await Promise.resolve();
    verifier.clearCache();
    gate.resolve({ valid: true, reason: 'stale', isMultiSig: false });
    await inFlight;

    expect(verifier.verificationCache.size).toBe(0);
    await verifier.verifyTrustlineSignature(TX_HASH);
    expect(mockVerifyTransactionSignature).toHaveBeenCalledTimes(2);
  });

  test('invalid hashes still return a failure result instead of throwing', async () => {
    await expect(verifier.verifyTrustlineSignature('')).resolves.toMatchObject({ valid: false });
  });
});

describe('TrustlineQueryOptimizer.recordTrustlineVerificationAtomic', () => {
  const verification = {
    valid: true,
    operationType: 'changeTrust',
    assetCode: 'USDC',
    assetIssuer: 'GISSUER',
    isMultiSig: false,
    signatureCount: 1,
    thresholdMet: true,
    reason: 'ok',
  };

  test('inserts the audit row when none exists, inside one locked transaction', async () => {
    const client = makeClient((sql) => {
      if (sql.includes('SELECT id, created_at')) return { rows: [] };
      if (sql.includes('INSERT INTO trustline_verifications')) {
        return { rows: [{ id: 'row-1', created_at: '2026-01-01T00:00:00Z' }] };
      }
      return { rows: [] };
    });
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    const result = await TrustlineQueryOptimizer.recordTrustlineVerificationAtomic(
      { merchantId: MERCHANT_ID, txHash: TX_HASH.toUpperCase(), verification },
      { pool },
    );

    expect(result).toEqual({
      rows: [{ id: 'row-1', created_at: '2026-01-01T00:00:00Z' }],
      deduplicated: false,
    });
    const statements = client.query.mock.calls.map(([sql]) => sql);
    expect(statements[0]).toMatch(/^BEGIN/);
    expect(statements).toContain("SET LOCAL lock_timeout = '2s'");
    expect(statements.some((sql) => sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(statements.at(-1)).toBe('COMMIT');
    const insert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT'));
    expect(insert[1][0]).toBe(MERCHANT_ID);
    expect(insert[1][1]).toBe(TX_HASH); // normalised to lower case
  });

  test('returns the existing row instead of inserting a duplicate', async () => {
    const client = makeClient((sql) =>
      sql.includes('SELECT id, created_at')
        ? { rows: [{ id: 'existing', created_at: '2026-01-01T00:00:00Z' }] }
        : { rows: [] },
    );
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    const result = await TrustlineQueryOptimizer.recordTrustlineVerificationAtomic(
      { merchantId: MERCHANT_ID, txHash: TX_HASH, verification },
      { pool },
    );

    expect(result.deduplicated).toBe(true);
    expect(result.rows[0].id).toBe('existing');
    expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
  });

  test('records an invalid verification without a known asset code', async () => {
    const client = makeClient((sql) =>
      sql.includes('INSERT INTO trustline_verifications')
        ? { rows: [{ id: 'invalid-row', created_at: '2026-01-01T00:00:00Z' }] }
        : { rows: [] },
    );
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    await TrustlineQueryOptimizer.recordTrustlineVerificationAtomic(
      {
        merchantId: MERCHANT_ID,
        txHash: TX_HASH,
        verification: { valid: false, reason: 'signature rejected' },
      },
      { pool },
    );

    const insert = client.query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO trustline_verifications'),
    );
    expect(insert[1][3]).toBeNull();
    expect(insert[1][5]).toBe(false);
  });

  test('rolls back when the insert fails', async () => {
    const client = makeClient((sql) => {
      if (sql.includes('INSERT')) throw new Error('database insert failed');
      return { rows: [] };
    });
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    await expect(
      TrustlineQueryOptimizer.recordTrustlineVerificationAtomic(
        { merchantId: MERCHANT_ID, txHash: TX_HASH, verification },
        { pool },
      ),
    ).rejects.toMatchObject({ code: 'TRANSACTION_FAILED' });
    expect(client.query.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
  });

  test.each([
    [{ txHash: 'not-a-hash', verification }],
    [{ txHash: TX_HASH, verification: null }],
    [{ merchantId: 42, txHash: TX_HASH, verification }],
  ])('rejects invalid input %# without opening a transaction', async (input) => {
    const pool = { connect: vi.fn() };

    await expect(
      TrustlineQueryOptimizer.recordTrustlineVerificationAtomic(input, { pool }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe('TrustlineManager.verifyAndRecordTrustline', () => {
  let manager;
  const verification = { valid: true, operationType: 'changeTrust', assetCode: 'USDC' };

  beforeEach(() => {
    manager = new TrustlineManager();
    manager.mutex = new TrustlineKeyedMutex();
    vi.spyOn(manager.signatureVerifier, 'verifyTrustlineSignature').mockResolvedValue(verification);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('returns the verification and the recorded audit entry', async () => {
    vi.spyOn(TrustlineQueryOptimizer, 'recordTrustlineVerificationAtomic').mockResolvedValue({
      rows: [{ id: 'row-1', created_at: 'now' }],
      deduplicated: false,
    });

    await expect(manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH)).resolves.toEqual({
      verification,
      audit: { recorded: true, deduplicated: false, id: 'row-1', createdAt: 'now' },
    });
  });

  test('serialises concurrent calls for the same merchant and transaction', async () => {
    let active = 0;
    let maxActive = 0;
    vi.spyOn(TrustlineQueryOptimizer, 'recordTrustlineVerificationAtomic').mockImplementation(
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return { rows: [{ id: 'row', created_at: 'now' }], deduplicated: maxActive > 1 };
      },
    );

    await Promise.all([
      manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH),
      manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH),
      manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH),
    ]);

    expect(maxActive).toBe(1);
  });

  test('keeps the verification result when the audit write fails', async () => {
    vi.spyOn(TrustlineQueryOptimizer, 'recordTrustlineVerificationAtomic').mockRejectedValue(
      new TrustlineConcurrencyError('rolled back', 'TRANSACTION_FAILED'),
    );

    const result = await manager.verifyAndRecordTrustline(MERCHANT_ID, TX_HASH);

    expect(result.verification).toBe(verification);
    expect(result.audit).toEqual({
      recorded: false,
      error: 'rolled back',
      code: 'TRANSACTION_FAILED',
    });
    expect(manager.mutex.isLocked(`merchant:${MERCHANT_ID}:tx:${TX_HASH}`)).toBe(false);
  });

  test('exposes concurrency stats', () => {
    expect(manager.getConcurrencyStats()).toEqual({
      locks: { keys: 0, held: 0, waiting: 0 },
      inFlightVerifications: 0,
    });
  });
});
