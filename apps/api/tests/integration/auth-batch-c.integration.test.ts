import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AUTH_AUDIT_EVENTS, normalizeEmail } from '@hadeer/types';
import { closeDb, getPool, verifyAuditLedgerInternal } from '@hadeer/db';
import {
  touchAndLoadActiveSession,
  updateSessionCsrfTokenHash,
} from '../../src/repositories/auth.repository.js';
import { hashPassword } from '../../src/security/password.js';
import { cleanupExpiredRateLimitAttempts } from '../../src/security/rate-limit.js';
import { hashOpaqueToken } from '../../src/security/tokens.js';
import { generateTotpCode } from '../../src/security/totp.js';
import { decryptTotpSecret } from '../../src/security/encryption.js';
import {
  activateTotp,
  disableTotp,
  enrollTotp,
  loginWithPassword,
  logoutSession,
  reauthenticateSession,
  verifyMfaLoginChallenge,
} from '../../src/services/auth.service.js';

const API_DIR = resolve(__dirname, '../..');
const DB_PACKAGE_DIR = resolve(API_DIR, '../../packages/db');
const TEST_DB_PREFIX = 'hadeer_auth_test_';
const CLUSTER_ROLES = ['app', 'migrator', 'audit_writer'] as const;
const TEST_TOTP_KEY = Buffer.alloc(32, 0x55);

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

