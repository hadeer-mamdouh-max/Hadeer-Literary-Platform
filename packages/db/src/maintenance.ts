/**
 * @file packages/db/src/maintenance.ts
 * Idempotent authentication maintenance purge backed by `public.purge_expired_auth_records()`.
 */

import type { QueryExecutor } from './audit.js';
import { closeDb, getPool } from './client.js';

export interface AuthPurgeCounts {
  readonly deletedSessions: number;
  readonly deletedMfaChallenges: number;
  readonly deletedRateLimitAttempts: number;
}

interface RawPurgeRow extends Record<string, unknown> {
  deleted_sessions: string | number | bigint;
  deleted_mfa_challenges: string | number | bigint;
  deleted_rate_limit_attempts: string | number | bigint;
}

/**
 * Executes `public.purge_expired_auth_records()` (`SECURITY DEFINER`) using an explicit
 * `QueryExecutor` or the default runtime pool.
 */
export async function purgeExpiredAuthRecords(executor?: QueryExecutor): Promise<AuthPurgeCounts> {
  const target = executor ?? getPool();
  const res = await target.query<RawPurgeRow>(
    'SELECT deleted_sessions, deleted_mfa_challenges, deleted_rate_limit_attempts FROM public.purge_expired_auth_records()'
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error('public.purge_expired_auth_records() returned no row.');
  }

  return {
    deletedSessions: Number(row.deleted_sessions),
    deletedMfaChallenges: Number(row.deleted_mfa_challenges),
    deletedRateLimitAttempts: Number(row.deleted_rate_limit_attempts),
  };
}

export async function runMaintenancePurgeCli(): Promise<void> {
  try {
    const counts = await purgeExpiredAuthRecords(getPool());
    process.stdout.write(`[maintenance:purge] ${JSON.stringify(counts)}\n`);
  } finally {
    await closeDb();
  }
}

if (typeof require !== 'undefined' && require.main === module) {
  void runMaintenancePurgeCli().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[maintenance:purge] failed: ${message}\n`);
    process.exitCode = 1;
  });
}
