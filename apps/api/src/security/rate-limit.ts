/**
 * @file apps/api/src/security/rate-limit.ts
 * PostgreSQL-backed dual-bucket authentication rate limiting with deadlock-free ordered
 * transaction advisory locks, bounded Argon2 concurrency outside DB connections, and
 * `SELECT/INSERT/DELETE`-only least-privilege settlement (FIX 1).
 */

import { createHash } from 'node:crypto';
import { appendAuditEvent, getPool, type AuditAppendInput, type QueryExecutor } from '@hadeer/db';
import { AppError } from '../errors/app-error.js';
import { withTransaction, type TxClient } from '../transaction.js';

export type RateLimitScope = 'login' | 'login_ip' | 'totp' | 'totp_ip';

export const LOGIN_MAX_ATTEMPTS_PER_EMAIL_IP = 5;
export const LOGIN_MAX_ATTEMPTS_PER_IP = 25;
export const TOTP_MAX_ATTEMPTS = 5;
export const TOTP_MAX_ATTEMPTS_PER_IP = 25;
export const RATE_LIMIT_WINDOW_SECONDS = 15 * 60;
export const PENDING_RESERVATION_TTL_SECONDS = 60;
export const MAX_CONCURRENT_ARGON2 = 4;

export interface RateLimitPolicyEntry {
  readonly scope: RateLimitScope;
  readonly maxFailedAttempts: number;
  readonly windowMinutes: number;
  readonly windowSeconds: number;
}

export const AUTH_RATE_LIMIT_POLICY: Record<RateLimitScope, RateLimitPolicyEntry> = {
  login: {
    scope: 'login',
    maxFailedAttempts: LOGIN_MAX_ATTEMPTS_PER_EMAIL_IP,
    windowMinutes: 15,
    windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
  },
  login_ip: {
    scope: 'login_ip',
    maxFailedAttempts: LOGIN_MAX_ATTEMPTS_PER_IP,
    windowMinutes: 15,
    windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
  },
  totp: {
    scope: 'totp',
    maxFailedAttempts: TOTP_MAX_ATTEMPTS,
    windowMinutes: 15,
    windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
  },
  totp_ip: {
    scope: 'totp_ip',
    maxFailedAttempts: TOTP_MAX_ATTEMPTS_PER_IP,
    windowMinutes: 15,
    windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
  },
};

class BoundedAsyncSemaphore {
  private activeCount = 0;
  private maxObservedCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeCount >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }

    this.activeCount += 1;
    if (this.activeCount > this.maxObservedCount) {
      this.maxObservedCount = this.activeCount;
    }

    try {
      return await fn();
    } finally {
      this.activeCount -= 1;
      const nextWaiter = this.waiters.shift();
      if (nextWaiter) {
        nextWaiter();
      }
    }
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getMaxObservedCount(): number {
    return this.maxObservedCount;
  }

  resetStats(): void {
    this.maxObservedCount = this.activeCount;
  }
}

const argon2Semaphore = new BoundedAsyncSemaphore(MAX_CONCURRENT_ARGON2);

export function runWithArgon2Semaphore<T>(fn: () => Promise<T>): Promise<T> {
  return argon2Semaphore.run(fn);
}

export function getArgon2SemaphoreMetrics(): {
  readonly activeCount: number;
  readonly maxObservedCount: number;
  readonly limit: number;
} {
  return {
    activeCount: argon2Semaphore.getActiveCount(),
    maxObservedCount: argon2Semaphore.getMaxObservedCount(),
    limit: MAX_CONCURRENT_ARGON2,
  };
}

export function resetArgon2SemaphoreStats(): void {
  argon2Semaphore.resetStats();
}

/**
 * Derives a non-sensitive 64-char SHA-256 hex bucket key from scope, normalized identifier, and source IP.
 */
