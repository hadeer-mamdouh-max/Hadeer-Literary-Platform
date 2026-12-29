/**
 * @file apps/api/src/repositories/auth.repository.ts
 * Parameterized PostgreSQL data-access helpers for authentication, sessions, TOTP, and MFA challenges.
 * Accepts explicit `TxClient` / `QueryExecutor` and never acquires connections or manages transactions.
 */

import { createHash } from 'node:crypto';
import type { QueryExecutor } from '@hadeer/db';
import type { AuditActorType } from '@hadeer/db';
import type { AuthenticationLevel, PlatformRole } from '@hadeer/types';
import {
  MFA_CHALLENGE_LIFETIME_SECONDS,
  SESSION_ABSOLUTE_LIFETIME_SECONDS,
  SESSION_IDLE_TIMEOUT_SECONDS,
} from '../auth/cookies.js';

export interface AuthUserRow {
  id: string;
  email: string;
  personId: string | null;
  userType: 'STAFF' | 'READER';
  accountStatus: 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  passwordHash: string | null;
  totpSecretEncrypted: string | null;
  isPlatformOwner: boolean;
  roles: PlatformRole[];
}

export interface ActiveSessionRow {
  sessionId: string;
  userId: string;
  csrfTokenHash: string;
  authenticationLevel: AuthenticationLevel;
  authenticatedAt: Date;
  reauthenticatedAt: Date | null;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  personId: string | null;
  userType: 'STAFF' | 'READER';
  accountStatus: 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  totpSecretEncrypted: string | null;
  isPlatformOwner: boolean;
  roles: PlatformRole[];
}

