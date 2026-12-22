import { after, afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import { closeDb, getPool } from '@hadeer/db';
import { AUTH_AUDIT_EVENTS, PLATFORM_OWNER_CAPABILITIES, ROLE_CAPABILITIES } from '@hadeer/types';
import { createApp } from '../src/app.js';
import {
  MFA_CHALLENGE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
} from '../src/auth/cookies.js';
import { createLogger } from '../src/logger.js';
import { issueCsrfToken } from '../src/middleware/csrf.js';
import { requireAuth, requireCapability, requireMfa } from '../src/middleware/require-auth.js';
import { createRequestLoggerMiddleware } from '../src/middleware/request-logger.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { requestContextMiddleware } from '../src/middleware/request-context.js';
import type { ActiveSessionRow } from '../src/repositories/auth.repository.js';
import { encryptTotpSecret } from '../src/security/encryption.js';
import { hashPassword } from '../src/security/password.js';
import { hashOpaqueToken } from '../src/security/tokens.js';
import { generateTotpCode } from '../src/security/totp.js';

const TEST_TOTP_KEY = Buffer.alloc(32, 0x33);
const TEST_DATABASE_URL = 'postgresql://app:placeholder@127.0.0.1:5432/hadeer_test';

async function withServer(
  expressApp: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const started = expressApp.listen(0, '127.0.0.1', () => resolve(started));
  });

  try {
    const address = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function buildMockAuditRow(values?: unknown[]) {
  return {
    sequence_number: '1',
    occurred_at: new Date(),
    actor_user_id: (values?.[0] as string | null | undefined) ?? null,
    actor_type: (values?.[1] as string | undefined) ?? 'SYSTEM_INTERNAL',
    action: (values?.[2] as string | undefined) ?? AUTH_AUDIT_EVENTS.LOGIN_FAILED,
    entity_type: (values?.[3] as string | undefined) ?? 'user',
    entity_id: (values?.[4] as string | undefined) ?? 'unknown',
    payload_snapshot: {},
    ip_address: (values?.[6] as string | null | undefined) ?? null,
    user_agent: (values?.[7] as string | null | undefined) ?? null,
    previous_hash: '0'.repeat(64),
    current_hash: 'a'.repeat(64),
  };
}

function buildActiveSession(overrides?: Partial<ActiveSessionRow>): ActiveSessionRow {
  const csrf = issueCsrfToken(60 * 60 * 1000);
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    csrfTokenHash: csrf.tokenHash,
    authenticationLevel: 'password',
    authenticatedAt: new Date('2026-01-01T00:00:00.000Z'),
    reauthenticatedAt: null,
    idleExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
    absoluteExpiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
    userType: 'STAFF',
    accountStatus: 'ACTIVE',
    personId: '33333333-3333-4333-8333-333333333333',
    roles: ['ADMIN'],
    isPlatformOwner: false,
    totpSecretEncrypted: null,
    ...overrides,
  };
}

