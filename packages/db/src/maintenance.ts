/**
 * @file packages/db/src/maintenance.ts
 * Idempotent authentication maintenance purge backed by `public.purge_expired_auth_records()`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import dotenv from 'dotenv';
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

function isMonorepoRoot(dir: string): boolean {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) {
    return false;
  }

  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown };
    return Array.isArray(parsed.workspaces);
  } catch {
    return false;
  }
}

/**
 * Resolves the repository root directory relative to the module directory
 * (`packages/db/src` or `packages/db/dist`) rather than `process.cwd()`.
 */
export function resolveMaintenanceRepoRoot(fromDir: string = __dirname): string {
  let currentDir = resolve(fromDir);
  const rootAnchor = parse(currentDir).root;

  while (true) {
    if (isMonorepoRoot(currentDir)) {
      return currentDir;
    }
    if (currentDir === rootAnchor) {
      break;
    }
    const parent = dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  return resolve(fromDir, '../..');
}

/**
 * Loads the repository-root `.env` file without overriding already-exported environment variables.
 * Works identically when executed from `src/maintenance.ts` or compiled `dist/maintenance.js`.
 */
export function loadMaintenanceEnv(fromDir: string = __dirname): void {
  const rootEnvPath = resolve(resolveMaintenanceRepoRoot(fromDir), '.env');
  if (existsSync(rootEnvPath)) {
    dotenv.config({ path: rootEnvPath, override: false });
  }
  dotenv.config({ override: false });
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
  loadMaintenanceEnv(__dirname);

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