export function deriveRateLimitBucketKey(
  scope: RateLimitScope,
  normalizedIdentifier: string,
  sourceIp: string
): string {
  const canonical = `${scope}\u0000${normalizedIdentifier}\u0000${sourceIp}`;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Deterministically converts a bucket key into a PostgreSQL signed 64-bit BigInt advisory lock key.
 */
export function deriveRateLimitAdvisoryLockKey(bucketKeyHex: string): bigint {
  const digest = createHash('sha256').update(bucketKeyHex, 'utf8').digest();
  return digest.subarray(0, 8).readBigInt64BE(0);
}

export interface RateLimitBucketRequest {
  readonly scope: RateLimitScope;
  readonly normalizedIdentifier: string;
  readonly sourceIp: string;
}

interface PreparedBucket {
  readonly scope: RateLimitScope;
  readonly bucketKey: string;
  readonly lockKey: bigint;
  readonly maxAttempts: number;
}

interface PendingReservationRecord {
  readonly id: string;
  readonly scope: RateLimitScope;
  readonly bucketKey: string;
}

export type SettlementOutcome<T> =
  | {
      outcome: 'success';
      data: T;
    }
  | {
      outcome: 'failure';
      errorCode: string;
      statusCode: number;
      errorMessage: string;
      auditInput?: AuditAppendInput;
      /** Defaults to true; set false for controlled infrastructure failures such as 503 MFA_UNAVAILABLE. */
      recordFailedAttempt?: boolean;
    };

function prepareBucket(req: RateLimitBucketRequest): PreparedBucket {
  const policy = AUTH_RATE_LIMIT_POLICY[req.scope];
  const bucketKey = deriveRateLimitBucketKey(policy.scope, req.normalizedIdentifier, req.sourceIp);
  return {
    scope: policy.scope,
    bucketKey,
    lockKey: deriveRateLimitAdvisoryLockKey(bucketKey),
    maxAttempts: policy.maxFailedAttempts,
  };
}

function prepareOrderedBuckets(requests: readonly RateLimitBucketRequest[]): PreparedBucket[] {
  const prepared = requests.map(prepareBucket);

  // Deterministic sorted order across all concurrent transactions prevents lock-order deadlocks.
  return prepared.sort((a, b) => {
    if (a.lockKey < b.lockKey) return -1;
    if (a.lockKey > b.lockKey) return 1;
    if (a.bucketKey < b.bucketKey) return -1;
    if (a.bucketKey > b.bucketKey) return 1;
    return a.scope.localeCompare(b.scope);
  });
}

async function acquireAdvisoryLock(
  tx: TxClient,
  bucket: PreparedBucket,
  acquiredLocks: Set<string>
): Promise<void> {
  const lockKeyStr = bucket.lockKey.toString();
  if (!acquiredLocks.has(lockKeyStr)) {
    acquiredLocks.add(lockKeyStr);
    await tx.query('SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', [lockKeyStr]);
  }
}

async function checkBucketAvailability(
  tx: TxClient,
  bucket: PreparedBucket
): Promise<{ available: boolean; retryAfterSeconds: number }> {
  const countRes = await tx.query<{
    attempt_count: number;
    retry_after_seconds: number | null;
  }>(
    `SELECT
       COUNT(*)::int AS attempt_count,
       CEIL(EXTRACT(EPOCH FROM (MIN(expires_at) - now())))::int AS retry_after_seconds
     FROM public.auth_rate_limit_attempts
     WHERE bucket_key = $1
       AND scope = $2
       AND expires_at > now()`,
    [bucket.bucketKey, bucket.scope]
  );

  const row = countRes.rows[0];
  const count = row?.attempt_count ?? 0;
  if (count >= bucket.maxAttempts) {
    return {
      available: false,
      retryAfterSeconds: Math.max(1, row?.retry_after_seconds ?? RATE_LIMIT_WINDOW_SECONDS),
    };
  }

  return { available: true, retryAfterSeconds: 0 };
}

async function insertPendingReservation(
  tx: TxClient,
  bucket: PreparedBucket
): Promise<PendingReservationRecord> {
  const insertRes = await tx.query<{ id: string }>(
    `INSERT INTO public.auth_rate_limit_attempts (bucket_key, scope, attempt_kind, attempted_at, expires_at)
     VALUES ($1, $2, 'pending', now(), now() + ($3::int * interval '1 second'))
     RETURNING id`,
    [bucket.bucketKey, bucket.scope, PENDING_RESERVATION_TTL_SECONDS]
  );
  const insertedId = insertRes.rows[0]?.id;
  if (!insertedId) {
    throw new Error('Failed to record pending rate-limit reservation.');
  }

  return {
    id: insertedId,
    scope: bucket.scope,
    bucketKey: bucket.bucketKey,
  };
}

async function deletePendingReservationsByIds(
  executor: QueryExecutor,
  ids: readonly string[]
): Promise<void> {
  if (ids.length === 0) {
    return;
  }

  await executor.query(
    `DELETE FROM public.auth_rate_limit_attempts
     WHERE id = ANY($1::uuid[])
       AND attempt_kind = 'pending'`,
    [ids]
  );
}

async function settleReservedRateLimitedWork<TPrepare, TResult>(options: {
  pending: readonly PendingReservationRecord[];
  prepared: TPrepare;
  afterReserve: (prepared: TPrepare) => Promise<TPrepare>;
  settleInTx: (tx: TxClient, prepared: TPrepare) => Promise<SettlementOutcome<TResult>>;
}): Promise<{ data: TResult }> {
  const pendingIds = options.pending.map((entry) => entry.id);

  let settled = false;
  try {
    const afterWorkData = await options.afterReserve(options.prepared);

    const txResult = await withTransaction<
      | { kind: 'success'; data: TResult }
      | { kind: 'failure'; errorCode: string; statusCode: number; errorMessage: string }
    >(async (tx) => {
      await deletePendingReservationsByIds(tx, pendingIds);

      const outcome = await options.settleInTx(tx, afterWorkData);
      if (outcome.outcome === 'success') {
        return { kind: 'success', data: outcome.data };
      }

      if (outcome.recordFailedAttempt !== false) {
        for (const bucket of options.pending) {
          await tx.query(
            `INSERT INTO public.auth_rate_limit_attempts (bucket_key, scope, attempt_kind, attempted_at, expires_at)
             VALUES ($1, $2, 'failed', now(), now() + ($3::int * interval '1 second'))`,
            [bucket.bucketKey, bucket.scope, RATE_LIMIT_WINDOW_SECONDS]
          );
        }
      }

      if (outcome.auditInput) {
        await appendAuditEvent(tx, outcome.auditInput);
      }

      return {
        kind: 'failure',
        errorCode: outcome.errorCode,
        statusCode: outcome.statusCode,
        errorMessage: outcome.errorMessage,
      };
    });

    settled = true;

    if (txResult.kind === 'failure') {
      throw new AppError(txResult.errorCode, txResult.statusCode, txResult.errorMessage);
    }

    return { data: txResult.data };
  } finally {
    if (!settled && pendingIds.length > 0) {
      await deletePendingReservationsByIds(getPool(), pendingIds).catch(() => {
        // Pending rows carry a short bounded TTL (60s) as automatic backstop if cleanup fails.
      });
    }
  }
}

/**
 * Executes a rate-limited authentication flow across 1 or more buckets cleanly:
 * 1. Short reservation transaction: acquires sorted advisory locks, checks active attempts across all buckets,
 *    and either returns 429 or inserts short-TTL `'pending'` reservations (+ optional pre-Argon2 DB read).
 * 2. Executes CPU work (`afterReserve`, e.g. bounded-semaphore Argon2) with ZERO DB connections/locks held.
 * 3. Short settlement transaction: deletes pending reservations by ID, inserts `'failed'` rows (on failure)
 *    or creates session/challenge (on success), and appends required audit event before throwing/returning.
 */
export async function executeReservedRateLimitedWork<TPrepare, TResult>(options: {
  buckets: readonly RateLimitBucketRequest[];
  prepareInReservationTx?: (tx: TxClient) => Promise<TPrepare>;
  afterReserve: (prepared: TPrepare) => Promise<TPrepare>;
  settleInTx: (tx: TxClient, prepared: TPrepare) => Promise<SettlementOutcome<TResult>>;
}): Promise<{ data: TResult } | { rateLimited: true; retryAfterSeconds: number }> {
  const orderedBuckets = prepareOrderedBuckets(options.buckets);

  const reservation = await withTransaction<
    | { reserved: false; retryAfterSeconds: number }
    | { reserved: true; pending: PendingReservationRecord[]; prepared: TPrepare }
  >(async (tx) => {
    const acquiredLocks = new Set<string>();
    for (const bucket of orderedBuckets) {
      await acquireAdvisoryLock(tx, bucket, acquiredLocks);
    }

    let maxRetryAfter = 0;
    let limitExceeded = false;

    for (const bucket of orderedBuckets) {
      const check = await checkBucketAvailability(tx, bucket);
      if (!check.available) {
        limitExceeded = true;
        if (check.retryAfterSeconds > maxRetryAfter) {
          maxRetryAfter = check.retryAfterSeconds;
        }
      }
    }

    if (limitExceeded) {
      return {
        reserved: false,
        retryAfterSeconds: Math.max(1, maxRetryAfter),
      };
    }

    const pending: PendingReservationRecord[] = [];
    for (const bucket of orderedBuckets) {
      pending.push(await insertPendingReservation(tx, bucket));
    }

    const prepared = options.prepareInReservationTx
      ? await options.prepareInReservationTx(tx)
      : (undefined as TPrepare);

    return {
      reserved: true,
      pending,
      prepared,
    };
  });

  if (!reservation.reserved) {
    return {
      rateLimited: true,
      retryAfterSeconds: reservation.retryAfterSeconds,
    };
  }

  return settleReservedRateLimitedWork({
    pending: reservation.pending,
    prepared: reservation.prepared,
    afterReserve: options.afterReserve,
    settleInTx: options.settleInTx,
  });
}

/**
 * Checks and reserves an IP-only primary bucket (`totp_ip`) BEFORE performing a dynamic lookup
 * (such as MFA challenge lookup) and reserving the resolved secondary bucket (`totp`).
 * Keeps lock ordering strictly `preBucket -> secondaryBucket` to remain deadlock-free.
 */
export async function executeIpPreCheckedRateLimitedWork<TPrepare, TResult>(options: {
  preBucket: RateLimitBucketRequest;
  resolveSecondaryAndPrepareInTx: (tx: TxClient) => Promise<{
    secondaryBucket: RateLimitBucketRequest;
    prepared: TPrepare;
  }>;
  afterReserve?: (prepared: TPrepare) => Promise<TPrepare>;
  settleInTx: (tx: TxClient, prepared: TPrepare) => Promise<SettlementOutcome<TResult>>;
}): Promise<{ data: TResult } | { rateLimited: true; retryAfterSeconds: number }> {
  const preBucketPrepared = prepareBucket(options.preBucket);

  const reservation = await withTransaction<
    | { reserved: false; retryAfterSeconds: number }
    | { reserved: true; pending: PendingReservationRecord[]; prepared: TPrepare }
  >(async (tx) => {
    const acquiredLocks = new Set<string>();
    await acquireAdvisoryLock(tx, preBucketPrepared, acquiredLocks);

    const preCheck = await checkBucketAvailability(tx, preBucketPrepared);
    if (!preCheck.available) {
      return {
        reserved: false,
        retryAfterSeconds: preCheck.retryAfterSeconds,
      };
    }

    const prePending = await insertPendingReservation(tx, preBucketPrepared);

    const { secondaryBucket, prepared } = await options.resolveSecondaryAndPrepareInTx(tx);
    const secondaryPrepared = prepareBucket(secondaryBucket);

    await acquireAdvisoryLock(tx, secondaryPrepared, acquiredLocks);
    const secondaryCheck = await checkBucketAvailability(tx, secondaryPrepared);
    if (!secondaryCheck.available) {
      await deletePendingReservationsByIds(tx, [prePending.id]);
      return {
        reserved: false,
        retryAfterSeconds: secondaryCheck.retryAfterSeconds,
      };
    }

    const secondaryPending = await insertPendingReservation(tx, secondaryPrepared);

    return {
      reserved: true,
      pending: [prePending, secondaryPending],
      prepared,
    };
  });

  if (!reservation.reserved) {
    return {
      rateLimited: true,
      retryAfterSeconds: reservation.retryAfterSeconds,
    };
  }

  return settleReservedRateLimitedWork({
    pending: reservation.pending,
    prepared: reservation.prepared,
    afterReserve: options.afterReserve ?? (async (prepared) => prepared),
    settleInTx: options.settleInTx,
  });
}

export async function executeRateLimitedAuth<T>(options: {
  scope: RateLimitScope;
  normalizedIdentifier: string;
  sourceIp: string;
  attempt: (tx: TxClient) => Promise<SettlementOutcome<T>>;
}): Promise<{ data: T } | { rateLimited: true; retryAfterSeconds: number }> {
  return executeReservedRateLimitedWork<undefined, T>({
    buckets: [
      {
        scope: options.scope,
        normalizedIdentifier: options.normalizedIdentifier,
        sourceIp: options.sourceIp,
      },
    ],
    afterReserve: async () => undefined,
    settleInTx: (tx) => options.attempt(tx),
  });
}