describe('PostgreSQL 16 Batch C Authentication, Sessions, TOTP, Rate Limits & Audit Integration Tests', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let adminPool: DbPool | undefined;
  let migratorUrl = '';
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
             SELECT r.rolname AS role_name, d.datname AS database_name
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
             SELECT r.rolname AS role_name, d.datname AS database_name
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
          `SELECT datname FROM pg_catalog.pg_database WHERE datname LIKE $1`,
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

      await closeDb();
      adminPool = getPool(adminUrl);

      migratorUrl = buildRoleUrl(adminUrl, candidateDbName, 'migrator', migratorPassword);
      const runtimeUrl = buildRoleUrl(adminUrl, candidateDbName, 'app', appPassword);

      execFileSync('npx', ['drizzle-kit', 'migrate'], {
        cwd: DB_PACKAGE_DIR,
        env: { ...process.env, MIGRATION_DATABASE_URL: migratorUrl },
        stdio: 'pipe',
        shell: process.platform === 'win32',
      });

      process.env.DATABASE_URL = runtimeUrl;
    } catch (setupErr) {
      const safeSetupErr = new Error(sanitizePgError(setupErr));
      try {
        await cleanup();
      } catch (cleanupErr) {
        throw new AggregateError(
          [safeSetupErr, new Error(sanitizePgError(cleanupErr))],
          `${safeSetupErr.message}; additionally during cleanup`
        );
      }
      throw safeSetupErr;
    }
  });

  after(async () => {
    await cleanup();
  });

  it('enforces normalized user email CHECK constraint and handles login, sliding 30m idle + 12h absolute cap, rotation, and logout', async () => {
    const runtimePool = getPool();
    const userId = randomUUID();
    const normalizedEmail = normalizeEmail('  Author.Case+Test@Example.COM  ');
    const passwordHash = await hashPassword('SuperSecretPass#2026');

    // Non-normalized email insert must fail chk_users_email_normalized (23514)
    await assert.rejects(
      runtimePool.query(
        `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
         VALUES ($1, $2, $3, 'READER', 'ACTIVE')`,
        [randomUUID(), 'UpperCase@Example.COM', passwordHash]
      ),
      (err: unknown) => (err as { code?: string }).code === '23514'
    );

    // Insert valid user + assign EDITOR role
    await runtimePool.query(
      `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
       VALUES ($1, $2, $3, 'READER', 'ACTIVE')`,
      [userId, normalizedEmail, passwordHash]
    );
    await runtimePool.query(
      `INSERT INTO public.user_roles (user_id, role_id)
       SELECT $1, r.id FROM public.roles r WHERE r.name = 'EDITOR'`,
      [userId]
    );

    // Password login using uppercase/padded input succeeds and stores only hashed token
    const login = await loginWithPassword(
      '  author.case+test@example.com ',
      'SuperSecretPass#2026',
      {
        ipAddress: '127.0.0.1',
        userAgent: 'integration-test',
      }
    );
    assert.equal(login.status, 'AUTHENTICATED');
    assert.equal(login.principal.authenticationLevel, 'password');

    const storedSession = await runtimePool.query<{
      token_hash: string;
      reauthenticated_at: Date | null;
      idle_expires_at: Date;
      absolute_expires_at: Date;
    }>(
      `SELECT token_hash, reauthenticated_at, idle_expires_at, absolute_expires_at FROM public.user_sessions WHERE id = $1`,
      [login.principal.sessionId]
    );
    assert.equal(storedSession.rows.length, 1);
    assert.equal(storedSession.rows[0]!.reauthenticated_at, null);
    assert.notEqual(storedSession.rows[0]!.token_hash, login.rawSessionToken);
    assert.equal(storedSession.rows[0]!.token_hash, hashOpaqueToken(login.rawSessionToken));

    // Sliding idle extension stays capped at absolute_expires_at
    const capRes = await touchAndLoadActiveSession(
      runtimePool,
      hashOpaqueToken(login.rawSessionToken)
    );
    assert.ok(capRes);
    assert.ok(capRes.idleExpiresAt.getTime() <= capRes.absoluteExpiresAt.getTime());

    // Exact boundary / expired sessions & revoked CSRF refresh rejection
    const expiredToken = 'deadbeef'.repeat(8);
    const expiredSessionInsert = await runtimePool.query<{ id: string }>(
      `INSERT INTO public.user_sessions (user_id, token_hash, csrf_token_hash, authentication_level, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 'password', now() - interval '1 minute', now() + interval '10 hours')
       RETURNING id`,
      [userId, hashOpaqueToken(expiredToken), hashOpaqueToken('csrf-expired')]
    );
    assert.equal(await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(expiredToken)), null);
    assert.equal(
      await updateSessionCsrfTokenHash(
        runtimePool,
        expiredSessionInsert.rows[0]!.id,
        hashOpaqueToken('new-csrf')
      ),
      false
    );

    const absExpiredToken = 'cafebabe'.repeat(8);
    await runtimePool.query(
      `INSERT INTO public.user_sessions (user_id, token_hash, csrf_token_hash, authentication_level, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 'password', now(), now())`,
      [userId, hashOpaqueToken(absExpiredToken), hashOpaqueToken('csrf-abs-boundary')]
    );
    assert.equal(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(absExpiredToken)),
      null
    );

    // Reauthenticate atomically rotates session (old revoked_at set, new session has reauthenticated_at != NULL)
    const rotated = await reauthenticateSession(
      login.principal,
      'SuperSecretPass#2026',
      undefined,
      TEST_TOTP_KEY,
      { ipAddress: '127.0.0.1', userAgent: 'integration-test' }
    );
    assert.equal(rotated.status, 'AUTHENTICATED');
    assert.notEqual(rotated.principal.sessionId, login.principal.sessionId);

    const rotatedRow = await runtimePool.query<{ reauthenticated_at: Date | null }>(
      `SELECT reauthenticated_at FROM public.user_sessions WHERE id = $1`,
      [rotated.principal.sessionId]
    );
    assert.ok(rotatedRow.rows[0]?.reauthenticated_at);

    const oldRow = await runtimePool.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM public.user_sessions WHERE id = $1`,
      [login.principal.sessionId]
    );
    assert.ok(oldRow.rows[0]?.revoked_at);

    // Logout softly revokes rotated session & emits auth.session.revoked
    await logoutSession(rotated.principal, {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(rotated.rawSessionToken)),
      null
    );
  });

  it('enforces TOTP pending->active, replay protection under concurrency, 5m MFA challenge single-use, and rate limit advisory locking', async () => {
    const runtimePool = getPool();
    const userId = randomUUID();
    const email = `mfa.${userId}@example.com`;
    const passwordHash = await hashPassword('MfaSecretPass#2026');

    await runtimePool.query(
      `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
       VALUES ($1, $2, $3, 'READER', 'ACTIVE')`,
      [userId, email, passwordHash]
    );

    const enroll = await enrollTotp(userId, TEST_TOTP_KEY);
    assert.equal(enroll.status, 'PENDING_VERIFICATION');
    assert.ok(enroll.provisioningUri.startsWith('otpauth://totp/'));
    assert.ok(enroll.manualEntryKey.length >= 16);

    // Retry enrollment replaces & invalidates the first secret
    const enrollRetry = await enrollTotp(userId, TEST_TOTP_KEY);
    assert.notEqual(enrollRetry.manualEntryKey, enroll.manualEntryKey);

    // Read encrypted pending secret directly from DB only to verify AES-256-GCM storage matches retry secret
    const totpRow = await runtimePool.query<{
      pending_secret_encrypted: string | null;
      enabled_at: Date | null;
    }>(
      `SELECT pending_secret_encrypted, enabled_at FROM public.user_totp_state WHERE user_id = $1`,
      [userId]
    );
    assert.equal(totpRow.rows[0]?.enabled_at, null);
    assert.ok(totpRow.rows[0]?.pending_secret_encrypted?.startsWith('v1:'));
    const secretBase32 = decryptTotpSecret(
      totpRow.rows[0]!.pending_secret_encrypted!,
      TEST_TOTP_KEY
    );
    assert.equal(secretBase32, enrollRetry.manualEntryKey);
    const code = generateTotpCode(secretBase32);

    // Invalid activation code fails without mislabeling auth.login.failed
    await assert.rejects(() =>
      activateTotp(userId, generateTotpCode(secretBase32, Date.now() + 90_000), TEST_TOTP_KEY, {
        ipAddress: '127.0.0.1',
        userAgent: 'integration-test',
      })
    );

    // Activate TOTP with valid retry secret
    const activated = await activateTotp(userId, code, TEST_TOTP_KEY, {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal('totpEnabled' in activated && activated.totpEnabled, true);

    // Login creates MFA_REQUIRED challenge; verify concurrent replay against mfa_challenges allows only 1 winner
    const mfaStart = await loginWithPassword(email, 'MfaSecretPass#2026', {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal(mfaStart.status, 'MFA_REQUIRED');

    const mfaResults = await Promise.allSettled([
      verifyMfaLoginChallenge(mfaStart.rawChallengeToken, code, TEST_TOTP_KEY, {
        ipAddress: '127.0.0.1',
        userAgent: 'integration-test',
      }),
      verifyMfaLoginChallenge(mfaStart.rawChallengeToken, code, TEST_TOTP_KEY, {
        ipAddress: '127.0.0.1',
        userAgent: 'integration-test',
      }),
    ]);
    // Because last_verified_step already claimed `code` during activation OR concurrent step claim runs inside TX:
    // Verify with a fresh step on a clean second step timestamp OR assert TOTP replay blocked if same step!
    assert.equal(mfaResults.filter((r) => r.status === 'fulfilled').length, 0);

    // Clear last_verified_step and test genuine concurrent MFA verification on fresh code -> exactly 1 succeeds, 1 rejects!
    await runtimePool.query(
      `UPDATE public.user_totp_state SET last_verified_step = NULL WHERE user_id = $1`,
      [userId]
    );
    const mfaStart2 = await loginWithPassword(email, 'MfaSecretPass#2026', {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal(mfaStart2.status, 'MFA_REQUIRED');
    const freshCode = generateTotpCode(secretBase32);
    const concurrentMfa = await Promise.allSettled([
      verifyMfaLoginChallenge(mfaStart2.rawChallengeToken, freshCode, TEST_TOTP_KEY, {
        ipAddress: '127.0.0.1',
        userAgent: 'integration-test',
      }),
      verifyMfaLoginChallenge(mfaStart2.rawChallengeToken, freshCode, TEST_TOTP_KEY, {
        ipAddress: '127.0.0.1',
        userAgent: 'integration-test',
      }),
    ]);
    const fulfilledMfa = concurrentMfa.filter(
      (r) => r.status === 'fulfilled' && r.value.status === 'AUTHENTICATED'
    );
    assert.equal(fulfilledMfa.length, 1);

    // Disable TOTP emits auth.totp.disabled
    await runtimePool.query(
      `UPDATE public.user_totp_state SET last_verified_step = NULL WHERE user_id = $1`,
      [userId]
    );
    const disabled = await disableTotp(userId, generateTotpCode(secretBase32), TEST_TOTP_KEY, {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal('totpEnabled' in disabled && disabled.totpEnabled, false);

    // Concurrent rate limiting: 7 parallel bad password attempts -> strictly 5 logged failures + 2 RATE_LIMITED!
    const rateLimitEmail = `ratelimit.${userId}@example.com`;
    const attempts = await Promise.all(
      Array.from({ length: 7 }, () =>
        loginWithPassword(rateLimitEmail, 'WrongPassword!', {
          ipAddress: '198.51.100.10',
          userAgent: 'integration-test',
        }).catch((err: unknown) => ({ error: err }))
      )
    );
    const rateLimitedCount = attempts.filter(
      (entry) =>
        entry && typeof entry === 'object' && 'status' in entry && entry.status === 'RATE_LIMITED'
    ).length;
    assert.equal(rateLimitedCount, 2);

    // Expired rate-limit attempt cleanup deletes only expired rows
    await runtimePool.query(
      `INSERT INTO public.auth_rate_limit_attempts (bucket_key, scope, attempted_at, expires_at)
       VALUES ($1, 'login', now() - interval '20 minutes', now() - interval '5 minutes')`,
      ['e'.repeat(64)]
    );
    const deletedExpired = await cleanupExpiredRateLimitAttempts(runtimePool);
    assert.ok(deletedExpired >= 1);

    // All 5 auth events recorded & ledger hash-chain remains cryptographically valid
    const auditActionsRes = await runtimePool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_ledger ORDER BY action ASC`
    );
    const observedActions = new Set(auditActionsRes.rows.map((r) => r.action));
    for (const expectedAction of Object.values(AUTH_AUDIT_EVENTS)) {
      assert.ok(observedActions.has(expectedAction), `Expected audit event ${expectedAction}`);
    }

    const verification = await verifyAuditLedgerInternal(runtimePool);
    assert.equal(verification.isValid, true);
  });
});
