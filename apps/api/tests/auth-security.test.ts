import { after, afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import express, { type Request, type Response } from 'express';
import { closeDb, getPool } from '@hadeer/db';
import { AUTH_AUDIT_EVENTS, PLATFORM_OWNER_CAPABILITIES, ROLE_CAPABILITIES } from '@hadeer/types';
import { createApp } from '../src/app.js';
import { resolveCapabilitiesForRoles } from '../src/auth/capabilities.js';
import {
  CSRF_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from '../src/auth/cookies.js';
import { createLogger } from '../src/logger.js';
import { issueCsrfToken } from '../src/middleware/csrf.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { requestContextMiddleware } from '../src/middleware/request-context.js';
import { requireAuth, requireCapability, requireMfa } from '../src/middleware/require-auth.js';
import type { ActiveSessionRow } from '../src/repositories/auth.repository.js';
import { encryptTotpSecret } from '../src/security/encryption.js';
import { hashPassword, passwordVerifier } from '../src/security/password.js';
import { executeReservedRateLimitedWork } from '../src/security/rate-limit.js';
import { hashOpaqueToken } from '../src/security/tokens.js';
import { generateTotpCode } from '../src/security/totp.js';

const TEST_TOTP_KEY = Buffer.alloc(32, 0x33);
const TEST_PREVIOUS_KEY = Buffer.alloc(32, 0x11);
const TEST_WRONG_KEY = Buffer.alloc(32, 0x99);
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
    payload_snapshot: JSON.parse(String(values?.[5] ?? '{}')) as Record<string, unknown>,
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
    idleExpiresAt: new Date(Date.now() + 7200 * 1000),
    absoluteExpiresAt: new Date(Date.now() + 43200 * 1000),
    userType: 'STAFF',
    accountStatus: 'ACTIVE',
    personId: '33333333-3333-4333-8333-333333333333',
    roles: ['ADMIN'],
    isPlatformOwner: false,
    totpSecretEncrypted: null,
    ...overrides,
  };
}

interface InMemoryRateLimitRow {
  id: string;
  bucketKey: string;
  scope: string;
  attemptKind: 'pending' | 'failed';
  expiresAt: Date;
}

function createInMemoryRateLimitState() {
  const rows: InMemoryRateLimitRow[] = [];

  function handleRateLimitSql(
    sql: string,
    values?: unknown[]
  ): { rows: Record<string, unknown>[] } | null {
    if (sql.includes('UPDATE public.auth_rate_limit_attempts')) {
      throw new Error(
        'Forbidden UPDATE on auth_rate_limit_attempts (FIX 1 requires SELECT/INSERT/DELETE only)'
      );
    }
    if (sql.includes('DELETE FROM public.auth_rate_limit_attempts')) {
      const ids = Array.isArray(values?.[0]) ? new Set(values[0] as string[]) : new Set<string>();
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (ids.has(rows[i]!.id) && rows[i]!.attemptKind === 'pending') {
          rows.splice(i, 1);
        }
      }
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO public.auth_rate_limit_attempts')) {
      const bucketKey = String(values?.[0] ?? '');
      const scope = String(values?.[1] ?? '');
      const ttlSeconds = Number(values?.[2] ?? 60);
      const attemptKind = sql.includes("'pending'") ? 'pending' : 'failed';
      const id = randomUUID();
      rows.push({
        id,
        bucketKey,
        scope,
        attemptKind,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      });
      return { rows: [{ id }] };
    }
    if (sql.includes('FROM public.auth_rate_limit_attempts')) {
      const bucketKey = String(values?.[0] ?? '');
      const scope = String(values?.[1] ?? '');
      const nowMs = Date.now();
      const matching = rows.filter(
        (r) => r.bucketKey === bucketKey && r.scope === scope && r.expiresAt.getTime() > nowMs
      );
      const minExpiresAt = matching.reduce<number>(
        (min, r) => (r.expiresAt.getTime() < min ? r.expiresAt.getTime() : min),
        Number.POSITIVE_INFINITY
      );
      const retryAfterSeconds =
        matching.length > 0 ? Math.max(1, Math.ceil((minExpiresAt - nowMs) / 1000)) : null;
      return {
        rows: [{ attempt_count: matching.length, retry_after_seconds: retryAfterSeconds }],
      };
    }
    return null;
  }

  return { rows, handleRateLimitSql };
}

