import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { appendAuditEvent, closeDb, getPool } from '@hadeer/db';
import { withTransaction } from '../../src/transaction.js';

const API_DIR = resolve(__dirname, '../..');
const DB_PACKAGE_DIR = resolve(API_DIR, '../../packages/db');
const TEST_DB_PREFIX = 'hadeer_api_test_';
const CLUSTER_ROLES = ['app', 'migrator', 'audit_writer', 'auth_maintainer'] as const;

type DbPool = ReturnType<typeof getPool>;

function sanitizePgError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\bPASSWORD\s+'[^']*'/gi, "PASSWORD '[REDACTED]'")
    .replace(/\b(password|secret|token)=([^\s,;]+)/gi, '$1=[REDACTED]');
}

function buildDatabaseUrl(baseUrl: string, databaseName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function buildRoleUrl(
  baseUrl: string,
  databaseName: string,
  username: string,
  password: string
): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  parsed.username = encodeURIComponent(username);
  parsed.password = encodeURIComponent(password);
  return parsed.toString();
}

describe('PostgreSQL Audit Atomicity Integration Tests (withTransaction + appendAuditEvent)', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let adminPool: DbPool | undefined;
  let testDbName: string | undefined;
  let rolesManagedByRun = false;
  let cleanupPromise: Promise<void> | undefined;

  async function dropTestDatabaseIfExists(pool: DbPool, dbName: string): Promise<void> {
    await pool.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName]
    );
    await pool.query(`DROP DATABASE IF EXISTS "${dbName.replace(/"/g, '""')}"`);
  }

  async function dropClusterRoles(pool: DbPool): Promise<void> {
    const roleErrors: string[] = [];

    for (const roleName of CLUSTER_ROLES) {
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

  async function cleanup(): Promise<void> {
    if (cleanupPromise) {
      return cleanupPromise;
    }

    cleanupPromise = (async () => {
      const errors: string[] = [];

      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }

      if (adminPool) {
        if (testDbName) {
          try {
            await dropTestDatabaseIfExists(adminPool, testDbName);
          } catch (err) {
            errors.push(`dropDatabase: ${sanitizePgError(err)}`);
          } finally {
            testDbName = undefined;
          }
        }

        if (rolesManagedByRun) {
          try {
            await dropClusterRoles(adminPool);
          } catch (err) {
            errors.push(`dropRoles: ${sanitizePgError(err)}`);
          } finally {
            rolesManagedByRun = false;
          }
        }
      }

      try {
        await closeDb();
      } catch (err) {
        errors.push(`closeDb: ${sanitizePgError(err)}`);
      } finally {
        adminPool = undefined;
      }

      if (errors.length > 0) {
        throw new Error(`Cleanup encountered errors: ${errors.join('; ')}`);
      }
    })();

    return cleanupPromise;
  }

  before(async () => {
    const adminUrl = process.env.TEST_PG_ADMIN_URL?.trim();
    if (!adminUrl) {
      throw new Error(
        'TEST_PG_ADMIN_URL environment variable is required to run API PostgreSQL integration tests.'
      );
    }

    try {
      adminPool = getPool(adminUrl);

      const existingRolesRes = await adminPool.query<{ rolname: string }>(
        `SELECT rolname
         FROM pg_catalog.pg_roles
         WHERE rolname = ANY($1::text[])
         ORDER BY rolname ASC`,
        [CLUSTER_ROLES]
      );

      if (existingRolesRes.rows.length > 0) {
        const blockingRefs = await adminPool.query<{
          role_name: string;
          database_name: string;
        }>(
          `SELECT DISTINCT role_name, database_name
           FROM (
             SELECT
               r.rolname AS role_name,
               d.datname AS database_name
             FROM pg_catalog.pg_shdepend sd
             JOIN pg_catalog.pg_roles r ON r.oid = sd.refobjid
             JOIN pg_catalog.pg_database d
               ON d.oid = CASE
                 WHEN sd.dbid = 0 AND sd.classid = 'pg_catalog.pg_database'::regclass THEN sd.objid
                 ELSE sd.dbid
               END
             WHERE sd.refclassid = 'pg_catalog.pg_authid'::regclass
               AND r.rolname = ANY($1::text[])
               AND d.datname <> current_database()
               AND d.datname NOT LIKE $2
             UNION
             SELECT
               r.rolname AS role_name,
               d.datname AS database_name
             FROM pg_catalog.pg_database d
             JOIN pg_catalog.pg_roles r ON r.oid = d.datdba
             WHERE r.rolname = ANY($1::text[])
               AND d.datname <> current_database()
               AND d.datname NOT LIKE $2
           ) AS refs
           ORDER BY role_name ASC, database_name ASC`,
          [CLUSTER_ROLES, `${TEST_DB_PREFIX}%`]
        );

        if (blockingRefs.rows.length > 0) {
          const detail = blockingRefs.rows
            .map((row) => `${row.role_name} in database "${row.database_name}"`)
            .join(', ');
          throw new Error(
            `Aborting preflight before modifying anything: cluster role(s) [${detail}] indicate ` +
              `the cluster appears to host a project database. This suite only runs on a dedicated instance.`
          );
        }

        const staleTestDbs = await adminPool.query<{ datname: string }>(
          `SELECT datname
           FROM pg_catalog.pg_database
           WHERE datname LIKE $1
           ORDER BY datname ASC`,
          [`${TEST_DB_PREFIX}%`]
        );

        for (const row of staleTestDbs.rows) {
          await dropTestDatabaseIfExists(adminPool, row.datname);
        }

        await dropClusterRoles(adminPool);
      }

      const candidateDbName = `${TEST_DB_PREFIX}${randomBytes(6).toString('hex')}`;
      const migratorPassword = `mig_${randomBytes(12).toString('hex')}`;
      const appPassword = `app_${randomBytes(12).toString('hex')}`;

      await adminPool.query(`CREATE DATABASE "${candidateDbName}"`);
      testDbName = candidateDbName;
      rolesManagedByRun = true;

      const dbAdminPool = getPool(buildDatabaseUrl(adminUrl, candidateDbName));
      const bootstrapSql = readFileSync(resolve(DB_PACKAGE_DIR, 'sql/bootstrap_roles.sql'), 'utf8');
      await dbAdminPool.query(bootstrapSql);
      await dbAdminPool.query(
        `ALTER ROLE migrator WITH PASSWORD '${migratorPassword.replace(/'/g, "''")}';`
      );
      await dbAdminPool.query(`ALTER ROLE app WITH PASSWORD '${appPassword.replace(/'/g, "''")}';`);

      // End the per-DB admin pool before dropping/re-migrating or closing all pools later.
      await closeDb();
      adminPool = getPool(adminUrl);

      const migrationUrl = buildRoleUrl(adminUrl, candidateDbName, 'migrator', migratorPassword);
      const runtimeUrl = buildRoleUrl(adminUrl, candidateDbName, 'app', appPassword);

      execFileSync('npx', ['drizzle-kit', 'migrate'], {
        cwd: DB_PACKAGE_DIR,
        env: {
          ...process.env,
          MIGRATION_DATABASE_URL: migrationUrl,
        },
        stdio: 'pipe',
        shell: process.platform === 'win32',
      });

      process.env.DATABASE_URL = runtimeUrl;
    } catch (setupErr) {
      const safeSetupErr = new Error(sanitizePgError(setupErr));
      try {
        await cleanup();
      } catch (cleanupErr) {
        const safeCleanupErr = new Error(sanitizePgError(cleanupErr));
        throw new AggregateError(
          [safeSetupErr, safeCleanupErr],
          `${safeSetupErr.message}; additionally during cleanup: ${safeCleanupErr.message}`
        );
      }
      throw safeSetupErr;
    }
  });

  after(async () => {
    await cleanup();
  });

  it('Case A (commit): commits person insert and audit_ledger event atomically', async () => {
    const slug = `atomicity-commit-${randomUUID()}`;
    const displayName = 'Commit Integration Author';

    const committed = await withTransaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        'INSERT INTO public.persons (slug, display_name) VALUES ($1, $2) RETURNING id',
        [slug, displayName]
      );
      const personId = inserted.rows[0]?.id;
      assert.ok(personId);

      const auditEntry = await appendAuditEvent(tx, {
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: 'PERSON_CREATED',
        entityType: 'person',
        entityId: personId,
        payloadSnapshot: { slug },
      });

      return { personId, auditEntry };
    });

    const runtimePool = getPool();
    const personRes = await runtimePool.query<{ id: string; slug: string; display_name: string }>(
      'SELECT id, slug, display_name FROM public.persons WHERE id = $1',
      [committed.personId]
    );
    assert.equal(personRes.rows.length, 1);
    assert.equal(personRes.rows[0]?.slug, slug);
    assert.equal(personRes.rows[0]?.display_name, displayName);

    const auditRes = await runtimePool.query<{
      sequence_number: string;
      entity_type: string;
      entity_id: string;
      action: string;
    }>(
      `SELECT sequence_number, entity_type, entity_id, action
       FROM public.audit_ledger
       WHERE sequence_number = $1`,
      [committed.auditEntry.sequenceNumber.toString()]
    );
    assert.equal(auditRes.rows.length, 1);
    assert.equal(auditRes.rows[0]?.entity_type, 'person');
    assert.equal(auditRes.rows[0]?.entity_id, committed.personId);
    assert.equal(auditRes.rows[0]?.action, 'PERSON_CREATED');
  });

  it('Case B (rollback): rolls back both person insert and audit_ledger row when callback throws', async () => {
    const slug = `atomicity-rollback-${randomUUID()}`;
    const displayName = 'Rollback Integration Author';
    const rollbackTrigger = new Error('forced domain rollback after audit append');
    let insertedPersonId: string | undefined;

    await assert.rejects(
      withTransaction(async (tx) => {
        const inserted = await tx.query<{ id: string }>(
          'INSERT INTO public.persons (slug, display_name) VALUES ($1, $2) RETURNING id',
          [slug, displayName]
        );
        insertedPersonId = inserted.rows[0]?.id;
        assert.ok(insertedPersonId);

        await appendAuditEvent(tx, {
          actorUserId: null,
          actorType: 'SYSTEM_INTERNAL',
          action: 'PERSON_CREATED',
          entityType: 'person',
          entityId: insertedPersonId,
          payloadSnapshot: { slug },
        });

        throw rollbackTrigger;
      }),
      (err) => err === rollbackTrigger
    );

    assert.ok(insertedPersonId);
    const runtimePool = getPool();
    const personRes = await runtimePool.query<{ id: string }>(
      'SELECT id FROM public.persons WHERE slug = $1 OR id = $2',
      [slug, insertedPersonId]
    );
    assert.equal(personRes.rows.length, 0);

    const auditRes = await runtimePool.query<{ sequence_number: string }>(
      "SELECT sequence_number FROM public.audit_ledger WHERE entity_type = 'person' AND entity_id = $1",
      [insertedPersonId]
    );
    assert.equal(auditRes.rows.length, 0);
  });
});
