export const DEFAULT_CLUSTER_ROLES = [
  'app',
  'migrator',
  'audit_writer',
  'auth_maintainer',
] as const;

export interface PgQueryable {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}

export function sanitizePgError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\bPASSWORD\s+'[^']*'/gi, "PASSWORD '[REDACTED]'")
    .replace(/\b(password|secret|token)=([^\s,;]+)/gi, '$1=[REDACTED]');
}

export async function dropTestDatabaseIfExists(pool: PgQueryable, dbName: string): Promise<void> {
  await pool.query(
    `SELECT pg_terminate_backend(pid)
     FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [dbName]
  );
  await pool.query(`DROP DATABASE IF EXISTS "${dbName.replace(/"/g, '""')}"`);
}

export async function dropClusterRoles(
  pool: PgQueryable,
  roles: readonly string[] = DEFAULT_CLUSTER_ROLES
): Promise<void> {
  const roleErrors: string[] = [];

  for (const roleName of roles) {
    try {
      await pool.query(`DROP ROLE IF EXISTS "${roleName}"`);
    } catch (err) {
      roleErrors.push(`Failed to drop cluster role "${roleName}": ${sanitizePgError(err)}`);
    }
  }

  if (roleErrors.length > 0) {
    throw new Error(roleErrors.join('; '));
  }
}

export interface FaultTolerantPgCleanupDeps {
  closeAppPool?: () => Promise<void>;
  closeMigratorPool?: () => Promise<void>;
  hasAdminPool: () => boolean;
  getTestDbName: () => string | undefined;
  clearTestDbName: () => void;
  areRolesManagedByRun: () => boolean;
  clearRolesManagedByRun: () => void;
  dropDatabase: (dbName: string) => Promise<void>;
  dropRoles: () => Promise<void>;
  closeAdminPool: () => Promise<void>;
  clearAdminPool: () => void;
}

export function createSingleFlightPgCleanup(deps: FaultTolerantPgCleanupDeps): () => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;

  return (): Promise<void> => {
    if (cleanupPromise) {
      return cleanupPromise;
    }

    cleanupPromise = (async () => {
      const errors: string[] = [];

      if (deps.closeAppPool) {
        try {
          await deps.closeAppPool();
        } catch (err) {
          errors.push(`appPool.end: ${sanitizePgError(err)}`);
        }
      }

      if (deps.closeMigratorPool) {
        try {
          await deps.closeMigratorPool();
        } catch (err) {
          errors.push(`migratorPool.end: ${sanitizePgError(err)}`);
        }
      }

      if (deps.hasAdminPool()) {
        const dbName = deps.getTestDbName();
        if (dbName) {
          try {
            await deps.dropDatabase(dbName);
          } catch (err) {
            errors.push(`dropDatabase: ${sanitizePgError(err)}`);
          } finally {
            deps.clearTestDbName();
          }
        }

        if (deps.areRolesManagedByRun()) {
          try {
            await deps.dropRoles();
          } catch (err) {
            errors.push(`dropRoles: ${sanitizePgError(err)}`);
          } finally {
            deps.clearRolesManagedByRun();
          }
        }

        try {
          await deps.closeAdminPool();
        } catch (err) {
          errors.push(`adminPool.end: ${sanitizePgError(err)}`);
        } finally {
          deps.clearAdminPool();
        }
      }

      if (errors.length > 0) {
        throw new Error(`Cleanup encountered errors: ${errors.join('; ')}`);
      }
    })();

    return cleanupPromise;
  };
}

export async function runWithSetupCleanup(
  setupFn: () => Promise<void>,
  cleanupFn: () => Promise<void>
): Promise<void> {
  try {
    await setupFn();
  } catch (setupErr) {
    const safeSetupErr = new Error(sanitizePgError(setupErr));
    try {
      await cleanupFn();
    } catch (cleanupErr) {
      const safeCleanupErr = new Error(sanitizePgError(cleanupErr));
      throw new AggregateError(
        [safeSetupErr, safeCleanupErr],
        `${safeSetupErr.message}; additionally during cleanup: ${safeCleanupErr.message}`
      );
    }
    throw safeSetupErr;
  }
}