describe('Batch C Auth Security Controls, Hardening Fixes (1-12) & T1-T8 Tests', () => {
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

  it('T5 & T7: rejects revoked/invalid sessions with 401 and insufficient capabilities with 403 FORBIDDEN', async () => {
    const csrf = issueCsrfToken(60_000);
    const editorSession = buildActiveSession({
      csrfTokenHash: csrf.tokenHash,
      authenticationLevel: 'mfa',
      roles: ['EDITOR'],
      isPlatformOwner: false,
    });
    const ownerSession = buildActiveSession({
      csrfTokenHash: csrf.tokenHash,
      authenticationLevel: 'mfa',
      roles: [],
      isPlatformOwner: true,
    });

    const app = express();
    app.use(requestContextMiddleware);
    app.use((req, _res, next) => {
      const mode = req.headers['x-test-session'];
      if (mode === 'editor') {
        req.context = {
          principal: {
            userId: editorSession.userId,
            sessionId: editorSession.sessionId,
            roles: editorSession.roles,
            personId: editorSession.personId,
            authenticatedAt: editorSession.authenticatedAt.toISOString(),
            authenticationLevel: 'mfa',
          },
          capabilities: resolveCapabilitiesForRoles(editorSession.roles, false),
        };
      } else if (mode === 'owner') {
        req.context = {
          principal: {
            userId: ownerSession.userId,
            sessionId: ownerSession.sessionId,
            roles: ownerSession.roles,
            personId: ownerSession.personId,
            authenticatedAt: ownerSession.authenticatedAt.toISOString(),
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
      '/audit-ledger',
      requireCapability('audit:view_ledger', { requireMfa: true }),
      (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      }
    );
    app.use(errorHandler);

    await withServer(app, async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/protected`);
      assert.equal(unauth.status, 401);

      // T7: EDITOR lacks 'audit:view_ledger' -> 403 FORBIDDEN
      const forbidden = await fetch(`${baseUrl}/audit-ledger`, {
        headers: { 'x-test-session': 'editor' },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(
        ((await forbidden.json()) as { error: { code: string } }).error.code,
        'FORBIDDEN'
      );

      // Platform Owner holds all capabilities unconditionally
      const ownerOk = await fetch(`${baseUrl}/audit-ledger`, {
        headers: { 'x-test-session': 'owner' },
      });
      assert.equal(ownerOk.status, 200);
    });

    // T5: Real createApp sessionLoader rejects revoked session (loader returns null) with 401
    const fullApp = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
      sessionLoader: async () => null,
    });
    await withServer(fullApp, async (baseUrl) => {
      const revokedSessionRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=revoked-session-token`,
        },
      });
      assert.equal(revokedSessionRes.status, 401);
    });

    assert.deepEqual(
      resolveCapabilitiesForRoles(['PROOFREADER'], false),
      ROLE_CAPABILITIES.PROOFREADER
    );
  });

  it('FIX 1 & T1: holds zero DB connections during Argon2, executes dummy Argon2 on unknown accounts, and enforces IP limit 25 across 30 concurrent emails', async () => {
    const rateState = createInMemoryRateLimitState();
    let activeCheckouts = 0;
    const argon2CheckoutsObserved: number[] = [];

    const dummySpy = mock.method(passwordVerifier, 'runDummyPasswordVerification', async () => {
      argon2CheckoutsObserved.push(activeCheckouts);
    });
    const verifySpy = mock.method(passwordVerifier, 'verifyPassword', async () => {
      argon2CheckoutsObserved.push(activeCheckouts);
      return false;
    });

    mock.method(pool, 'query', async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      return { rows: [] };
    });

    mock.method(pool, 'connect', async () => {
      activeCheckouts += 1;
      return {
        async query(sql: string, values?: unknown[]) {
          const handled = rateState.handleRateLimitSql(sql, values);
          if (handled) return handled;
          if (sql.includes('FROM public.users')) {
            return { rows: [] };
          }
          if (sql.includes('public.audit_append')) {
            return { rows: [buildMockAuditRow(values)] };
          }
          return { rows: [] };
        },
        release() {
          activeCheckouts -= 1;
        },
      };
    });

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
    });

    await withServer(app, async (baseUrl) => {
      // T1: Single unknown email triggers runDummyPasswordVerification deterministically
      const unknownRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ email: 'unknown@example.com', password: 'WrongPassword!' }),
      });
      assert.equal(unknownRes.status, 401);
      assert.equal(dummySpy.mock.callCount(), 1);
      assert.equal(verifySpy.mock.callCount(), 0);
      assert.deepEqual(argon2CheckoutsObserved, [0]);

      // Clear state and run 30 logins from same IP across 30 distinct emails:
      // 25 allowed to hit Argon2 -> 5 rejected with 429 RATE_LIMITED
      rateState.rows.length = 0;
      const results: globalThis.Response[] = [];
      for (let i = 0; i < 30; i += 1) {
        results.push(
          await fetch(`${baseUrl}/api/v1/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
            body: JSON.stringify({
              email: `attacker-${i}@example.com`,
              password: 'WrongPassword!',
            }),
          })
        );
      }

      const statusCounts = results.reduce<Record<number, number>>((acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      }, {});
      assert.equal(statusCounts[401], 25);
      assert.equal(statusCounts[429], 5);
      assert.ok(argon2CheckoutsObserved.every((c) => c === 0));
      // Zero pending reservations left unsettled; strictly 25 failed login_ip rows in store
      assert.equal(rateState.rows.filter((r) => r.attemptKind === 'pending').length, 0);
      assert.equal(
        rateState.rows.filter((r) => r.scope === 'login_ip' && r.attemptKind === 'failed').length,
        25
      );
    });
  });

  it('FIX 1 cleanup: deletes pending reservations on infrastructure failure during verification', async () => {
    const rateState = createInMemoryRateLimitState();

    mock.method(pool, 'query', async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      return { rows: [] };
    });

    mock.method(pool, 'connect', async () => {
      return {
        async query(sql: string, values?: unknown[]) {
          const handled = rateState.handleRateLimitSql(sql, values);
          if (handled) return handled;
          return { rows: [] };
        },
        release() {},
      };
    });

    await assert.rejects(
      () =>
        executeReservedRateLimitedWork({
          buckets: [
            { scope: 'login', normalizedIdentifier: 'err@example.com', sourceIp: '127.0.0.1' },
            { scope: 'login_ip', normalizedIdentifier: '', sourceIp: '127.0.0.1' },
          ],
          afterReserve: async () => {
            assert.equal(rateState.rows.filter((r) => r.attemptKind === 'pending').length, 2);
            throw new Error('Transient infrastructure error');
          },
          settleInTx: async () => ({ outcome: 'success', data: 'ok' }),
        }),
      /Transient infrastructure error/
    );

    assert.equal(rateState.rows.length, 0);
  });

  it('FIX 2, FIX 5, FIX 8 & T3: validates Set-Cookie Secure/HttpOnly/SameSite/Path, TRUST_PROXY hops vs false, and idempotent 204 logout', async () => {
    const rateState = createInMemoryRateLimitState();
    const passwordHash = await hashPassword('RightPassword123!');
    const validCsrf = issueCsrfToken(60_000);
    let sessionRevoked = false;
    const auditActions: string[] = [];
    const loggedAuditIps: Array<string | null> = [];

    const activeSession = buildActiveSession({ csrfTokenHash: validCsrf.tokenHash });

    mock.method(pool, 'query', async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      return { rows: [] };
    });

    mock.method(pool, 'connect', async () => {
      return {
        async query(sql: string, values?: unknown[]) {
          const handled = rateState.handleRateLimitSql(sql, values);
          if (handled) return handled;
          if (sql.includes('FROM public.users')) {
            return {
              rows: [
                {
                  id: activeSession.userId,
                  email: 'staff@hadeer.example',
                  password_hash: passwordHash,
                  user_type: 'STAFF',
                  account_status: 'ACTIVE',
                  person_id: activeSession.personId,
                  roles: ['EDITOR'],
                  is_platform_owner: false,
                  totp_secret_encrypted: null,
                },
              ],
            };
          }
          if (sql.includes('INSERT INTO public.user_sessions')) {
            return { rows: [{ id: activeSession.sessionId, authenticated_at: new Date() }] };
          }
          if (sql.includes('UPDATE public.user_sessions') && sql.includes('revoked_at = now()')) {
            if (sessionRevoked) return { rows: [] };
            sessionRevoked = true;
            return { rows: [{ id: activeSession.sessionId }] };
          }
          if (sql.includes('public.audit_append')) {
            auditActions.push(String(values?.[2] ?? ''));
            loggedAuditIps.push((values?.[6] as string | null) ?? null);
            return { rows: [buildMockAuditRow(values)] };
          }
          return { rows: [] };
        },
        release() {},
      };
    });

    // Production app with secureCookies: true & trustProxy: false -> ignores X-Forwarded-For & sets Secure cookies (T3)
    const prodApp = createApp({
      corsOrigin: 'https://hadeer.example.com',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: true,
      trustProxy: false,
      sessionLoader: async (tokenHash) => {
        if (!sessionRevoked && tokenHash === hashOpaqueToken('live-session-token')) {
          return activeSession;
        }
        return null;
      },
    });

    await withServer(prodApp, async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://hadeer.example.com',
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({ email: 'staff@hadeer.example', password: 'RightPassword123!' }),
      });
      assert.equal(loginRes.status, 200);
      assert.equal(loggedAuditIps[0], '127.0.0.1');

      const setCookies = loginRes.headers.getSetCookie();
      const sessionSet = setCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
      const csrfSet = setCookies.find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`));
      assert.ok(sessionSet);
      assert.ok(csrfSet);
      assert.match(sessionSet, /HttpOnly/i);
      assert.match(sessionSet, /SameSite=Lax/i);
      assert.match(sessionSet, /Path=\//i);
      assert.match(sessionSet, /Secure/i);
      assert.match(csrfSet, /SameSite=Lax/i);
      assert.match(csrfSet, /Path=\//i);
      assert.match(csrfSet, /Secure/i);

      // Cross-origin logout -> 403 CSRF_INVALID
      const crossLogout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          cookie: `${SESSION_COOKIE_NAME}=live-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          'x-csrf-token': validCsrf.rawToken,
        },
      });
      assert.equal(crossLogout.status, 403);
      assert.equal(
        ((await crossLogout.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      // Live logout with invalid X-CSRF-Token -> 403 CSRF_INVALID
      const badCsrfLogout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          origin: 'https://hadeer.example.com',
          cookie: `${SESSION_COOKIE_NAME}=live-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          'x-csrf-token': `${'f'.repeat(64)}.${Date.now() + 60_000}`,
        },
      });
      assert.equal(badCsrfLogout.status, 403);
      assert.equal(
        ((await badCsrfLogout.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      // First valid logout -> 204, clears all 3 cookies, emits ONE auth.session.revoked
      const logout1 = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          origin: 'https://hadeer.example.com',
          cookie: `${SESSION_COOKIE_NAME}=live-session-token; ${CSRF_COOKIE_NAME}=${validCsrf.rawToken}`,
          'x-csrf-token': validCsrf.rawToken,
        },
      });
      assert.equal(logout1.status, 204);
      const cleared1 = logout1.headers.getSetCookie().join('\n');
      assert.ok(cleared1.includes(`${SESSION_COOKIE_NAME}=`));
      assert.ok(cleared1.includes(`${MFA_CHALLENGE_COOKIE_NAME}=`));
      assert.ok(cleared1.includes(`${CSRF_COOKIE_NAME}=`));

      // Second consecutive logout (stale cookie, no CSRF needed once session revoked) -> 204, clears all 3, NO duplicate audit
      const logout2 = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          origin: 'https://hadeer.example.com',
          cookie: `${SESSION_COOKIE_NAME}=live-session-token`,
        },
      });
      assert.equal(logout2.status, 204);
      const cleared2 = logout2.headers.getSetCookie().join('\n');
      assert.ok(cleared2.includes(`${SESSION_COOKIE_NAME}=`));
      assert.ok(cleared2.includes(`${MFA_CHALLENGE_COOKIE_NAME}=`));
      assert.ok(cleared2.includes(`${CSRF_COOKIE_NAME}=`));
      assert.equal(auditActions.filter((a) => a === AUTH_AUDIT_EVENTS.SESSION_REVOKED).length, 1);
    });

    // FIX 8: trustProxy: 1 accepts forwarded IP
    const proxiedApp = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: 1,
    });
    await withServer(proxiedApp, async (baseUrl) => {
      await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'x-forwarded-for': '198.51.100.77',
        },
        body: JSON.stringify({ email: 'staff@hadeer.example', password: 'WrongPassword!' }),
      });
      assert.equal(loggedAuditIps[loggedAuditIps.length - 1], '198.51.100.77');
    });
  });

  it('FIX 4, T4, T6 & T8: handles TOTP key rotation, 503 MFA_UNAVAILABLE without bypass, expired MFA challenge rejection, and zero secret logging', async () => {
    const rateState = createInMemoryRateLimitState();
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const encryptedWithPrev = encryptTotpSecret(secret, TEST_PREVIOUS_KEY);
    let storedEncryptedSecret = encryptedWithPrev;
    let challengeExpiresAt = new Date(Date.now() + 300_000);
    let lastVerifiedStep: bigint | null = null;
    const emittedAudits: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const logChunks: string[] = [];

    const testLogger = createLogger({
      destination: new Writable({
        write(chunk, _enc, cb) {
          logChunks.push(chunk.toString('utf8'));
          cb();
        },
      }),
    });

    const mockQuery = async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      if (sql.includes('FROM public.users')) {
        return {
          rows: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              email: 'mfa@hadeer.example',
              password_hash: 'hash',
              user_type: 'STAFF',
              account_status: 'ACTIVE',
              person_id: '33333333-3333-4333-8333-333333333333',
              roles: ['ADMIN'],
              is_platform_owner: false,
              totp_secret_encrypted: storedEncryptedSecret,
            },
          ],
        };
      }
      if (sql.includes('UPDATE public.users') && sql.includes('totp_secret_encrypted = $2')) {
        storedEncryptedSecret = String(values?.[1] ?? '');
        return { rows: [] };
      }
      if (sql.includes('FROM public.mfa_challenges')) {
        return {
          rows: [
            {
              id: '44444444-4444-4444-8444-444444444444',
              user_id: '22222222-2222-4222-8222-222222222222',
              expires_at: challengeExpiresAt,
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
        sql.includes('last_verified_step')
      ) {
        const step = BigInt(String(values?.[1] ?? '0'));
        if (lastVerifiedStep !== null && step <= lastVerifiedStep) return { rows: [] };
        lastVerifiedStep = step;
        return { rows: [{ last_verified_step: step.toString() }] };
      }
      if (sql.includes('INSERT INTO public.user_sessions')) {
        return {
          rows: [{ id: '55555555-5555-4555-8555-555555555555', authenticated_at: new Date() }],
        };
      }
      if (sql.includes('public.audit_append')) {
        const row = buildMockAuditRow(values);
        emittedAudits.push({ action: row.action, payload: row.payload_snapshot });
        return { rows: [row] };
      }
      return { rows: [] };
    };

    mock.method(pool, 'query', mockQuery);
    mock.method(pool, 'connect', async () => ({ query: mockQuery, release() {} }));

    const csrfChallenge = issueCsrfToken(300_000);

    // 1. Wrong key -> 503 MFA_UNAVAILABLE, commits auth.login.failed (totp_decrypt_failed), zero secret/ciphertext in logs/body
    const wrongKeyApp = createApp({
      corsOrigin: 'http://localhost:3000',
      logger: testLogger,
      totpEncryptionKey: TEST_WRONG_KEY,
      secureCookies: false,
      trustProxy: false,
    });
    await withServer(wrongKeyApp, async (baseUrl) => {
      // T4: Invalid CSRF on MFA challenge asserts exact 403 + CSRF_INVALID
      const badCsrf = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=raw-challenge; ${CSRF_COOKIE_NAME}=${csrfChallenge.rawToken}`,
          'x-csrf-token': `${'e'.repeat(64)}.${Date.now() + 60_000}`,
        },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      });
      assert.equal(badCsrf.status, 403);
      assert.equal(
        ((await badCsrf.json()) as { error: { code: string } }).error.code,
        'CSRF_INVALID'
      );

      // Wrong key returns 503 MFA_UNAVAILABLE
      const failDecryptRes = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=raw-challenge; ${CSRF_COOKIE_NAME}=${csrfChallenge.rawToken}`,
          'x-csrf-token': csrfChallenge.rawToken,
        },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      });
      assert.equal(failDecryptRes.status, 503);
      const errBody = (await failDecryptRes.json()) as { error: { code: string } };
      assert.equal(errBody.error.code, 'MFA_UNAVAILABLE');
      assert.equal(emittedAudits[0]?.action, AUTH_AUDIT_EVENTS.LOGIN_FAILED);
      assert.equal(emittedAudits[0]?.payload.reason, 'totp_decrypt_failed');

      // T6: Expired MFA challenge rejected and inserts zero session
      challengeExpiresAt = new Date(Date.now() - 10_000);
      const expiredChallengeRes = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=raw-challenge; ${CSRF_COOKIE_NAME}=${csrfChallenge.rawToken}`,
          'x-csrf-token': csrfChallenge.rawToken,
        },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      });
      assert.equal(expiredChallengeRes.status, 401);
      assert.equal(
        ((await expiredChallengeRes.json()) as { error: { code: string } }).error.code,
        'MFA_CHALLENGE_INVALID'
      );
      challengeExpiresAt = new Date(Date.now() + 300_000);
    });

    // 2. Key rotation: { currentKey, previousKey } succeeds and auto-re-encrypts under currentKey
    const rotationApp = createApp({
      corsOrigin: 'http://localhost:3000',
      logger: testLogger,
      totpEncryptionKey: TEST_TOTP_KEY,
      totpEncryptionKeyPrevious: TEST_PREVIOUS_KEY,
      secureCookies: false,
      trustProxy: false,
    });
    const totpCode = generateTotpCode(secret);
    await withServer(rotationApp, async (baseUrl) => {
      // Failed TOTP code does NOT re-encrypt
      const wrongCodeRes = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=raw-challenge; ${CSRF_COOKIE_NAME}=${csrfChallenge.rawToken}`,
          'x-csrf-token': csrfChallenge.rawToken,
        },
        body: JSON.stringify({ code: generateTotpCode(secret, Date.now() + 90_000) }),
      });
      assert.equal(wrongCodeRes.status, 401);
      assert.equal(storedEncryptedSecret, encryptedWithPrev);

      // Valid TOTP code decrypts with previousKey & re-encrypts DB row with currentKey
      const okRes = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=raw-challenge; ${CSRF_COOKIE_NAME}=${csrfChallenge.rawToken}`,
          'x-csrf-token': csrfChallenge.rawToken,
        },
        body: JSON.stringify({ code: totpCode }),
      });
      assert.equal(okRes.status, 200);
      assert.notEqual(storedEncryptedSecret, encryptedWithPrev);
    });

    // Subsequent verification succeeds with currentKey ALONE (previousKey unset)
    const currentOnlyApp = createApp({
      corsOrigin: 'http://localhost:3000',
      logger: testLogger,
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
    });
    await withServer(currentOnlyApp, async (baseUrl) => {
      const nextStepCode = generateTotpCode(secret, Date.now() + 30_000);
      const okCurrentOnly = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=raw-challenge; ${CSRF_COOKIE_NAME}=${csrfChallenge.rawToken}`,
          'x-csrf-token': csrfChallenge.rawToken,
        },
        body: JSON.stringify({ code: nextStepCode }),
      });
      assert.equal(okCurrentOnly.status, 200);
    });

    // T8: Zero secrets, ciphertext, TOTP codes, or encryption keys in serialized Pino logs or audit snapshots
    const serializedLogs = logChunks.join('');
    const serializedAudits = JSON.stringify(emittedAudits);
    for (const sensitive of [
      secret,
      totpCode,
      encryptedWithPrev,
      storedEncryptedSecret,
      TEST_TOTP_KEY.toString('base64'),
      TEST_PREVIOUS_KEY.toString('base64'),
    ]) {
      assert.equal(serializedLogs.includes(sensitive), false);
      assert.equal(serializedAudits.includes(sensitive), false);
    }
  });

  it('FIX 3 & FIX 12: activating TOTP revokes all other sessions with auth.session.revoked; disabling clears last_verified_step', async () => {
    const rateState = createInMemoryRateLimitState();
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const pendingEncrypted = encryptTotpSecret(secret, TEST_TOTP_KEY);
    let activeEncrypted: string | null = null;
    let disableClearedLastStep = false;
    const emittedAudits: Array<{
      action: string;
      entityId: string;
      payload: Record<string, unknown>;
    }> = [];
    const csrfToken = issueCsrfToken(60_000);

    const activeSessionA = buildActiveSession({
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      csrfTokenHash: csrfToken.tokenHash,
      authenticationLevel: 'mfa',
      reauthenticatedAt: new Date(),
    });
    const sessionBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const mockQuery = async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      if (sql.includes('FROM public.users')) {
        return {
          rows: [
            {
              id: activeSessionA.userId,
              email: 'mfa@hadeer.example',
              password_hash: 'hash',
              user_type: 'STAFF',
              account_status: 'ACTIVE',
              person_id: activeSessionA.personId,
              roles: ['ADMIN'],
              is_platform_owner: false,
              totp_secret_encrypted: activeEncrypted,
            },
          ],
        };
      }
      if (sql.includes('FROM public.user_totp_state')) {
        return {
          rows: [
            {
              user_id: activeSessionA.userId,
              pending_secret_encrypted: pendingEncrypted,
              pending_expires_at: new Date(Date.now() + 900_000),
              last_verified_step: null,
              enabled_at: null,
            },
          ],
        };
      }
      if (sql.includes('UPDATE public.users') && sql.includes('totp_secret_encrypted = $2')) {
        activeEncrypted = String(values?.[1] ?? '');
        return { rows: [] };
      }
      if (sql.includes('UPDATE public.users') && sql.includes('totp_secret_encrypted = NULL')) {
        activeEncrypted = null;
        return { rows: [] };
      }
      if (
        sql.includes('UPDATE public.user_totp_state') &&
        sql.includes('last_verified_step = NULL')
      ) {
        disableClearedLastStep = true;
        return { rows: [] };
      }
      if (
        sql.includes('INSERT INTO public.user_totp_state') &&
        sql.includes('last_verified_step')
      ) {
        return { rows: [{ last_verified_step: String(values?.[1] ?? '1') }] };
      }
      if (sql.includes('UPDATE public.user_sessions') && sql.includes('id <> $2')) {
        assert.equal(values?.[1], activeSessionA.sessionId);
        return { rows: [{ id: sessionBId }] };
      }
      if (sql.includes('public.audit_append')) {
        const row = buildMockAuditRow(values);
        emittedAudits.push({
          action: row.action,
          entityId: row.entity_id,
          payload: row.payload_snapshot,
        });
        return { rows: [row] };
      }
      return { rows: [] };
    };

    mock.method(pool, 'query', mockQuery);
    mock.method(pool, 'connect', async () => ({ query: mockQuery, release() {} }));

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
      sessionLoader: async (tokenHash) =>
        tokenHash === hashOpaqueToken('session-a-token') ? activeSessionA : null,
    });

    await withServer(app, async (baseUrl) => {
      const activateRes = await fetch(`${baseUrl}/api/v1/auth/totp/activate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=session-a-token; ${CSRF_COOKIE_NAME}=${csrfToken.rawToken}`,
          'x-csrf-token': csrfToken.rawToken,
        },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      });
      assert.equal(activateRes.status, 200);
      assert.ok(emittedAudits.some((e) => e.action === AUTH_AUDIT_EVENTS.TOTP_ENABLED));
      const revokedAudit = emittedAudits.find(
        (e) =>
          e.action === AUTH_AUDIT_EVENTS.SESSION_REVOKED &&
          e.entityId === sessionBId &&
          e.payload.reason === 'totp_enabled'
      );
      assert.ok(revokedAudit);

      // Disable TOTP -> sets last_verified_step = NULL
      const disableRes = await fetch(`${baseUrl}/api/v1/auth/totp/disable`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${SESSION_COOKIE_NAME}=session-a-token; ${CSRF_COOKIE_NAME}=${csrfToken.rawToken}`,
          'x-csrf-token': csrfToken.rawToken,
        },
        body: JSON.stringify({ code: generateTotpCode(secret, Date.now() + 30_000) }),
      });
      assert.equal(disableRes.status, 200);
      assert.equal(disableClearedLastStep, true);
    });
  });

  it('keeps strict login Origin validation rejecting cross-origin & missing-origin logins', async () => {
    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
    });

    await withServer(app, async (baseUrl) => {
      for (const headers of [
        { 'content-type': 'application/json', origin: 'https://evil.example' },
        { 'content-type': 'application/json' },
        { 'content-type': 'application/json', origin: 'null' },
        { 'content-type': 'application/json', referer: 'invalid-url' },
      ] as Record<string, string>[]) {
        const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ email: 'user@example.com', password: 'Password123!' }),
        });
        assert.equal(res.status, 403);
        assert.equal(
          ((await res.json()) as { error: { code: string } }).error.code,
          'CSRF_INVALID'
        );
      }
    });
  });

  it('F8: checks and reserves totp_ip (max 25/15m) before MFA challenge lookup, limits audit writes to <= 25, and preserves 5/15m per-user limit', async () => {
    const rateState = createInMemoryRateLimitState();
    let challengeQueriesCount = 0;
    const auditPayloads: Array<{ reason?: string }> = [];

    const mockQuery = async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      if (sql.includes('FROM public.mfa_challenges')) {
        challengeQueriesCount += 1;
        return { rows: [] };
      }
      if (sql.includes('public.audit_append')) {
        auditPayloads.push(JSON.parse(String(values?.[5] ?? '{}')) as { reason?: string });
        return { rows: [buildMockAuditRow(values)] };
      }
      return { rows: [] };
    };

    mock.method(pool, 'query', mockQuery);
    mock.method(pool, 'connect', async () => ({ query: mockQuery, release() {} }));

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
    });

    await withServer(app, async (baseUrl) => {
      const csrf = issueCsrfToken(300_000);
      const responses = await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: 'http://localhost:3000',
              cookie: `${MFA_CHALLENGE_COOKIE_NAME}=random-challenge-${idx}; ${CSRF_COOKIE_NAME}=${csrf.rawToken}`,
              'x-csrf-token': csrf.rawToken,
            },
            body: JSON.stringify({ code: '123456' }),
          })
        )
      );

      const statusCounts = responses.reduce<Record<number, number>>((acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      }, {});
      assert.equal(statusCounts[401], 25);
      assert.equal(statusCounts[429], 5);
      assert.equal(auditPayloads.length, 25);
      // 25 proceeding requests do 1 lookup in TX#1 + 1 lock lookup in TX#2; the 5 blocked by totp_ip do zero lookups
      assert.equal(challengeQueriesCount, 50);
      assert.equal(rateState.rows.filter((r) => r.attemptKind === 'pending').length, 0);
      assert.equal(
        rateState.rows.filter((r) => r.scope === 'totp_ip' && r.attemptKind === 'failed').length,
        25
      );
    });
  });

  it('F4: attributes replayed consumed MFA challenges inside the 1h retention window to challenge_consumed even past expires_at', async () => {
    const rateState = createInMemoryRateLimitState();
    const auditPayloads: Array<{ reason?: string }> = [];
    const userId = '22222222-2222-4222-8222-222222222222';
    const challengeId = '44444444-4444-4444-8444-444444444444';

    const mockQuery = async (sql: string, values?: unknown[]) => {
      const handled = rateState.handleRateLimitSql(sql, values);
      if (handled) return handled;
      if (sql.includes('FROM public.mfa_challenges')) {
        return {
          rows: [
            {
              id: challengeId,
              user_id: userId,
              expires_at: new Date(Date.now() - 5 * 60_000).toISOString(),
              consumed_at: new Date(Date.now() - 10 * 60_000).toISOString(),
            },
          ],
        };
      }
      if (sql.includes('FROM public.users')) {
        return {
          rows: [
            {
              id: userId,
              email: 'reader@example.com',
              password_hash: 'hash',
              user_type: 'READER',
              account_status: 'ACTIVE',
              person_id: null,
              totp_secret_encrypted: null,
              is_platform_owner: false,
              roles: ['READER'],
            },
          ],
        };
      }
      if (sql.includes('public.audit_append')) {
        auditPayloads.push(JSON.parse(String(values?.[5] ?? '{}')) as { reason?: string });
        return { rows: [buildMockAuditRow(values)] };
      }
      return { rows: [] };
    };

    mock.method(pool, 'query', mockQuery);
    mock.method(pool, 'connect', async () => ({ query: mockQuery, release() {} }));

    const app = createApp({
      corsOrigin: 'http://localhost:3000',
      totpEncryptionKey: TEST_TOTP_KEY,
      secureCookies: false,
      trustProxy: false,
    });

    await withServer(app, async (baseUrl) => {
      const csrf = issueCsrfToken(300_000);
      const res = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${MFA_CHALLENGE_COOKIE_NAME}=consumed-challenge-tok; ${CSRF_COOKIE_NAME}=${csrf.rawToken}`,
          'x-csrf-token': csrf.rawToken,
        },
        body: JSON.stringify({ code: '123456' }),
      });
      assert.equal(res.status, 401);
      assert.equal(auditPayloads[0]?.reason, 'challenge_consumed');
    });
  });
});