export interface MfaChallengeRow {
  id: string;
  userId: string;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface UserTotpStateRow {
  userId: string;
  pendingSecretEncrypted: string | null;
  pendingExpiresAt: Date | null;
  lastVerifiedStep: bigint | null;
  enabledAt: Date | null;
}

interface RawUserRecord extends Record<string, unknown> {
  id: string;
  email: string;
  person_id: string | null;
  user_type: 'STAFF' | 'READER';
  account_status: 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  password_hash: string | null;
  totp_secret_encrypted: string | null;
  is_platform_owner: boolean;
  roles: PlatformRole[] | null;
}

interface RawSessionRecord extends Record<string, unknown> {
  session_id: string;
  user_id: string;
  csrf_token_hash: string;
  authentication_level: AuthenticationLevel;
  authenticated_at: Date;
  reauthenticated_at: Date | null;
  idle_expires_at: Date;
  absolute_expires_at: Date;
  person_id: string | null;
  user_type: 'STAFF' | 'READER';
  account_status: 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  totp_secret_encrypted: string | null;
  is_platform_owner: boolean;
  roles: PlatformRole[] | null;
}

export function resolveAuditActorType(
  user: Pick<AuthUserRow, 'userType' | 'isPlatformOwner'> | null
): AuditActorType {
  if (!user) {
    return 'SYSTEM_INTERNAL';
  }
  if (user.isPlatformOwner) {
    return 'PLATFORM_OWNER';
  }
  return user.userType === 'STAFF' ? 'STAFF_USER' : 'READER_USER';
}

export async function findAuthUserByEmail(
  executor: QueryExecutor,
  normalizedEmail: string
): Promise<AuthUserRow | null> {
  const res = await executor.query<RawUserRecord>(
    `SELECT
       u.id,
       u.email,
       u.person_id,
       u.user_type,
       u.account_status,
       u.password_hash,
       u.totp_secret_encrypted,
       EXISTS (
         SELECT 1 FROM public.platform_owner po WHERE po.user_id = u.id
       ) AS is_platform_owner,
       COALESCE(
         (SELECT array_agg(ur.role_id ORDER BY ur.role_id)
          FROM public.user_roles ur
          WHERE ur.user_id = u.id),
         ARRAY[]::text[]
       ) AS roles
     FROM public.users u
     WHERE u.email = $1
     LIMIT 1`,
    [normalizedEmail]
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    email: row.email,
    personId: row.person_id,
    userType: row.user_type,
    accountStatus: row.account_status,
    passwordHash: row.password_hash,
    totpSecretEncrypted: row.totp_secret_encrypted,
    isPlatformOwner: row.is_platform_owner,
    roles: row.roles ?? [],
  };
}

export async function findAuthUserById(
  executor: QueryExecutor,
  userId: string
): Promise<AuthUserRow | null> {
  const res = await executor.query<RawUserRecord>(
    `SELECT
       u.id,
       u.email,
       u.person_id,
       u.user_type,
       u.account_status,
       u.password_hash,
       u.totp_secret_encrypted,
       EXISTS (
         SELECT 1 FROM public.platform_owner po WHERE po.user_id = u.id
       ) AS is_platform_owner,
       COALESCE(
         (SELECT array_agg(ur.role_id ORDER BY ur.role_id)
          FROM public.user_roles ur
          WHERE ur.user_id = u.id),
         ARRAY[]::text[]
       ) AS roles
     FROM public.users u
     WHERE u.id = $1
     LIMIT 1`,
    [userId]
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    email: row.email,
    personId: row.person_id,
    userType: row.user_type,
    accountStatus: row.account_status,
    passwordHash: row.password_hash,
    totpSecretEncrypted: row.totp_secret_encrypted,
    isPlatformOwner: row.is_platform_owner,
    roles: row.roles ?? [],
  };
}

export async function createSessionRecord(
  executor: QueryExecutor,
  input: {
    userId: string;
    tokenHash: string;
    csrfTokenHash: string;
    authenticationLevel: AuthenticationLevel;
    ipAddress: string | null;
    userAgent: string | null;
    isRecentlyReauthenticated?: boolean;
    idleTimeoutSeconds?: number;
    absoluteLifetimeSeconds?: number;
  }
): Promise<{ id: string; authenticatedAt: Date }> {
  const idleSeconds = input.idleTimeoutSeconds ?? SESSION_IDLE_TIMEOUT_SECONDS;
  const absoluteSeconds = input.absoluteLifetimeSeconds ?? SESSION_ABSOLUTE_LIFETIME_SECONDS;

  const res = await executor.query<{ id: string; authenticated_at: Date }>(
    `INSERT INTO public.user_sessions (
       user_id,
       token_hash,
       csrf_token_hash,
       authentication_level,
       created_at,
       authenticated_at,
       reauthenticated_at,
       last_seen_at,
       idle_expires_at,
       absolute_expires_at,
       ip_address,
       user_agent
     ) VALUES (
       $1,
       $2,
       $3,
       $4,
       now(),
       now(),
       CASE WHEN $7::boolean THEN now() ELSE NULL END,
       now(),
       now() + ($8::int * interval '1 second'),
       now() + ($9::int * interval '1 second'),
       $5::inet,
       $6
     )
     RETURNING id, authenticated_at`,
    [
      input.userId,
      input.tokenHash,
      input.csrfTokenHash,
      input.authenticationLevel,
      input.ipAddress,
      input.userAgent,
      Boolean(input.isRecentlyReauthenticated),
      idleSeconds,
      absoluteSeconds,
    ]
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to create user session record.');
  }

  return {
    id: row.id,
    authenticatedAt: row.authenticated_at,
  };
}

export async function touchAndLoadActiveSession(
  executor: QueryExecutor,
  tokenHash: string,
  idleTimeoutSeconds: number = SESSION_IDLE_TIMEOUT_SECONDS
): Promise<ActiveSessionRow | null> {
  const res = await executor.query<RawSessionRecord>(
    `WITH updated AS (
       UPDATE public.user_sessions
       SET
         last_seen_at = now(),
         idle_expires_at = LEAST(now() + ($2::int * interval '1 second'), absolute_expires_at)
       WHERE token_hash = $1
         AND revoked_at IS NULL
         AND idle_expires_at > now()
         AND absolute_expires_at > now()
       RETURNING
         id AS session_id,
         user_id,
         csrf_token_hash,
         authentication_level,
         authenticated_at,
         reauthenticated_at,
         idle_expires_at,
         absolute_expires_at
     )
     SELECT
       s.session_id,
       s.user_id,
       s.csrf_token_hash,
       s.authentication_level,
       s.authenticated_at,
       s.reauthenticated_at,
       s.idle_expires_at,
       s.absolute_expires_at,
       u.person_id,
       u.user_type,
       u.account_status,
       u.totp_secret_encrypted,
       EXISTS (
         SELECT 1 FROM public.platform_owner po WHERE po.user_id = u.id
       ) AS is_platform_owner,
       COALESCE(
         (SELECT array_agg(ur.role_id ORDER BY ur.role_id)
          FROM public.user_roles ur
          WHERE ur.user_id = u.id),
         ARRAY[]::text[]
       ) AS roles
     FROM updated s
     JOIN public.users u ON u.id = s.user_id
     LIMIT 1`,
    [tokenHash, idleTimeoutSeconds]
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    sessionId: row.session_id,
    userId: row.user_id,
    csrfTokenHash: row.csrf_token_hash,
    authenticationLevel: row.authentication_level,
    authenticatedAt: row.authenticated_at,
    reauthenticatedAt: row.reauthenticated_at,
    idleExpiresAt: row.idle_expires_at,
    absoluteExpiresAt: row.absolute_expires_at,
    personId: row.person_id,
    userType: row.user_type,
    accountStatus: row.account_status,
    totpSecretEncrypted: row.totp_secret_encrypted,
    isPlatformOwner: row.is_platform_owner,
    roles: row.roles ?? [],
  };
}

export async function updateSessionCsrfTokenHash(
  executor: QueryExecutor,
  sessionId: string,
  csrfTokenHash: string
): Promise<boolean> {
  const res = await executor.query<{ id: string }>(
    `UPDATE public.user_sessions
     SET csrf_token_hash = $2
     WHERE id = $1
       AND revoked_at IS NULL
       AND idle_expires_at > now()
       AND absolute_expires_at > now()
     RETURNING id`,
    [sessionId, csrfTokenHash]
  );
  return res.rows.length === 1;
}

export async function tryAcquireTotpEnrollmentLock(
  executor: QueryExecutor,
  userId: string
): Promise<boolean> {
  const digest = createHash('sha256').update(`totp_enroll:${userId}`, 'utf8').digest();
  const lockKey = digest.subarray(0, 8).readBigInt64BE(0);
  const res = await executor.query<{ acquired: boolean }>(
    'SELECT pg_catalog.pg_try_advisory_xact_lock($1::bigint) AS acquired',
    [lockKey.toString()]
  );
  return res.rows[0]?.acquired === true;
}

export async function revokeSessionById(
  executor: QueryExecutor,
  sessionId: string
): Promise<boolean> {
  const res = await executor.query<{ id: string }>(
    `UPDATE public.user_sessions
     SET revoked_at = now()
     WHERE id = $1
       AND revoked_at IS NULL
     RETURNING id`,
    [sessionId]
  );
  return res.rows.length === 1;
}

export async function revokeOtherActiveUserSessions(
  executor: QueryExecutor,
  userId: string,
  preservedSessionId: string
): Promise<string[]> {
  const res = await executor.query<{ id: string }>(
    `UPDATE public.user_sessions
     SET revoked_at = now()
     WHERE user_id = $1
       AND id <> $2
       AND revoked_at IS NULL
     RETURNING id`,
    [userId, preservedSessionId]
  );
  return res.rows.map((row) => row.id);
}

export async function updateActiveTotpSecretEncrypted(
  executor: QueryExecutor,
  userId: string,
  encryptedSecret: string
): Promise<void> {
  await executor.query(
    `UPDATE public.users
     SET totp_secret_encrypted = $2, updated_at = now()
     WHERE id = $1`,
    [userId, encryptedSecret]
  );
}

export async function updateUserLastLoginAt(
  executor: QueryExecutor,
  userId: string
): Promise<void> {
  await executor.query(
    `UPDATE public.users
     SET last_login_at = now(), updated_at = now()
     WHERE id = $1`,
    [userId]
  );
}

export async function createMfaChallengeRecord(
  executor: QueryExecutor,
  input: {
    userId: string;
    tokenHash: string;
    ipAddress: string | null;
    userAgent: string | null;
    challengeLifetimeSeconds?: number;
  }
): Promise<{ id: string; expiresAt: Date }> {
  const lifetimeSeconds = input.challengeLifetimeSeconds ?? MFA_CHALLENGE_LIFETIME_SECONDS;
  const res = await executor.query<{ id: string; expires_at: Date }>(
    `INSERT INTO public.mfa_challenges (
       user_id,
       token_hash,
       created_at,
       expires_at,
       ip_address,
       user_agent
     ) VALUES (
       $1,
       $2,
       now(),
       now() + ($5::int * interval '1 second'),
       $3::inet,
       $4
     )
     RETURNING id, expires_at`,
    [input.userId, input.tokenHash, input.ipAddress, input.userAgent, lifetimeSeconds]
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to create MFA challenge record.');
  }

  return {
    id: row.id,
    expiresAt: row.expires_at,
  };
}

export async function findMfaChallengeByTokenHash(
  executor: QueryExecutor,
  tokenHash: string,
  forUpdate: boolean = false
): Promise<MfaChallengeRow | null> {
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const res = await executor.query<{
    id: string;
    user_id: string;
    expires_at: Date;
    consumed_at: Date | null;
  }>(
    `SELECT id, user_id, expires_at, consumed_at
     FROM public.mfa_challenges
     WHERE token_hash = $1
     LIMIT 1${lockClause}`,
    [tokenHash]
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    userId: row.user_id,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
  };
}

export async function consumeMfaChallengeById(
  executor: QueryExecutor,
  challengeId: string
): Promise<boolean> {
  const res = await executor.query<{ id: string }>(
    `UPDATE public.mfa_challenges
     SET consumed_at = now()
     WHERE id = $1
       AND consumed_at IS NULL
       AND expires_at > now()
     RETURNING id`,
    [challengeId]
  );
  return res.rows.length === 1;
}

export async function upsertPendingTotpEnrollment(
  executor: QueryExecutor,
  userId: string,
  pendingSecretEncrypted: string
): Promise<{ expiresAt: Date }> {
  const res = await executor.query<{ pending_expires_at: Date }>(
    `INSERT INTO public.user_totp_state (
       user_id,
       pending_secret_encrypted,
       pending_expires_at,
       updated_at
     ) VALUES (
       $1,
       $2,
       now() + interval '15 minutes',
       now()
     )
     ON CONFLICT (user_id) DO UPDATE SET
       pending_secret_encrypted = EXCLUDED.pending_secret_encrypted,
       pending_expires_at = EXCLUDED.pending_expires_at,
       updated_at = now()
     RETURNING pending_expires_at`,
    [userId, pendingSecretEncrypted]
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to store pending TOTP enrollment.');
  }

  return { expiresAt: row.pending_expires_at };
}

export async function findUserTotpState(
  executor: QueryExecutor,
  userId: string,
  forUpdate: boolean = false
): Promise<UserTotpStateRow | null> {
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const res = await executor.query<{
    user_id: string;
    pending_secret_encrypted: string | null;
    pending_expires_at: Date | null;
    last_verified_step: string | number | bigint | null;
    enabled_at: Date | null;
  }>(
    `SELECT
       user_id,
       pending_secret_encrypted,
       pending_expires_at,
       last_verified_step,
       enabled_at
     FROM public.user_totp_state
     WHERE user_id = $1
     LIMIT 1${lockClause}`,
    [userId]
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    userId: row.user_id,
    pendingSecretEncrypted: row.pending_secret_encrypted,
    pendingExpiresAt: row.pending_expires_at,
    lastVerifiedStep: row.last_verified_step === null ? null : BigInt(row.last_verified_step),
    enabledAt: row.enabled_at,
  };
}

export async function activateTotpForUser(
  executor: QueryExecutor,
  userId: string,
  activeSecretEncrypted: string,
  verifiedStep: bigint
): Promise<void> {
  await executor.query(
    `UPDATE public.users
     SET totp_secret_encrypted = $2, updated_at = now()
     WHERE id = $1`,
    [userId, activeSecretEncrypted]
  );

  await executor.query(
    `INSERT INTO public.user_totp_state (
       user_id,
       pending_secret_encrypted,
       pending_expires_at,
       last_verified_step,
       enabled_at,
       updated_at
     ) VALUES ($1, NULL, NULL, $2::bigint, now(), now())
     ON CONFLICT (user_id) DO UPDATE SET
       pending_secret_encrypted = NULL,
       pending_expires_at = NULL,
       last_verified_step = EXCLUDED.last_verified_step,
       enabled_at = now(),
       updated_at = now()`,
    [userId, verifiedStep.toString()]
  );
}

/**
 * Concurrency-safe TOTP replay check: advances `last_verified_step` only if strictly greater than prior step.
 */
export async function claimTotpStepIfUnreplayed(
  executor: QueryExecutor,
  userId: string,
  step: bigint
): Promise<boolean> {
  const res = await executor.query<{ last_verified_step: string }>(
    `INSERT INTO public.user_totp_state (user_id, last_verified_step, updated_at)
     VALUES ($1, $2::bigint, now())
     ON CONFLICT (user_id) DO UPDATE SET
       last_verified_step = EXCLUDED.last_verified_step,
       updated_at = now()
     WHERE public.user_totp_state.last_verified_step IS NULL
        OR public.user_totp_state.last_verified_step < EXCLUDED.last_verified_step
     RETURNING last_verified_step`,
    [userId, step.toString()]
  );

  return res.rows.length === 1;
}

export async function disableTotpForUser(executor: QueryExecutor, userId: string): Promise<void> {
  await executor.query(
    `UPDATE public.users
     SET totp_secret_encrypted = NULL, updated_at = now()
     WHERE id = $1`,
    [userId]
  );

  await executor.query(
    `UPDATE public.user_totp_state
     SET pending_secret_encrypted = NULL,
         pending_expires_at = NULL,
         last_verified_step = NULL,
         enabled_at = NULL,
         updated_at = now()
     WHERE user_id = $1`,
    [userId]
  );
}

/**
 * Locks and returns a `public.users` auth record inside an open transaction (`FOR UPDATE`).
 */
export async function lockAuthUserById(
  executor: QueryExecutor,
  userId: string
): Promise<AuthUserRow | null> {
  const res = await executor.query<RawUserRecord>(
    `SELECT
       u.id,
       u.email,
       u.person_id,
       u.user_type,
       u.account_status,
       u.password_hash,
       u.totp_secret_encrypted,
       EXISTS (
         SELECT 1 FROM public.platform_owner po WHERE po.user_id = u.id
       ) AS is_platform_owner,
       COALESCE(
         (SELECT array_agg(ur.role_id ORDER BY ur.role_id)
          FROM public.user_roles ur
          WHERE ur.user_id = u.id),
         ARRAY[]::text[]
       ) AS roles
     FROM public.users u
     WHERE u.id = $1
     LIMIT 1
     FOR UPDATE`,
    [userId]
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    email: row.email,
    personId: row.person_id,
    userType: row.user_type,
    accountStatus: row.account_status,
    passwordHash: row.password_hash,
    totpSecretEncrypted: row.totp_secret_encrypted,
    isPlatformOwner: row.is_platform_owner,
    roles: row.roles ?? [],
  };
}

export async function updateUserPasswordHash(
  executor: QueryExecutor,
  userId: string,
  passwordHash: string
): Promise<void> {
  await executor.query(
    `UPDATE public.users
     SET password_hash = $2, updated_at = now()
     WHERE id = $1`,
    [userId, passwordHash]
  );
}

export async function revokeAllActiveUserSessions(
  executor: QueryExecutor,
  userId: string
): Promise<string[]> {
  const res = await executor.query<{ id: string }>(
    `UPDATE public.user_sessions
     SET revoked_at = now()
     WHERE user_id = $1
       AND revoked_at IS NULL
     RETURNING id`,
    [userId]
  );
  return res.rows.map((row) => row.id);
}

export async function consumePendingMfaChallengesForUser(
  executor: QueryExecutor,
  userId: string
): Promise<number> {
  const res = await executor.query<{ id: string }>(
    `UPDATE public.mfa_challenges
     SET consumed_at = now()
     WHERE user_id = $1
       AND consumed_at IS NULL
     RETURNING id`,
    [userId]
  );
  return res.rows.length;
}
