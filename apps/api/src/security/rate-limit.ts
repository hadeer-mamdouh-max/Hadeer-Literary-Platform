/**
 * @file apps/api/src/security/rate-limit.ts
 * PostgreSQL-backed atomic authentication rate limiting using transaction-scoped advisory locks (Batch C D1 & D5).
 */

import { createHash } from 'node:crypto';
import { appendAuditEvent, type AuditAppendInput, type QueryExecutor } from '@hadeer/db';
import { AppError } from '../errors/app-error.js';
import { getPool } from '@hadeer/db';
import { withTransaction, type TxClient } from '../transaction.js';

export type RateLimitScope = 'login' | 'totp';

export interface RateLimitPolicyEntry {
  readonly scope: RateLimitScope;
  readonly maxFailedAttempts: number;
  readonly windowMinutes: number;
  readonly windowSeconds: number;
}

export const AUTH_RATE_LIMIT_POLICY: Record<RateLimitScope, RateLimitPolicyEntry> = {
  login: {
    scope: 'login',
    maxFailedAttempts: 5,
    windowMinutes: 15,
    windowSeconds: 15 * 60,
  },
  totp: {
    scope: 'totp',
    maxFailedAttempts: 5,
    windowMinutes: 15,
    windowSeconds: 15 * 60,
  },
};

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
 * Deterministically converts a bucket key into a PostgreSQL signed 64-bit BigInt advisory lock key:
 * 1. Compute SHA-256 over the canonical bucket identifier.
 * 2. Take the first 8 digest bytes in big-endian byte order.
 * 3. Interpret as a signed 64-bit BigInt (`pg_advisory_xact_lock` bigint range).
 */
export function deriveRateLimitAdvisoryLockKey(bucketKeyHex: string): bigint {
  const digest = createHash('sha256').update(bucketKeyHex, 'utf8').digest();
  return digest.subarray(0, 8).readBigInt64BE(0);
}

export type RateLimitedAttemptOutcome<T> =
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
    };

export type RateLimitTransactionResult<T> =
  | { kind: 'success'; data: T }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'failure'; errorCode: string; statusCode: number; errorMessage: string };

export async function executeRateLimitedAuth<T>(options: {
  scope: RateLimitScope;
  normalizedIdentifier: string;
  sourceIp: string;
  attempt: (tx: TxClient) => Promise<RateLimitedAttemptOutcome<T>>;
}): Promise<{ data: T } | { rateLimited: true; retryAfterSeconds: number }> {
  const policy = AUTH_RATE_LIMIT_POLICY[options.scope];
  const bucketKey = deriveRateLimitBucketKey(
    policy.scope,
    options.normalizedIdentifier,
    options.sourceIp
  );
  const lockKey = deriveRateLimitAdvisoryLockKey(bucketKey);

  const txResult = await withTransaction<RateLimitTransactionResult<T>>(async (tx) => {
    await tx.query('SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', [lockKey.toString()]);

    const countRes = await tx.query<{
      attempt_count: number;
      retry_after_seconds: number | null;
    }>(
      `SELECT
         COUNT(*)::int AS attempt_count,
         CEIL(
           EXTRACT(EPOCH FROM (MIN(attempted_at) + ($3::int * interval '1 second') - now()))
         )::int AS retry_after_seconds
       FROM public.auth_rate_limit_attempts
       WHERE bucket_key = $1
         AND scope = $2
         AND attempted_at > now() - ($3::int * interval '1 second')`,
      [bucketKey, policy.scope, policy.windowSeconds]
    );

    const row = countRes.rows[0];
    const currentAttempts = row?.attempt_count ?? 0;

    if (currentAttempts >= policy.maxFailedAttempts) {
      const retryAfter = Math.max(1, row?.retry_after_seconds ?? policy.windowSeconds);
      return { kind: 'rate_limited', retryAfterSeconds: retryAfter };
    }

    const attemptOutcome = await options.attempt(tx);
    if (attemptOutcome.outcome === 'success') {
      return { kind: 'success', data: attemptOutcome.data };
    }

    await tx.query(
      `INSERT INTO public.auth_rate_limit_attempts (bucket_key, scope, attempted_at, expires_at)
       VALUES ($1, $2, now(), now() + ($3::int * interval '1 second'))`,
      [bucketKey, policy.scope, policy.windowSeconds]
    );

    if (attemptOutcome.auditInput) {
      await appendAuditEvent(tx, attemptOutcome.auditInput);
    }

    return {
      kind: 'failure',
      errorCode: attemptOutcome.errorCode,
      statusCode: attemptOutcome.statusCode,
      errorMessage: attemptOutcome.errorMessage,
    };
  });

  if (txResult.kind === 'rate_limited') {
    return { rateLimited: true, retryAfterSeconds: txResult.retryAfterSeconds };
  }

  if (txResult.kind === 'failure') {
    throw new AppError(txResult.errorCode, txResult.statusCode, txResult.errorMessage);
  }

  return { data: txResult.data };
}

/**
 * Deletes expired rows (`expires_at <= now()`) from `public.auth_rate_limit_attempts`.
 */
export async function cleanupExpiredRateLimitAttempts(executor?: QueryExecutor): Promise<number> {
  const target = executor ?? getPool();
  const res = await target.query<{ deleted_count: number }>(
    `WITH deleted AS (
       DELETE FROM public.auth_rate_limit_attempts
       WHERE expires_at <= now()
       RETURNING 1
     )
     SELECT COUNT(*)::int AS deleted_count FROM deleted`
  );
  return res.rows[0]?.deleted_count ?? 0;
}
