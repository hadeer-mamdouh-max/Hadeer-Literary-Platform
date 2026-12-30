import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Express } from 'express';
import { AUTH_AUDIT_EVENTS, normalizeEmail } from '@hadeer/types';
import { closeDb, getPool, purgeExpiredAuthRecords, verifyAuditLedgerInternal } from '@hadeer/db';
import { createApp } from '../../src/app.js';
import { runAdminCredentialCli } from '../../src/cli/admin-credential-cli.js';
import { CSRF_COOKIE_NAME, MFA_CHALLENGE_COOKIE_NAME } from '../../src/auth/cookies.js';
import { issueCsrfToken } from '../../src/middleware/csrf.js';
import {
  createSessionRecord,
  touchAndLoadActiveSession,
  updateSessionCsrfTokenHash,
  upsertPendingTotpEnrollment,
} from '../../src/repositories/auth.repository.js';
import { decryptTotpSecret, encryptTotpSecret } from '../../src/security/encryption.js';
import { hashPassword, verifyPassword } from '../../src/security/password.js';
import { hashOpaqueToken } from '../../src/security/tokens.js';
import {
  generateTotpCode,
  generateTotpCodeForStep,
  getTotpTimeStep,
} from '../../src/security/totp.js';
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
const CLUSTER_ROLES = ['app', 'migrator', 'audit_writer', 'auth_maintainer'] as const;
const TEST_TOTP_KEY = Buffer.alloc(32, 0x55);
const TEST_PREVIOUS_KEY = Buffer.alloc(32, 0x22);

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