describe('Batch C Auth Security Controls, Middleware, CSRF & Audit Transaction Boundary', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  const pool = getPool(TEST_DATABASE_URL);

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await closeDb();
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it('enforces requireAuth, requireMfa, and requireCapability authorization guards on RequestContext', async () => {
    const csrf = issueCsrfToken(60_000);
    const passwordSession = buildActiveSession({
      csrfTokenHash: csrf.tokenHash,
      authenticationLevel: 'password',
      roles: ['PROOFREADER'],
      isPlatformOwner: false,
    });
    const mfaOwnerSession = buildActiveSession({
      csrfTokenHash: csrf.tokenHash,
      authenticationLevel: 'mfa',
      roles: [],
      isPlatformOwner: true,
    });

    const app = express();
    app.use(requestContextMiddleware);
    app.use((req, _res, next) => {
      const mode = req.headers['x-test-session'];
      if (mode === 'password-proofreader') {
        req.context = {
          principal: {
            userId: passwordSession.userId,
            sessionId: passwordSession.sessionId,
            roles: passwordSession.roles,
            personId: passwordSession.personId,
            authenticatedAt: passwordSession.authenticatedAt.toISOString(),
            authenticationLevel: 'password',
          },
          capabilities: ROLE_CAPABILITIES.PROOFREADER,
        };
      } else if (mode === 'mfa-owner') {
        req.context = {
          principal: {
            userId: mfaOwnerSession.userId,
            sessionId: mfaOwnerSession.sessionId,
            roles: mfaOwnerSession.roles,
            personId: mfaOwnerSession.personId,
            authenticatedAt: mfaOwnerSession.authenticatedAt.toISOString(),
            authenticationLevel: 'mfa',
          },
          capabilities: PLATFORM_OWNER_CAPABILITIES,
        };
      }
      next();
    });

    app.get('/protected', requireAuth, (_req: Request, res: Response) => {
      res.status(200).json({ ok: true });
    });
    app.get('/mfa-only', requireMfa, (_req: Request, res: Response) => {
      res.status(200).json({ ok: true });
    });
    app.get(
      '/audit-verify',
      requireCapability('audit:view_ledger', { requireMfa: true }),
      (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      }
    );
    app.use(errorHandler);

    await withServer(app, async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/protected`);
      assert.equal(unauth.status, 401);

      const passOk = await fetch(`${baseUrl}/protected`, {
        headers: { 'x-test-session': 'password-proofreader' },
      });
      assert.equal(passOk.status, 200);

      const mfaBlocked = await fetch(`${baseUrl}/mfa-only`, {
        headers: { 'x-test-session': 'password-proofreader' },
      });
      assert.equal(mfaBlocked.status, 403);
      assert.equal(
        ((await mfaBlocked.json()) as { error: { code: string } }).error.code,
        'MFA_REQUIRED'
      );

      const ownerAllowed = await fetch(`${baseUrl}/audit-verify`, {
        headers: { 'x-test-session': 'mfa-owner' },
      });
      assert.equal(ownerAllowed.status, 200);
    });
  });

  it('enforces CSRF Origin check, missing/invalid/expired tokens, and returns 200 on valid logout', async () => {
    const validCsrf = issueCsrfToken(60_000);
    const expiredCsrfRaw = `${'a'.repeat(64)}.${Date.now() - 10_000}`;
    const expiredCsrfHash = hashOpaqueToken(expiredCsrfRaw);

    const activeSession = buildActiveSession({
      csrfTokenHash: validCsrf.tokenHash,
    });
    const expiredSession = buildActiveSession({
      csrfTokenHash: expiredCsrfHash,
    });

    const recordedSql: string[] = [];
    mock.method(pool, 'connect', async () => {
      return {
        async query(sql: string, values?: unknown[]) {
          recordedSql.push(sql);
          if (sql.includes('UPDATE public.user_sessions')) {
            return { rows: [{ id: activeSession.sessionId }] };
          }
          if (sql.includes('FROM public.users')) {
            return {
              rows: [
                {
                  id: activeSession.userId,
                  email: 'staff@hadeer.example',
                  password_hash: null,
                  user_type: activeSession.userType,
                  account_status: activeSession.accountStatus,
                  person_id: activeSession.personId,
                  roles: activeSession.roles,
                  is_platform_owner: activeSession.isPlatformOwner,
                  totp_secret_encrypted: null,
                },
              ],
            };
          }
          if (sql.includes('public.audit_append')) {
            return { rows: [buildMockAuditRow(values)] };
          }
          return { rows: [] };
        },
        release() {},
      };
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      sessionLoader: async (tokenHash) => {
        if (tokenHash === hashOpaqueToken('valid-session-token')) {
          return activeSession;
        }
        if (tokenHash === hashOpaqueToken('expired-csrf-session-token')) {
          return expiredSession;
        }
        return null;
      },
    });

    await withServer(app, async (baseUrl) => {
      // Missing X-CSRF-Token when session cookie is sent -> 403 CSRF_MISSING
      const missingCsrf = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=valid-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          origin: 'http://localhost:3000',
        },
      });
      assert.equal(missingCsrf.status, 403);
      assert.equal(
        ((await missingCsrf.json()) as { error: { code: string } }).error.code,
        'CSRF_MISSING'
      );

      // Mismatched Origin -> 403 CSRF_INVALID
      const badOrigin = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=valid-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          origin: 'https://evil.example',
          'x-csrf-token': validCsrf.rawToken,
        },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(
        ((await badOrigin.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      // Tampered header token -> 403 CSRF_INVALID
      const invalidToken = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=valid-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': `${'f'.repeat(64)}.${Date.now() + 60_000}`,
        },
      });
      assert.equal(invalidToken.status, 403);
      assert.equal(
        ((await invalidToken.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      // Expired embedded timestamp -> 403 CSRF_EXPIRED
      const expiredToken = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=expired-csrf-session-token; ${CSRF_COOKIE_NAME}=${expiredCsrfRaw}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': expiredCsrfRaw,
        },
      });
      assert.equal(expiredToken.status, 403);
      assert.equal(
        ((await expiredToken.json()) as { error: { code: string } }).error.code,
        'CSRF_EXPIRED'
      );

      // Valid session + matching Origin + CSRF header/cookie -> 200 ok & revokes session + emits auth.session.revoked
      const validLogout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=valid-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': validCsrf.rawToken,
        },
      });
      assert.equal(validLogout.status, 200);
      assert.deepEqual(await validLogout.json(), { status: 'ok' });
      assert.ok(recordedSql.some((sql) => sql.includes('UPDATE public.user_sessions')));
      assert.ok(recordedSql.some((sql) => sql.includes('public.audit_append')));
    });
  });

  it('commits failed login attempt + audit event before HTTP 401 and ignores spoofed X-Forwarded-For when trustProxy=false', async () => {
    const loggedQueries: Array<{ sql: string; values?: unknown[] }> = [];
    const passwordHash = await hashPassword('RightPassword123!');

    mock.method(pool, 'connect', async () => {
      return {
        async query(sql: string, values?: unknown[]) {
          loggedQueries.push({ sql, values });
          if (sql.includes('FROM public.auth_rate_limit_attempts')) {
            return { rows: [{ attempt_count: 1, retry_after_seconds: 850 }] };
          }
          if (sql.includes('FROM public.users')) {
            return {
              rows: [
                {
                  id: '22222222-2222-4222-8222-222222222222',
                  email: 'staff@hadeer.example',
                  password_hash: passwordHash,
                  user_type: 'STAFF',
                  account_status: 'ACTIVE',
                  person_id: '33333333-3333-4333-8333-333333333333',
                  roles: ['EDITOR'],
                  is_platform_owner: false,
                  totp_secret_encrypted: null,
                },
              ],
            };
          }
          if (sql.includes('public.audit_append')) {
            return { rows: [buildMockAuditRow(values)] };
          }
          return { rows: [] };
        },
        release() {},
      };
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      trustProxy: false,
    });

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({
          email: '  STAFF@Hadeer.Example ',
          password: 'WrongPassword!',
        }),
      });

      assert.equal(res.status, 401);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'AUTHENTICATION_FAILED');

      // Transaction must acquire advisory lock, insert attempt, append auth.login.failed, and COMMIT (not ROLLBACK)
      const sqlStatements = loggedQueries.map((q) => q.sql.trim());
      assert.ok(sqlStatements.includes('BEGIN'));
      assert.ok(sqlStatements.some((s) => s.includes('pg_advisory_xact_lock')));
      assert.ok(
        sqlStatements.some((s) => s.includes('INSERT INTO public.auth_rate_limit_attempts'))
      );
      assert.ok(sqlStatements.includes('COMMIT'));
      assert.equal(sqlStatements.includes('ROLLBACK'), false);

      const auditCall = loggedQueries.find((q) => q.sql.includes('public.audit_append'));
      assert.ok(auditCall);
      assert.ok(auditCall.values?.includes(AUTH_AUDIT_EVENTS.LOGIN_FAILED));
      // Must NOT trust spoofed X-Forwarded-For IP
      assert.equal(JSON.stringify(auditCall.values).includes('203.0.113.99'), false);
    });
  });

  it('returns HTTP 429 + Retry-After on 6th attempt without inserting extra failed attempt or auth.login.failed audit row', async () => {
    const executedSql: string[] = [];
    mock.method(pool, 'connect', async () => {
      return {
        async query(sql: string) {
          executedSql.push(sql);
          if (sql.includes('FROM public.auth_rate_limit_attempts')) {
            return { rows: [{ attempt_count: 5, retry_after_seconds: 420 }] };
          }
          return { rows: [] };
        },
        release() {},
      };
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
    });

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          email: 'user@example.com',
          password: 'any-password',
        }),
      });

      assert.equal(res.status, 429);
      assert.equal(res.headers.get('retry-after'), '420');
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');
      assert.equal(
        executedSql.some((s) => s.includes('INSERT INTO public.auth_rate_limit_attempts')),
        false
      );
      assert.equal(
        executedSql.some((s) => s.includes('public.audit_append')),
        false
      );
    });
  });

  it('rejects cross-origin, missing-origin, and malformed-origin cookie-less login requests via CSRF Origin enforcement', async () => {
    let dbTouched = false;
    mock.method(pool, 'connect', async () => {
      dbTouched = true;
      throw new Error('DB should not be reached when Origin validation rejects');
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
    });

    await withServer(app, async (baseUrl) => {
      const crossOrigin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ email: 'user@example.com', password: 'Password123!' }),
      });
      assert.equal(crossOrigin.status, 403);
      assert.equal(
        ((await crossOrigin.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      const missingOrigin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'user@example.com', password: 'Password123!' }),
      });
      assert.equal(missingOrigin.status, 403);
      assert.equal(
        ((await missingOrigin.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      const nullOrigin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'null',
        },
        body: JSON.stringify({ email: 'user@example.com', password: 'Password123!' }),
      });
      assert.equal(nullOrigin.status, 403);
      assert.equal(
        ((await nullOrigin.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      const badReferer = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          referer: 'not-a-valid-url',
        },
        body: JSON.stringify({ email: 'user@example.com', password: 'Password123!' }),
      });
      assert.equal(badReferer.status, 403);
      assert.equal(
        ((await badReferer.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );
      assert.equal(dbTouched, false);
    });
  });

  it('returns indistinguishable 401 AUTHENTICATION_FAILED for unknown email and inactive account with SYSTEM_INTERNAL attribution on unknown email', async () => {
    const auditInputs: unknown[][] = [];
    const passwordHash = await hashPassword('RightPassword123!');

    mock.method(pool, 'connect', async () => {
      return {
        async query(sql: string, values?: unknown[]) {
          if (sql.includes('FROM public.auth_rate_limit_attempts')) {
            return { rows: [{ attempt_count: 0, retry_after_seconds: null }] };
          }
          if (sql.includes('FROM public.users')) {
            const email = values?.[0];
            if (email === 'suspended@hadeer.example') {
              return {
                rows: [
                  {
                    id: '99999999-9999-4999-8999-999999999999',
                    email: 'suspended@hadeer.example',
                    password_hash: passwordHash,
                    user_type: 'STAFF',
                    account_status: 'SUSPENDED',
                    person_id: null,
                    roles: ['EDITOR'],
                    is_platform_owner: false,
                    totp_secret_encrypted: null,
                  },
                ],
              };
            }
            return { rows: [] };
          }
          if (sql.includes('public.audit_append')) {
            auditInputs.push(values ?? []);
            return { rows: [buildMockAuditRow(values)] };
          }
          return { rows: [] };
        },
        release() {},
      };
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
    });

    await withServer(app, async (baseUrl) => {
      const unknownRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ email: 'nobody@hadeer.example', password: 'WrongPassword!' }),
      });
      const suspendedRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ email: 'suspended@hadeer.example', password: 'RightPassword123!' }),
      });

      assert.equal(unknownRes.status, 401);
      assert.equal(suspendedRes.status, 401);
      assert.deepEqual(await unknownRes.json(), await suspendedRes.json());
      assert.equal(auditInputs[0]?.[0], null);
      assert.equal(auditInputs[0]?.[1], 'SYSTEM_INTERNAL');
      assert.equal(auditInputs[0]?.[2], AUTH_AUDIT_EVENTS.LOGIN_FAILED);
    });
  });

  it('completes MFA login, enforces 5m reauth & CSRF, discloses TOTP setup once with no-store, locks concurrent enrollments, and never mislabels TOTP failures', async () => {
    const passwordHash = await hashPassword('StrongPassword123!');
    const totpSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const encryptedTotp = encryptTotpSecret(totpSecret, TEST_TOTP_KEY);
    const csrfForSession = issueCsrfToken(60_000);
    const staleReauthSession = buildActiveSession({
      csrfTokenHash: csrfForSession.tokenHash,
      authenticationLevel: 'mfa',
      reauthenticatedAt: new Date(Date.now() - 6 * 60 * 1000),
      totpSecretEncrypted: null,
    });
    const recentReauthPasswordSession = buildActiveSession({
      csrfTokenHash: csrfForSession.tokenHash,
      authenticationLevel: 'password',
      reauthenticatedAt: new Date(),
      totpSecretEncrypted: null,
    });
    const recentReauthMfaSession = buildActiveSession({
      csrfTokenHash: csrfForSession.tokenHash,
      authenticationLevel: 'mfa',
      reauthenticatedAt: new Date(),
      totpSecretEncrypted: encryptedTotp,
    });

    let userTotpSecretEncrypted: string | null = encryptedTotp;
    let storedPendingEncrypted: string | null = null;
    let storedPendingExpiresAt: Date | null = null;
    let lastVerifiedStep: bigint | null = null;
    let enrollmentLockBusy = false;
    const emittedAuditActions: string[] = [];

    const mfaMockQuery = async (sql: string, values?: unknown[]) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return { rows: [{ acquired: !enrollmentLockBusy }] };
      }
      if (sql.includes('FROM public.auth_rate_limit_attempts')) {
        return { rows: [{ attempt_count: 0, retry_after_seconds: null }] };
      }
      if (sql.includes('FROM public.users')) {
        return {
          rows: [
            {
              id: recentReauthMfaSession.userId,
              email: 'mfa@hadeer.example',
              password_hash: passwordHash,
              user_type: 'STAFF',
              account_status: 'ACTIVE',
              person_id: recentReauthMfaSession.personId,
              roles: ['ADMIN'],
              is_platform_owner: false,
              totp_secret_encrypted: userTotpSecretEncrypted,
            },
          ],
        };
      }
      if (sql.includes('UPDATE public.users') && sql.includes('totp_secret_encrypted = $2')) {
        userTotpSecretEncrypted = String(values?.[1] ?? '');
        return { rows: [] };
      }
      if (sql.includes('UPDATE public.users') && sql.includes('totp_secret_encrypted = NULL')) {
        userTotpSecretEncrypted = null;
        return { rows: [] };
      }
      if (sql.includes('FROM public.mfa_challenges')) {
        return {
          rows: [
            {
              id: '44444444-4444-4444-8444-444444444444',
              user_id: recentReauthMfaSession.userId,
              expires_at: new Date(Date.now() + 300_000),
              consumed_at: null,
            },
          ],
        };
      }
      if (sql.includes('UPDATE public.mfa_challenges')) {
        return { rows: [{ id: '44444444-4444-4444-8444-444444444444' }] };
      }
      if (
        sql.includes('INSERT INTO public.user_totp_state') &&
        sql.includes('pending_expires_at') &&
        !sql.includes('last_verified_step')
      ) {
        storedPendingEncrypted = String(values?.[1] ?? '');
        storedPendingExpiresAt = new Date(Date.now() + 900_000);
        return { rows: [{ pending_expires_at: storedPendingExpiresAt }] };
      }
      if (sql.includes('INSERT INTO public.user_totp_state') && sql.includes('enabled_at')) {
        lastVerifiedStep = BigInt(String(values?.[1] ?? '0'));
        storedPendingEncrypted = null;
        storedPendingExpiresAt = null;
        return { rows: [] };
      }
      if (
        sql.includes('INSERT INTO public.user_totp_state') &&
        sql.includes('last_verified_step')
      ) {
        const candidateStep = BigInt(String(values?.[1] ?? '0'));
        if (lastVerifiedStep !== null && candidateStep <= lastVerifiedStep) {
          return { rows: [] };
        }
        lastVerifiedStep = candidateStep;
        return { rows: [{ last_verified_step: candidateStep.toString() }] };
      }
      if (sql.includes('FROM public.user_totp_state')) {
        return {
          rows: [
            {
              user_id: recentReauthMfaSession.userId,
              pending_secret_encrypted: storedPendingEncrypted,
              pending_expires_at: storedPendingExpiresAt,
              last_verified_step: lastVerifiedStep === null ? null : lastVerifiedStep.toString(),
              enabled_at: userTotpSecretEncrypted ? new Date() : null,
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.mfa_challenges')) {
        return {
          rows: [
            {
              id: '44444444-4444-4444-8444-444444444444',
              expires_at: new Date(Date.now() + 300_000),
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.user_sessions')) {
        return {
          rows: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              authenticated_at: new Date(),
            },
          ],
        };
      }
      if (sql.includes('UPDATE public.user_sessions') && sql.includes('revoked_at = now()')) {
        return { rows: [{ id: recentReauthMfaSession.sessionId }] };
      }
      if (sql.includes('UPDATE public.user_sessions') && sql.includes('csrf_token_hash = $2')) {
        return { rows: [] };
      }
      if (sql.includes('public.audit_append')) {
        if (typeof values?.[2] === 'string') {
          emittedAuditActions.push(values[2]);
        }
        return { rows: [buildMockAuditRow(values)] };
      }
      return { rows: [] };
    };

    mock.method(pool, 'query', mfaMockQuery);
    mock.method(pool, 'connect', async () => {
      return {
        query: mfaMockQuery,
        release() {},
      };
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      sessionLoader: async (tokenHash) => {
        if (tokenHash === hashOpaqueToken('stale-reauth-session')) {
          return staleReauthSession;
        }
        if (tokenHash === hashOpaqueToken('recent-pw-session')) {
          return recentReauthPasswordSession;
        }
        if (tokenHash === hashOpaqueToken('recent-mfa-session')) {
          return recentReauthMfaSession;
        }
        return null;
      },
    });

    await withServer(app, async (baseUrl) => {
      // Login returns MFA_REQUIRED + challenge cookie + csrfToken, NOT full session
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          email: 'mfa@hadeer.example',
          password: 'StrongPassword123!',
        }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = (await loginRes.json()) as {
        status: string;
        csrfToken: string;
        expiresAt: string;
      };
      assert.equal(loginJson.status, 'MFA_REQUIRED');
      const setCookies = loginRes.headers.getSetCookie();
      const challengeCookie = setCookies.find((c) => c.startsWith(`${MFA_CHALLENGE_COOKIE_NAME}=`));
      const csrfCookie = setCookies.find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`));
      assert.ok(challengeCookie);
      assert.ok(csrfCookie);
      assert.equal(setCookies.filter((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`)).length, 1);

      const rawChallengeValue = challengeCookie.split(';')[0]!;
      const rawCsrfCookieValue = csrfCookie.split(';')[0]!;

      // Invalid MFA challenge CSRF token rejected with 403
      const badMfaCsrf = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${rawChallengeValue}; ${rawCsrfCookieValue}`,
          'x-csrf-token': `${'e'.repeat(64)}.${Date.now() + 60_000}`,
        },
        body: JSON.stringify({ code: generateTotpCode(totpSecret) }),
      });
      assert.equal(badMfaCsrf.status, 403);

      // Valid MFA challenge -> issues real mfa session cookie & emits auth.login.succeeded
      const validTotp = generateTotpCode(totpSecret);
      const mfaRes = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${rawChallengeValue}; ${rawCsrfCookieValue}`,
          'x-csrf-token': loginJson.csrfToken,
        },
        body: JSON.stringify({ code: validTotp }),
      });
      assert.equal(mfaRes.status, 200);
      const mfaJson = (await mfaRes.json()) as {
        status: string;
        principal: { authenticationLevel: string };
      };
      assert.equal(mfaJson.status, 'AUTHENTICATED');
      assert.equal(mfaJson.principal.authenticationLevel, 'mfa');
      assert.ok(emittedAuditActions.includes(AUTH_AUDIT_EVENTS.LOGIN_SUCCEEDED));

      // Stale (>5m) reauthenticatedAt rejected (403 REAUTHENTICATION_REQUIRED) for enroll/activate/disable
      const staleEnroll = await fetch(`${baseUrl}/api/v1/auth/totp/enroll`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=stale-reauth-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
      });
      assert.equal(staleEnroll.status, 403);
      assert.equal(
        ((await staleEnroll.json()) as { error: { code: string } }).error.code,
        'REAUTHENTICATION_REQUIRED'
      );

      const staleActivate = await fetch(`${baseUrl}/api/v1/auth/totp/activate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=stale-reauth-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: '123456' }),
      });
      assert.equal(staleActivate.status, 403);
      assert.equal(
        ((await staleActivate.json()) as { error: { code: string } }).error.code,
        'REAUTHENTICATION_REQUIRED'
      );

      const staleDisable = await fetch(`${baseUrl}/api/v1/auth/totp/disable`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=stale-reauth-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: '123456' }),
      });
      assert.equal(staleDisable.status, 403);
      assert.equal(
        ((await staleDisable.json()) as { error: { code: string } }).error.code,
        'REAUTHENTICATION_REQUIRED'
      );

      // Reauthenticate rotates session and emits auth.session.revoked
      const reauthRes = await fetch(`${baseUrl}/api/v1/auth/reauthenticate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({
          password: 'StrongPassword123!',
          code: generateTotpCode(totpSecret, Date.now() + 30_000),
        }),
      });
      assert.equal(reauthRes.status, 200);
      assert.ok(emittedAuditActions.includes(AUTH_AUDIT_EVENTS.SESSION_REVOKED));

      // Clear active TOTP so enrollment tests run against an unenrolled user
      userTotpSecretEncrypted = null;
      lastVerifiedStep = null;

      // Concurrent enrollment lock busy -> 409 TOTP_ENROLLMENT_CONFLICT with zero secret disclosure
      enrollmentLockBusy = true;
      const busyEnroll = await fetch(`${baseUrl}/api/v1/auth/totp/enroll`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
      });
      assert.equal(busyEnroll.status, 409);
      const busyBody = await busyEnroll.text();
      assert.equal(busyBody.includes('otpauth://'), false);
      assert.equal(busyBody.includes('manualEntryKey'), false);
      enrollmentLockBusy = false;

      // Enrollment returns one-time { provisioningUri, manualEntryKey } with Cache-Control: no-store
      const enrollRes1 = await fetch(`${baseUrl}/api/v1/auth/totp/enroll`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
      });
      assert.equal(enrollRes1.status, 200);
      assert.equal(enrollRes1.headers.get('cache-control'), 'no-store');
      const enroll1 = (await enrollRes1.json()) as {
        status: string;
        expiresAt: string;
        provisioningUri: string;
        manualEntryKey: string;
      };
      assert.equal(enroll1.status, 'PENDING_VERIFICATION');
      assert.ok(enroll1.provisioningUri.startsWith('otpauth://totp/'));
      assert.ok(enroll1.manualEntryKey.length >= 16);

      // Re-initiating enrollment invalidates first pending secret and returns a new distinct secret
      const enrollRes2 = await fetch(`${baseUrl}/api/v1/auth/totp/enroll`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
      });
      assert.equal(enrollRes2.status, 200);
      const enroll2 = (await enrollRes2.json()) as {
        provisioningUri: string;
        manualEntryKey: string;
      };
      assert.notEqual(enroll2.manualEntryKey, enroll1.manualEntryKey);

      // Invalid TOTP activation code -> 401 without mislabeling auth.login.failed
      const auditCountBeforeTotpFail = emittedAuditActions.filter(
        (a) => a === AUTH_AUDIT_EVENTS.LOGIN_FAILED
      ).length;
      const badActivate = await fetch(`${baseUrl}/api/v1/auth/totp/activate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({
          code: generateTotpCode(enroll2.manualEntryKey, Date.now() + 90_000),
        }),
      });
      assert.equal(badActivate.status, 401);
      assert.equal(
        emittedAuditActions.filter((a) => a === AUTH_AUDIT_EVENTS.LOGIN_FAILED).length,
        auditCountBeforeTotpFail
      );

      // Expired pending enrollment -> 400 TOTP_ENROLLMENT_MISSING
      const savedExpiresAt = storedPendingExpiresAt;
      storedPendingExpiresAt = new Date(Date.now() - 1000);
      const expiredActivate = await fetch(`${baseUrl}/api/v1/auth/totp/activate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: generateTotpCode(enroll2.manualEntryKey) }),
      });
      assert.equal(expiredActivate.status, 400);
      assert.equal(
        ((await expiredActivate.json()) as { error: { code: string } }).error.code,
        'TOTP_ENROLLMENT_MISSING'
      );
      storedPendingExpiresAt = savedExpiresAt;

      // Activating with valid secret2 succeeds & emits auth.totp.enabled
      const newCode = generateTotpCode(enroll2.manualEntryKey);
      const activateOk = await fetch(`${baseUrl}/api/v1/auth/totp/activate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: newCode }),
      });
      assert.equal(activateOk.status, 200);
      assert.ok(emittedAuditActions.includes(AUTH_AUDIT_EVENTS.TOTP_ENABLED));

      // Password-only session cannot disable TOTP (403 MFA_REQUIRED)
      const pwDisable = await fetch(`${baseUrl}/api/v1/auth/totp/disable`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: newCode }),
      });
      assert.equal(pwDisable.status, 403);
      assert.equal(
        ((await pwDisable.json()) as { error: { code: string } }).error.code,
        'MFA_REQUIRED'
      );

      // Replaying `newCode` on disable fails (401) without emitting auth.login.failed; next step succeeds & emits auth.totp.disabled
      const replayDisable = await fetch(`${baseUrl}/api/v1/auth/totp/disable`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-mfa-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: newCode }),
      });
      assert.equal(replayDisable.status, 401);
      assert.equal(
        emittedAuditActions.filter((a) => a === AUTH_AUDIT_EVENTS.LOGIN_FAILED).length,
        auditCountBeforeTotpFail
      );

      const nextStepCode = generateTotpCode(enroll2.manualEntryKey, Date.now() + 30_000);
      const disableOk = await fetch(`${baseUrl}/api/v1/auth/totp/disable`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=recent-mfa-session; ${CSRF_COOKIE_NAME}=${csrfForSession.rawToken}`,
          'x-csrf-token': csrfForSession.rawToken,
        },
        body: JSON.stringify({ code: nextStepCode }),
      });
      assert.equal(disableOk.status, 200);
      assert.ok(emittedAuditActions.includes(AUTH_AUDIT_EVENTS.TOTP_DISABLED));

      // Session GET rejects expired CSRF token refresh when session is expired/revoked (401)
      const refreshExpiredRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: 'GET',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=recent-pw-session; ${CSRF_COOKIE_NAME}=expired`,
        },
      });
      assert.equal(refreshExpiredRes.status, 401);
    });
  });

  it('redacts x-csrf-token headers in HTTP logs', async () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });
    const testLogger = createLogger({ destination: sink });

    const app = express();
    app.use(createRequestLoggerMiddleware(testLogger));
    app.post('/probe', (_req, res) => res.status(200).json({ ok: true }));

    await withServer(app, async (baseUrl) => {
      await fetch(`${baseUrl}/probe`, {
        method: 'POST',
        headers: {
          'x-csrf-token': 'super-secret-csrf-nonce-do-not-log',
          authorization: 'Bearer super-secret-bearer',
        },
      });
    });

    const combinedLogs = chunks.join('\n');
    assert.equal(combinedLogs.includes('super-secret-csrf-nonce-do-not-log'), false);
    assert.equal(combinedLogs.includes('super-secret-bearer'), false);
  });
});