describe('PostgreSQL 16 Batch C Authentication, Hardening (FIX 1-12) & T2 Integration Tests', () => {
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

  it('FIX 7: bootstrap_platform_owner.sql normalizes mixed-case padded email under chk_users_email_normalized', async () => {
    const migratorPool = getPool(migratorUrl);
    const rawBootstrap = readFileSync(
      resolve(DB_PACKAGE_DIR, 'sql/bootstrap_platform_owner.sql'),
      'utf8'
    );
    const doBlockMatch = /DO \$\$[\s\S]*?\$\$;/m.exec(rawBootstrap);
    assert.ok(doBlockMatch, 'Expected DO $$ ... $$; block in bootstrap_platform_owner.sql');

    const client = await migratorPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_catalog.set_config('app.bootstrap_owner_email', $1, true)`, [
        '  Owner.Bootstrap@Example.COM  ',
      ]);
      await client.query(doBlockMatch[0]);
      const inserted = await client.query<{ email: string }>(
        `SELECT u.email
         FROM public.platform_owner po
         JOIN public.users u ON u.id = po.user_id`
      );
      assert.equal(inserted.rows[0]?.email, 'owner.bootstrap@example.com');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('FIX 6 & T2: validates 2h/12h parameterized lifetimes, sliding idle advance, absolute clamping, reauth rotation, and logout', async () => {
    const runtimePool = getPool();
    const userId = randomUUID();
    const normalizedEmail = normalizeEmail('  Author.Case+Test@Example.COM  ');
    const passwordHash = await hashPassword('SuperSecretPass#2026');

    await assert.rejects(
      runtimePool.query(
        `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
         VALUES ($1, $2, $3, 'READER', 'ACTIVE')`,
        [randomUUID(), 'UpperCase@Example.COM', passwordHash]
      ),
      (err: unknown) => (err as { code?: string }).code === '23514'
    );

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

    // Parameterized duration check (FIX 6): non-default durations drive resulting DB expiration
    const shortTokenHash = hashOpaqueToken('param-duration-test');
    const shortRec = await createSessionRecord(runtimePool, {
      userId,
      tokenHash: shortTokenHash,
      csrfTokenHash: hashOpaqueToken('csrf-short'),
      authenticationLevel: 'password',
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
      idleTimeoutSeconds: 120,
      absoluteLifetimeSeconds: 300,
    });
    const shortRow = await runtimePool.query<{
      idle_seconds: number;
      abs_seconds: number;
    }>(
      `SELECT
         ROUND(EXTRACT(EPOCH FROM (idle_expires_at - created_at)))::int AS idle_seconds,
         ROUND(EXTRACT(EPOCH FROM (absolute_expires_at - created_at)))::int AS abs_seconds
       FROM public.user_sessions WHERE id = $1`,
      [shortRec.id]
    );
    assert.equal(shortRow.rows[0]?.idle_seconds, 120);
    assert.equal(shortRow.rows[0]?.abs_seconds, 300);

    // Login produces ~2h idle (7200s) and ~12h absolute (43200s) with reauthenticated_at = NULL
    const login = await loginWithPassword(
      '  author.case+test@example.com ',
      'SuperSecretPass#2026',
      { ipAddress: '127.0.0.1', userAgent: 'integration-test' }
    );
    assert.equal(login.status, 'AUTHENTICATED');

    const storedSession = await runtimePool.query<{
      token_hash: string;
      reauthenticated_at: Date | null;
      idle_expires_at: Date;
      absolute_expires_at: Date;
      idle_seconds: number;
      abs_seconds: number;
    }>(
      `SELECT
         token_hash,
         reauthenticated_at,
         idle_expires_at,
         absolute_expires_at,
         ROUND(EXTRACT(EPOCH FROM (idle_expires_at - created_at)))::int AS idle_seconds,
         ROUND(EXTRACT(EPOCH FROM (absolute_expires_at - created_at)))::int AS abs_seconds
       FROM public.user_sessions WHERE id = $1`,
      [login.principal.sessionId]
    );
    assert.equal(storedSession.rows[0]!.reauthenticated_at, null);
    assert.equal(storedSession.rows[0]!.idle_seconds, 7200);
    assert.equal(storedSession.rows[0]!.abs_seconds, 43200);
    assert.notEqual(storedSession.rows[0]!.token_hash, login.rawSessionToken);

    // T2: Backdate idle_expires_at -> touchAndLoadActiveSession strictly advances idle_expires_at while keeping absolute_expires_at fixed
    await runtimePool.query(
      `UPDATE public.user_sessions SET idle_expires_at = now() + interval '5 minutes' WHERE id = $1`,
      [login.principal.sessionId]
    );
    const beforeTouch = await runtimePool.query<{
      idle_expires_at: Date;
      absolute_expires_at: Date;
    }>(`SELECT idle_expires_at, absolute_expires_at FROM public.user_sessions WHERE id = $1`, [
      login.principal.sessionId,
    ]);
    const touched = await touchAndLoadActiveSession(
      runtimePool,
      hashOpaqueToken(login.rawSessionToken)
    );
    assert.ok(touched);
    assert.ok(touched.idleExpiresAt.getTime() > beforeTouch.rows[0]!.idle_expires_at.getTime());
    assert.equal(
      touched.absoluteExpiresAt.getTime(),
      beforeTouch.rows[0]!.absolute_expires_at.getTime()
    );

    // T2 clamp near absolute_expires_at
    const clampToken = 'clampcafe'.repeat(8).slice(0, 64);
    await runtimePool.query(
      `INSERT INTO public.user_sessions (user_id, token_hash, csrf_token_hash, authentication_level, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 'password', now() + interval '2 minutes', now() + interval '10 minutes')`,
      [userId, hashOpaqueToken(clampToken), hashOpaqueToken('csrf-clamp')]
    );
    const clamped = await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(clampToken));
    assert.ok(clamped);
    assert.equal(clamped.idleExpiresAt.getTime(), clamped.absoluteExpiresAt.getTime());

    // Exact expiration & CSRF refresh checks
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

    // Reauthenticate atomically rotates session (sets reauthenticated_at != NULL)
    const rotated = await reauthenticateSession(
      login.principal,
      'SuperSecretPass#2026',
      undefined,
      { currentKey: TEST_TOTP_KEY },
      { ipAddress: '127.0.0.1', userAgent: 'integration-test' }
    );
    assert.equal(rotated.status, 'AUTHENTICATED');
    const rotatedRow = await runtimePool.query<{ reauthenticated_at: Date | null }>(
      `SELECT reauthenticated_at FROM public.user_sessions WHERE id = $1`,
      [rotated.principal.sessionId]
    );
    assert.ok(rotatedRow.rows[0]?.reauthenticated_at);

    await logoutSession(rotated.principal, {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(rotated.rawSessionToken)),
      null
    );
  });

  it('FIX 1, FIX 3, FIX 4, FIX 12: dual-bucket 30-email IP cap, session revocation on TOTP enable, key rotation, and last_verified_step cleanup', async () => {
    const runtimePool = getPool();
    const userId = randomUUID();
    const email = `mfa.${userId}@example.com`;
    const passwordHash = await hashPassword('MfaSecretPass#2026');

    await runtimePool.query(
      `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
       VALUES ($1, $2, $3, 'READER', 'ACTIVE')`,
      [userId, email, passwordHash]
    );

    // Establish two sessions A and B before enabling TOTP (FIX 3)
    const loginA = await loginWithPassword(email, 'MfaSecretPass#2026', {
      ipAddress: '127.0.0.1',
      userAgent: 'session-a',
    });
    const loginB = await loginWithPassword(email, 'MfaSecretPass#2026', {
      ipAddress: '127.0.0.1',
      userAgent: 'session-b',
    });
    assert.equal(loginA.status, 'AUTHENTICATED');
    assert.equal(loginB.status, 'AUTHENTICATED');

    const enroll = await enrollTotp(userId, { currentKey: TEST_TOTP_KEY });
    const code = generateTotpCode(enroll.manualEntryKey);

    // Activate TOTP on Session A -> revokes Session B while keeping Session A alive!
    const activated = await activateTotp(
      userId,
      loginA.principal.sessionId,
      code,
      { currentKey: TEST_TOTP_KEY },
      { ipAddress: '127.0.0.1', userAgent: 'session-a' }
    );
    assert.equal('totpEnabled' in activated && activated.totpEnabled, true);
    assert.ok(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(loginA.rawSessionToken))
    );
    assert.equal(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(loginB.rawSessionToken)),
      null
    );

    // Re-encrypt user's secret with TEST_PREVIOUS_KEY to prove key rotation in PG 16 (FIX 4)
    const prevCiphertext = encryptTotpSecret(enroll.manualEntryKey, TEST_PREVIOUS_KEY);
    await runtimePool.query(`UPDATE public.users SET totp_secret_encrypted = $2 WHERE id = $1`, [
      userId,
      prevCiphertext,
    ]);
    await runtimePool.query(
      `UPDATE public.user_totp_state SET last_verified_step = NULL WHERE user_id = $1`,
      [userId]
    );

    const mfaStart = await loginWithPassword(email, 'MfaSecretPass#2026', {
      ipAddress: '127.0.0.1',
      userAgent: 'integration-test',
    });
    assert.equal(mfaStart.status, 'MFA_REQUIRED');

    const freshCode = generateTotpCode(enroll.manualEntryKey);
    const concurrentMfa = await Promise.allSettled([
      verifyMfaLoginChallenge(
        mfaStart.rawChallengeToken,
        freshCode,
        { currentKey: TEST_TOTP_KEY, previousKey: TEST_PREVIOUS_KEY },
        { ipAddress: '127.0.0.1', userAgent: 'integration-test' }
      ),
      verifyMfaLoginChallenge(
        mfaStart.rawChallengeToken,
        freshCode,
        { currentKey: TEST_TOTP_KEY, previousKey: TEST_PREVIOUS_KEY },
        { ipAddress: '127.0.0.1', userAgent: 'integration-test' }
      ),
    ]);
    assert.equal(
      concurrentMfa.filter((r) => r.status === 'fulfilled' && r.value.status === 'AUTHENTICATED')
        .length,
      1
    );

    // DB ciphertext must now decrypt under currentKey alone
    const rotatedCipherRow = await runtimePool.query<{ totp_secret_encrypted: string }>(
      `SELECT totp_secret_encrypted FROM public.users WHERE id = $1`,
      [userId]
    );
    assert.notEqual(rotatedCipherRow.rows[0]!.totp_secret_encrypted, prevCiphertext);
    assert.equal(
      decryptTotpSecret(rotatedCipherRow.rows[0]!.totp_secret_encrypted, TEST_TOTP_KEY),
      enroll.manualEntryKey
    );

    // Disable TOTP (FIX 12) clears last_verified_step = NULL automatically
    await runtimePool.query(
      `UPDATE public.user_totp_state SET last_verified_step = NULL WHERE user_id = $1`,
      [userId]
    );
    const disabled = await disableTotp(
      userId,
      generateTotpCode(enroll.manualEntryKey),
      { currentKey: TEST_TOTP_KEY },
      { ipAddress: '127.0.0.1', userAgent: 'integration-test' }
    );
    assert.equal('totpEnabled' in disabled && disabled.totpEnabled, false);
    const totpStateAfterDisable = await runtimePool.query<{ last_verified_step: string | null }>(
      `SELECT last_verified_step FROM public.user_totp_state WHERE user_id = $1`,
      [userId]
    );
    assert.equal(totpStateAfterDisable.rows[0]?.last_verified_step, null);

    // FIX 1 PG 16: 30 concurrent logins from 1 IP with 30 distinct emails -> strictly 25 attempted + 5 RATE_LIMITED
    const ipAttempts = await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        loginWithPassword(`ip-spray-${idx}-${userId}@example.com`, 'WrongPassword!', {
          ipAddress: '198.51.100.44',
          userAgent: 'integration-test',
        }).catch((err: unknown) => ({ error: err }))
      )
    );
    const ipRateLimited = ipAttempts.filter(
      (entry) =>
        entry && typeof entry === 'object' && 'status' in entry && entry.status === 'RATE_LIMITED'
    ).length;
    assert.equal(ipRateLimited, 5);

    const pendingLeftRes = await runtimePool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.auth_rate_limit_attempts WHERE attempt_kind = 'pending'`
    );
    assert.equal(pendingLeftRes.rows[0]?.cnt, 0);

    // Concurrent race on final 5th (email+ip) slot cannot let two pass simultaneously
    const raceEmail = `race.${userId}@example.com`;
    for (let i = 0; i < 4; i += 1) {
      await loginWithPassword(raceEmail, 'WrongPassword!', {
        ipAddress: '198.51.100.55',
        userAgent: 'integration-test',
      }).catch(() => {});
    }
    const finalSlotRace = await Promise.all(
      Array.from({ length: 2 }, () =>
        loginWithPassword(raceEmail, 'WrongPassword!', {
          ipAddress: '198.51.100.55',
          userAgent: 'integration-test',
        }).catch(() => ({ status: 'AUTH_FAILED' as const }))
      )
    );
    assert.equal(finalSlotRace.filter((r) => r.status === 'RATE_LIMITED').length, 1);

    // F8 PG 16: 30 concurrent HTTP MFA verify requests from 1 IP with random challenge cookies ->
    // at most 25 proceed past reservation, remaining receive HTTP 429, audit_ledger gains <= 25 rows,
    // and existing user-scoped totp (5/15m) + login limits remain unchanged.
    const auditBeforeMfaBurstRes = await runtimePool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.audit_ledger`
    );
    const auditCountBeforeBurst = Number(auditBeforeMfaBurstRes.rows[0]!.cnt);

    const apiApp: Express = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: 1,
    });
    const server = await new Promise<ReturnType<Express['listen']>>((resolveStarted) => {
      const started = apiApp.listen(0, '127.0.0.1', () => resolveStarted(started));
    });

    try {
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const csrf = issueCsrfToken(300_000);

      const mfaResponses = await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: 'http://localhost:3000',
              'x-forwarded-for': '198.51.100.77',
              cookie: `${MFA_CHALLENGE_COOKIE_NAME}=random-mfa-challenge-${idx}-${randomBytes(8).toString('hex')}; ${CSRF_COOKIE_NAME}=${csrf.rawToken}`,
              'x-csrf-token': csrf.rawToken,
            },
            body: JSON.stringify({ code: '123456' }),
          })
        )
      );

      assert.equal(mfaResponses.filter((r) => r.status === 429).length, 5);
      assert.equal(mfaResponses.filter((r) => r.status === 401).length, 25);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClosed, rejectClosed) => {
        server.close((err) => (err ? rejectClosed(err) : resolveClosed()));
      });
    }

    const auditAfterMfaBurstRes = await runtimePool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.audit_ledger`
    );
    const auditCountDelta = Number(auditAfterMfaBurstRes.rows[0]!.cnt) - auditCountBeforeBurst;
    assert.equal(auditCountDelta, 25);

    const pendingAfterMfaBurstRes = await runtimePool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.auth_rate_limit_attempts WHERE attempt_kind = 'pending'`
    );
    assert.equal(pendingAfterMfaBurstRes.rows[0]?.cnt, 0);

    // Existing user-scoped TOTP limit remains 5 per 15 minutes using an isolated user with active TOTP
    // and one clean IP distinct from the F8 HTTP burst IP across all 6 verification attempts.
    const totpRateLimitUserId = randomUUID();
    const totpRateLimitEmail = `totp-limit.${totpRateLimitUserId}@example.com`;
    const totpRateLimitPassword = 'TotpLimitPass#2026';
    const totpRateLimitPasswordHash = await hashPassword(totpRateLimitPassword);
    const userScopedTotpIp = '198.51.100.88';

    await runtimePool.query(
      `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
       VALUES ($1, $2, $3, 'READER', 'ACTIVE')`,
      [totpRateLimitUserId, totpRateLimitEmail, totpRateLimitPasswordHash]
    );

    const preTotpLogin = await loginWithPassword(totpRateLimitEmail, totpRateLimitPassword, {
      ipAddress: userScopedTotpIp,
      userAgent: 'integration-test',
    });
    assert.equal(preTotpLogin.status, 'AUTHENTICATED');

    const totpEnroll = await enrollTotp(totpRateLimitUserId, { currentKey: TEST_TOTP_KEY });
    const totpActivated = await activateTotp(
      totpRateLimitUserId,
      preTotpLogin.principal.sessionId,
      generateTotpCode(totpEnroll.manualEntryKey),
      { currentKey: TEST_TOTP_KEY },
      { ipAddress: userScopedTotpIp, userAgent: 'integration-test' }
    );
    assert.equal('totpEnabled' in totpActivated && totpActivated.totpEnabled, true);

    const userScopedStart = await loginWithPassword(totpRateLimitEmail, totpRateLimitPassword, {
      ipAddress: userScopedTotpIp,
      userAgent: 'integration-test',
    });
    assert.equal(userScopedStart.status, 'MFA_REQUIRED');

    const baseStep = getTotpTimeStep();
    const forbiddenCodes = new Set(
      [-1n, 0n, 1n, 2n, 3n, 4n].map((offset) =>
        generateTotpCodeForStep(totpEnroll.manualEntryKey, baseStep + offset)
      )
    );
    let wrongTotpCode = '';
    for (let candidate = 0; candidate <= forbiddenCodes.size; candidate += 1) {
      const formatted = String(candidate).padStart(6, '0');
      if (!forbiddenCodes.has(formatted)) {
        wrongTotpCode = formatted;
        break;
      }
    }
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        () =>
          verifyMfaLoginChallenge(
            userScopedStart.rawChallengeToken,
            wrongTotpCode,
            { currentKey: TEST_TOTP_KEY },
            { ipAddress: userScopedTotpIp, userAgent: 'integration-test' }
          ),
        (err: unknown) => err instanceof Error
      );
    }
    const sixthUserScoped = await verifyMfaLoginChallenge(
      userScopedStart.rawChallengeToken,
      wrongTotpCode,
      { currentKey: TEST_TOTP_KEY },
      { ipAddress: userScopedTotpIp, userAgent: 'integration-test' }
    );
    assert.equal(sixthUserScoped.status, 'RATE_LIMITED');

    // Authoritative purge (F5 removed duplicate cleanupExpiredRateLimitAttempts)
    await runtimePool.query(
      `INSERT INTO public.auth_rate_limit_attempts (bucket_key, scope, attempt_kind, attempted_at, expires_at)
       VALUES ($1, 'totp_ip', 'failed', now() - interval '20 minutes', now() - interval '5 minutes')`,
      ['e'.repeat(64)]
    );
    const purgeResult = await purgeExpiredAuthRecords(runtimePool);
    assert.ok(purgeResult.deletedRateLimitAttempts >= 1);

    // All 5 Batch C interactive auth events recorded & ledger hash-chain verified
    const auditActionsRes = await runtimePool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_ledger ORDER BY action ASC`
    );
    const observedActions = new Set(auditActionsRes.rows.map((r) => r.action));
    for (const expectedAction of [
      AUTH_AUDIT_EVENTS.LOGIN_SUCCEEDED,
      AUTH_AUDIT_EVENTS.LOGIN_FAILED,
      AUTH_AUDIT_EVENTS.TOTP_ENABLED,
      AUTH_AUDIT_EVENTS.TOTP_DISABLED,
      AUTH_AUDIT_EVENTS.SESSION_REVOKED,
    ]) {
      assert.ok(observedActions.has(expectedAction), `Expected audit event ${expectedAction}`);
    }
    const verification = await verifyAuditLedgerInternal(runtimePool);
    assert.equal(verification.isValid, true);
  });

  it('Bootstrap & admin:set-password: provisions singleton platform_owner initial Argon2id credential cleanly', async () => {
    const migratorPool = getPool(migratorUrl);
    const runtimePool = getPool();
    const rawBootstrap = readFileSync(
      resolve(DB_PACKAGE_DIR, 'sql/bootstrap_platform_owner.sql'),
      'utf8'
    );
    const doBlockMatch = /DO \$\$[\s\S]*?\$\$;/m.exec(rawBootstrap);
    assert.ok(doBlockMatch);

    const client = await migratorPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_catalog.set_config('app.bootstrap_owner_email', $1, true)`, [
        'Bootstrap.Owner@Example.COM',
      ]);
      await client.query(doBlockMatch[0]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const ownerRow = await runtimePool.query<{ id: string; password_hash: string | null }>(
      `SELECT u.id, u.password_hash
       FROM public.platform_owner po
       JOIN public.users u ON u.id = po.user_id`
    );
    assert.equal(ownerRow.rows.length, 1);
    assert.equal(ownerRow.rows[0]?.password_hash, null);
    const ownerUserId = ownerRow.rows[0]!.id;

    // Initial login before admin:set-password fails closed
    await assert.rejects(() =>
      loginWithPassword('bootstrap.owner@example.com', 'InitialOwnerPass#2026', {
        ipAddress: '198.51.100.120',
        userAgent: 'bootstrap-test',
      })
    );

    const makeIo = (passwordInput: string) => {
      const stdin = new PassThrough();
      stdin.end(`${passwordInput}\n`);
      return {
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
    };

    const initResult = await runAdminCredentialCli(
      'set-password',
      ['--email', 'bootstrap.owner@example.com', '--yes'],
      makeIo('InitialOwnerPass#2026')
    );
    assert.equal(initResult.executed, true);
    assert.equal(initResult.userId, ownerUserId);

    const updatedOwnerRes = await runtimePool.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM public.users WHERE id = $1`,
      [ownerUserId]
    );
    const storedHash = updatedOwnerRes.rows[0]?.password_hash;
    assert.ok(storedHash);
    assert.match(storedHash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    assert.equal(await verifyPassword('InitialOwnerPass#2026', storedHash), true);

    // Repeating initial provisioning must reject once password_hash is already set
    await assert.rejects(
      () =>
        runAdminCredentialCli(
          'set-password',
          ['--email', 'bootstrap.owner@example.com', '--yes'],
          makeIo('AnotherStrongPass#2026')
        ),
      /already has an initialized password_hash/i
    );

    // Singleton Platform Owner can now authenticate successfully
    const ownerLogin = await loginWithPassword(
      'bootstrap.owner@example.com',
      'InitialOwnerPass#2026',
      { ipAddress: '198.51.100.121', userAgent: 'bootstrap-test' }
    );
    assert.equal(ownerLogin.status, 'AUTHENTICATED');
    assert.equal(ownerLogin.principal.userId, ownerUserId);

    // Singleton platform_owner constraint remains intact
    await assert.rejects(
      () =>
        migratorPool.query(
          `INSERT INTO public.platform_owner (id, user_id) VALUES (TRUE, $1)`,
          [randomUUID()]
        ),
      (err: unknown) => ['23505', '23503'].includes(String((err as { code?: string }).code))
    );
  });

  it('p4_3 E2E (admin:mfa-reset): resets password with Argon2id, clears TOTP/step/pending state, revokes sessions, logs 3 breakglass events, and allows MFA-free login', async () => {
    const runtimePool = getPool();
    const staffUserId = randomUUID();
    const staffEmail = `breakglass.${staffUserId}@example.com`;
    const oldPassword = 'OldStaffPassword#2026';
    const newPassword = 'ResetBreakglassPass#2026';
    const oldHash = await hashPassword(oldPassword);

    await runtimePool.query(
      `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
       VALUES ($1, $2, $3, 'STAFF', 'ACTIVE')`,
      [staffUserId, staffEmail, oldHash]
    );
    await runtimePool.query(
      `INSERT INTO public.user_roles (user_id, role_id)
       SELECT $1, r.id FROM public.roles r WHERE r.name = 'ADMIN'`,
      [staffUserId]
    );

    const s1 = await loginWithPassword(staffEmail, oldPassword, {
      ipAddress: '198.51.100.130',
      userAgent: 'staff-session-1',
    });
    const s2 = await loginWithPassword(staffEmail, oldPassword, {
      ipAddress: '198.51.100.131',
      userAgent: 'staff-session-2',
    });
    assert.equal(s1.status, 'AUTHENTICATED');
    assert.equal(s2.status, 'AUTHENTICATED');

    const enrolled = await enrollTotp(staffUserId, { currentKey: TEST_TOTP_KEY });
    const activated = await activateTotp(
      staffUserId,
      s1.principal.sessionId,
      generateTotpCode(enrolled.manualEntryKey),
      { currentKey: TEST_TOTP_KEY },
      { ipAddress: '198.51.100.130', userAgent: 'staff-session-1' }
    );
    assert.equal('totpEnabled' in activated && activated.totpEnabled, true);

    // Seed a third live session + residual pending enrollment cipher to ensure both are cleared
    const extraToken = 'breakglass-extra-session-token';
    await createSessionRecord(runtimePool, {
      userId: staffUserId,
      tokenHash: hashOpaqueToken(extraToken),
      csrfTokenHash: hashOpaqueToken('csrf-extra'),
      authenticationLevel: 'mfa',
      ipAddress: '198.51.100.130',
      userAgent: 'staff-session-3',
    });
    await upsertPendingTotpEnrollment(
      runtimePool,
      staffUserId,
      encryptTotpSecret(enrolled.manualEntryKey, TEST_TOTP_KEY)
    );

    const makeIo = (pw: string) => {
      const stdin = new PassThrough();
      stdin.end(`${pw}\n`);
      return { stdin, stdout: new PassThrough(), stderr: new PassThrough() };
    };

    // Dry run without --yes mutates zero DB rows
    const preview = await runAdminCredentialCli('mfa-reset', ['--email', staffEmail], makeIo(newPassword));
    assert.equal(preview.executed, false);

    // Execute break-glass reset
    const resetResult = await runAdminCredentialCli(
      'mfa-reset',
      ['--email', staffEmail, '--yes'],
      makeIo(newPassword)
    );
    assert.equal(resetResult.executed, true);
    assert.ok(resetResult.revokedSessionCount >= 2);

    // Check password hash updated with same Argon2id parameters & TOTP cleared
    const userAfter = await runtimePool.query<{
      password_hash: string | null;
      totp_secret_encrypted: string | null;
    }>(`SELECT password_hash, totp_secret_encrypted FROM public.users WHERE id = $1`, [
      staffUserId,
    ]);
    const resetHash = userAfter.rows[0]?.password_hash;
    assert.ok(resetHash);
    assert.notEqual(resetHash, oldHash);
    assert.match(resetHash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    assert.equal(await verifyPassword(newPassword, resetHash), true);
    assert.equal(await verifyPassword(oldPassword, resetHash), false);
    assert.equal(userAfter.rows[0]?.totp_secret_encrypted, null);

    // Check user_totp_state completely cleared
    const totpStateAfter = await runtimePool.query<{
      pending_secret_encrypted: string | null;
      pending_expires_at: Date | null;
      last_verified_step: string | null;
      enabled_at: Date | null;
    }>(
      `SELECT pending_secret_encrypted, pending_expires_at, last_verified_step, enabled_at
       FROM public.user_totp_state WHERE user_id = $1`,
      [staffUserId]
    );
    assert.deepEqual(totpStateAfter.rows[0], {
      pending_secret_encrypted: null,
      pending_expires_at: null,
      last_verified_step: null,
      enabled_at: null,
    });

    // Check all live sessions revoked
    assert.equal(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(s1.rawSessionToken)),
      null
    );
    assert.equal(
      await touchAndLoadActiveSession(runtimePool, hashOpaqueToken(extraToken)),
      null
    );

    // Log in with new password -> succeeds immediately without MFA_REQUIRED
    const postResetLogin = await loginWithPassword(staffEmail, newPassword, {
      ipAddress: '198.51.100.132',
      userAgent: 'post-reset-login',
    });
    assert.equal(postResetLogin.status, 'AUTHENTICATED');
    assert.equal(postResetLogin.totpEnabled, false);

    // Verify all 3 auth.breakglass.* events in audit_ledger & intact hash chain
    const bgAuditRes = await runtimePool.query<{
      action: string;
      payload_snapshot: Record<string, unknown>;
    }>(
      `SELECT action, payload_snapshot FROM public.audit_ledger
       WHERE entity_type = 'user' AND entity_id = $1
       ORDER BY sequence_number ASC`,
      [staffUserId]
    );
    const bgRowsByAction = new Map(bgAuditRes.rows.map((r) => [r.action, r.payload_snapshot]));
    for (const action of [
      AUTH_AUDIT_EVENTS.BREAKGLASS_PASSWORD_RESET,
      AUTH_AUDIT_EVENTS.BREAKGLASS_TOTP_DISABLED,
      AUTH_AUDIT_EVENTS.BREAKGLASS_SESSIONS_REVOKED,
    ]) {
      const payload = bgRowsByAction.get(action);
      assert.ok(payload, `Missing ${action} audit event`);
      assert.equal(typeof payload.operatorUsername, 'string');
      assert.ok(
        (payload.operatorUsername as string).length > 0 &&
          (payload.operatorUsername as string).length <= 128
      );
      assert.equal(typeof payload.operatorHostname, 'string');
      assert.ok(
        (payload.operatorHostname as string).length > 0 &&
          (payload.operatorHostname as string).length <= 128
      );
      assert.equal(typeof payload.executedAt, 'string');
      assert.equal(Number.isNaN(Date.parse(payload.executedAt as string)), false);
    }

    const verification = await verifyAuditLedgerInternal(runtimePool);
    assert.equal(verification.isValid, true);
  });
});
