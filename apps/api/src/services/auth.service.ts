/**
 * @file apps/api/src/services/auth.service.ts
 * Authentication business orchestration, non-blocking Argon2 settlement, key rotation, and audit attribution.
 */

import { appendAuditEvent, getPool } from '@hadeer/db';
import {
  AUTH_AUDIT_EVENTS,
  normalizeEmail,
  type AuthenticatedPrincipal,
  type AuthTotpEnrollResponse,
  type Capability,
} from '@hadeer/types';
import { resolveCapabilitiesForRoles } from '../auth/capabilities.js';
import {
  MFA_CHALLENGE_LIFETIME_SECONDS,
  SESSION_ABSOLUTE_LIFETIME_SECONDS,
} from '../auth/cookies.js';
import { AppError } from '../errors/app-error.js';
import { logger, serializeSafeError } from '../logger.js';
import { issueCsrfToken } from '../middleware/csrf.js';
import {
  activateTotpForUser,
  claimTotpStepIfUnreplayed,
  consumeMfaChallengeById,
  createMfaChallengeRecord,
  createSessionRecord,
  disableTotpForUser,
  findAuthUserByEmail,
  findAuthUserById,
  findMfaChallengeByTokenHash,
  findUserTotpState,
  resolveAuditActorType,
  revokeOtherActiveUserSessions,
  revokeSessionById,
  tryAcquireTotpEnrollmentLock,
  updateActiveTotpSecretEncrypted,
  updateSessionCsrfTokenHash,
  updateUserLastLoginAt,
  upsertPendingTotpEnrollment,
  type AuthUserRow,
} from '../repositories/auth.repository.js';
import {
  decryptTotpSecretWithKeyRing,
  encryptTotpSecret,
  type TotpKeyRing,
} from '../security/encryption.js';
import { passwordVerifier } from '../security/password.js';
import {
  executeIpPreCheckedRateLimitedWork,
  executeRateLimitedAuth,
  executeReservedRateLimitedWork,
  runWithArgon2Semaphore,
} from '../security/rate-limit.js';
import { generateOpaqueToken, hashOpaqueToken } from '../security/tokens.js';
import {
  buildTotpProvisioningUri,
  generateTotpSecretBase32,
  verifyTotpCode,
} from '../security/totp.js';
import { withTransaction, type TxClient } from '../transaction.js';

export interface RequestNetworkMetadata {
  readonly ipAddress: string;
  readonly userAgent: string | null;
}

export type LoginServiceResult =
  | {
      status: 'AUTHENTICATED';
      principal: AuthenticatedPrincipal;
      capabilities: readonly Capability[];
      rawSessionToken: string;
      csrfToken: string;
      totpEnabled: boolean;
    }
  | {
      status: 'MFA_REQUIRED';
      expiresAt: string;
      rawChallengeToken: string;
      csrfToken: string;
    }
  | {
      status: 'RATE_LIMITED';
      retryAfterSeconds: number;
    };

export type MfaVerifyServiceResult =
  | {
      status: 'AUTHENTICATED';
      principal: AuthenticatedPrincipal;
      capabilities: readonly Capability[];
      rawSessionToken: string;
      csrfToken: string;
      totpEnabled: boolean;
    }
  | {
      status: 'RATE_LIMITED';
      retryAfterSeconds: number;
    };

export type ReauthenticateServiceResult =
  | {
      status: 'AUTHENTICATED';
      principal: AuthenticatedPrincipal;
      capabilities: readonly Capability[];
      rawSessionToken: string;
      csrfToken: string;
      totpEnabled: boolean;
    }
  | {
      status: 'RATE_LIMITED';
      retryAfterSeconds: number;
    };

function buildPrincipalFromUser(
  user: AuthUserRow,
  sessionId: string,
  authenticatedAt: Date,
  authenticationLevel: 'password' | 'mfa'
): { principal: AuthenticatedPrincipal; capabilities: readonly Capability[] } {
  const principal: AuthenticatedPrincipal = {
    userId: user.id,
    sessionId,
    roles: user.roles,
    personId: user.personId,
    authenticatedAt: authenticatedAt.toISOString(),
    authenticationLevel,
  };
  const capabilities = resolveCapabilitiesForRoles(user.roles, user.isPlatformOwner);
  return { principal, capabilities };
}

async function establishAuthenticatedSessionInTx(
  tx: TxClient,
  user: AuthUserRow,
  authenticationLevel: 'password' | 'mfa',
  meta: RequestNetworkMetadata,
  options?: {
    isRecentlyReauthenticated?: boolean;
    emitLoginSucceededAudit?: boolean;
  }
): Promise<{
  principal: AuthenticatedPrincipal;
  capabilities: readonly Capability[];
  rawSessionToken: string;
  csrfToken: string;
}> {
  const rawSessionToken = generateOpaqueToken();
  const sessionTokenHash = hashOpaqueToken(rawSessionToken);
  const csrf = issueCsrfToken(SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000);

  const createdSession = await createSessionRecord(tx, {
    userId: user.id,
    tokenHash: sessionTokenHash,
    csrfTokenHash: csrf.tokenHash,
    authenticationLevel,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    isRecentlyReauthenticated: options?.isRecentlyReauthenticated,
  });

  await updateUserLastLoginAt(tx, user.id);

  const { principal, capabilities } = buildPrincipalFromUser(
    user,
    createdSession.id,
    createdSession.authenticatedAt,
    authenticationLevel
  );

  if (options?.emitLoginSucceededAudit !== false) {
    await appendAuditEvent(tx, {
      actorUserId: user.id,
      actorType: resolveAuditActorType(user),
      action: AUTH_AUDIT_EVENTS.LOGIN_SUCCEEDED,
      entityType: 'user_session',
      entityId: createdSession.id,
      payloadSnapshot: {
        authenticationLevel,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  return {
    principal,
    capabilities,
    rawSessionToken,
    csrfToken: csrf.rawToken,
  };
}

function logSafeTotpDecryptError(userId: string, err: unknown): void {
  logger.error(
    {
      err: serializeSafeError(err),
      userId,
    },
    'TOTP secret decryption failed across all configured keys'
  );
}

interface PasswordVerificationState {
  readonly user: AuthUserRow | null;
  readonly passwordVerified: boolean;
}

export async function loginWithPassword(
  rawEmail: string,
  password: string,
  meta: RequestNetworkMetadata
): Promise<LoginServiceResult> {
  let normalizedEmail: string;
  try {
    normalizedEmail = normalizeEmail(rawEmail);
  } catch {
    throw new AppError('VALIDATION_ERROR', 400, 'Invalid email format.');
  }

  const rateLimitedOutcome = await executeReservedRateLimitedWork<
    PasswordVerificationState,
    LoginServiceResult
  >({
    buckets: [
      { scope: 'login', normalizedIdentifier: normalizedEmail, sourceIp: meta.ipAddress },
      { scope: 'login_ip', normalizedIdentifier: '', sourceIp: meta.ipAddress },
    ],
    prepareInReservationTx: async (tx) => {
      const user = await findAuthUserByEmail(tx, normalizedEmail);
      return { user, passwordVerified: false };
    },
    afterReserve: async (prepared) => {
      const verified = await runWithArgon2Semaphore(async () => {
        if (!prepared.user || !prepared.user.passwordHash) {
          await passwordVerifier.runDummyPasswordVerification(password);
          return false;
        }
        return passwordVerifier.verifyPassword(password, prepared.user.passwordHash);
      });
      return {
        user: prepared.user,
        passwordVerified: verified,
      };
    },
    settleInTx: async (tx, state) => {
      if (!state.user || !state.user.passwordHash) {
        return {
          outcome: 'failure',
          errorCode: 'AUTHENTICATION_FAILED',
          statusCode: 401,
          errorMessage: 'Invalid email or password.',
          auditInput: {
            actorUserId: state.user?.id ?? null,
            actorType: resolveAuditActorType(state.user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: state.user ? 'user' : 'auth_login',
            entityId: state.user?.id ?? 'unknown',
            payloadSnapshot: {
              stage: 'password',
              reason: state.user ? 'password_not_configured' : 'unknown_account',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      const freshUser = (await findAuthUserById(tx, state.user.id)) ?? state.user;
      const isEligible = freshUser.accountStatus === 'ACTIVE';

      if (!state.passwordVerified || !isEligible) {
        return {
          outcome: 'failure',
          errorCode: 'AUTHENTICATION_FAILED',
          statusCode: 401,
          errorMessage: 'Invalid email or password.',
          auditInput: {
            actorUserId: freshUser.id,
            actorType: resolveAuditActorType(freshUser),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: 'user',
            entityId: freshUser.id,
            payloadSnapshot: {
              stage: 'password',
              reason: !state.passwordVerified ? 'invalid_password' : 'ineligible_account',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      if (freshUser.totpSecretEncrypted !== null) {
        const rawChallengeToken = generateOpaqueToken();
        const challengeTokenHash = hashOpaqueToken(rawChallengeToken);
        const csrf = issueCsrfToken(MFA_CHALLENGE_LIFETIME_SECONDS * 1000);

        const challenge = await createMfaChallengeRecord(tx, {
          userId: freshUser.id,
          tokenHash: challengeTokenHash,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        });

        return {
          outcome: 'success',
          data: {
            status: 'MFA_REQUIRED',
            expiresAt: challenge.expiresAt.toISOString(),
            rawChallengeToken,
            csrfToken: csrf.rawToken,
          },
        };
      }

      const established = await establishAuthenticatedSessionInTx(tx, freshUser, 'password', meta);
      return {
        outcome: 'success',
        data: {
          status: 'AUTHENTICATED',
          principal: established.principal,
          capabilities: established.capabilities,
          rawSessionToken: established.rawSessionToken,
          csrfToken: established.csrfToken,
          totpEnabled: false,
        },
      };
    },
  });

  if ('rateLimited' in rateLimitedOutcome) {
    return {
      status: 'RATE_LIMITED',
      retryAfterSeconds: rateLimitedOutcome.retryAfterSeconds,
    };
  }

  return rateLimitedOutcome.data;
}

export async function verifyMfaLoginChallenge(
  rawChallengeToken: string | undefined,
  code: string,
  totpKeyRing: TotpKeyRing,
  meta: RequestNetworkMetadata
): Promise<MfaVerifyServiceResult> {
  if (!rawChallengeToken || rawChallengeToken.trim().length === 0) {
    throw new AppError('MFA_CHALLENGE_INVALID', 401, 'Invalid or expired MFA challenge.');
  }

  const tokenHash = hashOpaqueToken(rawChallengeToken);

  const rateLimitedOutcome = await executeIpPreCheckedRateLimitedWork<
    undefined,
    MfaVerifyServiceResult
  >({
    preBucket: {
      scope: 'totp_ip',
      normalizedIdentifier: '',
      sourceIp: meta.ipAddress,
    },
    resolveSecondaryAndPrepareInTx: async (tx) => {
      const preLookup = await findMfaChallengeByTokenHash(tx, tokenHash, false);
      const rateLimitIdentifier = preLookup ? `user:${preLookup.userId}` : `challenge:${tokenHash}`;
      return {
        secondaryBucket: {
          scope: 'totp',
          normalizedIdentifier: rateLimitIdentifier,
          sourceIp: meta.ipAddress,
        },
        prepared: undefined,
      };
    },
    settleInTx: async (tx) => {
      const challenge = await findMfaChallengeByTokenHash(tx, tokenHash, true);
      if (
        !challenge ||
        challenge.consumedAt !== null ||
        challenge.expiresAt.getTime() <= Date.now()
      ) {
        const user = challenge ? await findAuthUserById(tx, challenge.userId) : null;
        return {
          outcome: 'failure',
          errorCode: 'MFA_CHALLENGE_INVALID',
          statusCode: 401,
          errorMessage: 'Invalid or expired MFA challenge.',
          auditInput: {
            actorUserId: user?.id ?? null,
            actorType: resolveAuditActorType(user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: challenge ? 'mfa_challenge' : 'auth_mfa',
            entityId: challenge?.id ?? 'unknown',
            payloadSnapshot: {
              stage: 'mfa_totp',
              reason: !challenge
                ? 'unknown_challenge'
                : challenge.consumedAt !== null
                  ? 'challenge_consumed'
                  : 'challenge_expired',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      const user = await findAuthUserById(tx, challenge.userId);
      if (!user || user.accountStatus !== 'ACTIVE' || !user.totpSecretEncrypted) {
        return {
          outcome: 'failure',
          errorCode: 'MFA_CHALLENGE_INVALID',
          statusCode: 401,
          errorMessage: 'Invalid or expired MFA challenge.',
          auditInput: {
            actorUserId: user?.id ?? null,
            actorType: resolveAuditActorType(user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: user ? 'user' : 'mfa_challenge',
            entityId: user?.id ?? challenge.id,
            payloadSnapshot: {
              stage: 'mfa_totp',
              reason: 'ineligible_or_unconfigured_user',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      let decrypted: { plaintext: string; usedPreviousKey: boolean };
      try {
        decrypted = decryptTotpSecretWithKeyRing(user.totpSecretEncrypted, totpKeyRing);
      } catch (err) {
        logSafeTotpDecryptError(user.id, err);
        return {
          outcome: 'failure',
          errorCode: 'MFA_UNAVAILABLE',
          statusCode: 503,
          errorMessage: 'Multi-factor authentication is temporarily unavailable.',
          recordFailedAttempt: false,
          auditInput: {
            actorUserId: user.id,
            actorType: resolveAuditActorType(user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: 'mfa_challenge',
            entityId: challenge.id,
            payloadSnapshot: {
              stage: 'mfa_totp',
              reason: 'totp_decrypt_failed',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      const matchedStep = verifyTotpCode(decrypted.plaintext, code);
      if (matchedStep === null) {
        return {
          outcome: 'failure',
          errorCode: 'INVALID_TOTP_CODE',
          statusCode: 401,
          errorMessage: 'Invalid authentication code.',
          auditInput: {
            actorUserId: user.id,
            actorType: resolveAuditActorType(user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: 'mfa_challenge',
            entityId: challenge.id,
            payloadSnapshot: {
              stage: 'mfa_totp',
              reason: 'invalid_totp_code',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      const claimed = await claimTotpStepIfUnreplayed(tx, user.id, matchedStep);
      if (!claimed) {
        return {
          outcome: 'failure',
          errorCode: 'INVALID_TOTP_CODE',
          statusCode: 401,
          errorMessage: 'Invalid authentication code.',
          auditInput: {
            actorUserId: user.id,
            actorType: resolveAuditActorType(user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: 'mfa_challenge',
            entityId: challenge.id,
            payloadSnapshot: {
              stage: 'mfa_totp',
              reason: 'totp_replay_rejected',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      const consumed = await consumeMfaChallengeById(tx, challenge.id);
      if (!consumed) {
        return {
          outcome: 'failure',
          errorCode: 'MFA_CHALLENGE_INVALID',
          statusCode: 401,
          errorMessage: 'Invalid or expired MFA challenge.',
          auditInput: {
            actorUserId: user.id,
            actorType: resolveAuditActorType(user),
            action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
            entityType: 'mfa_challenge',
            entityId: challenge.id,
            payloadSnapshot: {
              stage: 'mfa_totp',
              reason: 'challenge_consume_conflict',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
        };
      }

      if (decrypted.usedPreviousKey) {
        const reencrypted = encryptTotpSecret(decrypted.plaintext, totpKeyRing.currentKey);
        await updateActiveTotpSecretEncrypted(tx, user.id, reencrypted);
      }

      const established = await establishAuthenticatedSessionInTx(tx, user, 'mfa', meta);
      return {
        outcome: 'success',
        data: {
          status: 'AUTHENTICATED',
          principal: established.principal,
          capabilities: established.capabilities,
          rawSessionToken: established.rawSessionToken,
          csrfToken: established.csrfToken,
          totpEnabled: true,
        },
      };
    },
  });

  if ('rateLimited' in rateLimitedOutcome) {
    return {
      status: 'RATE_LIMITED',
      retryAfterSeconds: rateLimitedOutcome.retryAfterSeconds,
    };
  }

  return rateLimitedOutcome.data;
}

export async function enrollTotp(
  userId: string,
  totpKeyRing: TotpKeyRing
): Promise<AuthTotpEnrollResponse> {
  return withTransaction(async (tx) => {
    const lockAcquired = await tryAcquireTotpEnrollmentLock(tx, userId);
    if (!lockAcquired) {
      throw new AppError(
        'TOTP_ENROLLMENT_CONFLICT',
        409,
        'A two-factor authentication enrollment request is already in progress.'
      );
    }

    const user = await findAuthUserById(tx, userId);
    if (!user || user.accountStatus !== 'ACTIVE') {
      throw new AppError('UNAUTHORIZED', 401, 'Authentication is required.');
    }

    if (user.totpSecretEncrypted !== null) {
      throw new AppError(
        'TOTP_ALREADY_ENABLED',
        409,
        'Two-factor authentication is already active.'
      );
    }

    const secretBase32 = generateTotpSecretBase32();
    const pendingEncrypted = encryptTotpSecret(secretBase32, totpKeyRing.currentKey);
    const stored = await upsertPendingTotpEnrollment(tx, user.id, pendingEncrypted);
    const provisioningUri = buildTotpProvisioningUri({
      issuer: 'Hadeer Literary Platform',
      accountName: user.email,
      secretBase32,
    });

    return {
      status: 'PENDING_VERIFICATION',
      expiresAt: stored.expiresAt.toISOString(),
      provisioningUri,
      manualEntryKey: secretBase32,
    };
  });
}

export async function activateTotp(
  userId: string,
  currentSessionId: string,
  code: string,
  totpKeyRing: TotpKeyRing,
  meta: RequestNetworkMetadata
): Promise<{ totpEnabled: true } | { status: 'RATE_LIMITED'; retryAfterSeconds: number }> {
  const rateLimitedOutcome = await executeRateLimitedAuth<{ totpEnabled: true }>({
    scope: 'totp',
    normalizedIdentifier: `user:${userId}`,
    sourceIp: meta.ipAddress,
    attempt: async (tx) => {
      const user = await findAuthUserById(tx, userId);
      if (!user || user.accountStatus !== 'ACTIVE') {
        throw new AppError('UNAUTHORIZED', 401, 'Authentication is required.');
      }

      if (user.totpSecretEncrypted !== null) {
        throw new AppError(
          'TOTP_ALREADY_ENABLED',
          409,
          'Two-factor authentication is already active.'
        );
      }

      const state = await findUserTotpState(tx, user.id, true);
      if (
        !state?.pendingSecretEncrypted ||
        !state.pendingExpiresAt ||
        state.pendingExpiresAt.getTime() <= Date.now()
      ) {
        return {
          outcome: 'failure',
          errorCode: 'TOTP_ENROLLMENT_MISSING',
          statusCode: 400,
          errorMessage: 'No active pending TOTP enrollment exists.',
        };
      }

      let pendingSecret: string;
      try {
        pendingSecret = decryptTotpSecretWithKeyRing(
          state.pendingSecretEncrypted,
          totpKeyRing
        ).plaintext;
      } catch (err) {
        logSafeTotpDecryptError(user.id, err);
        return {
          outcome: 'failure',
          errorCode: 'MFA_UNAVAILABLE',
          statusCode: 503,
          errorMessage: 'Multi-factor authentication is temporarily unavailable.',
          recordFailedAttempt: false,
        };
      }

      const matchedStep = verifyTotpCode(pendingSecret, code);
      if (matchedStep === null) {
        return {
          outcome: 'failure',
          errorCode: 'INVALID_TOTP_CODE',
          statusCode: 401,
          errorMessage: 'Invalid authentication code.',
        };
      }

      if (state.lastVerifiedStep !== null && matchedStep <= state.lastVerifiedStep) {
        return {
          outcome: 'failure',
          errorCode: 'INVALID_TOTP_CODE',
          statusCode: 401,
          errorMessage: 'Invalid authentication code.',
        };
      }

      const activeEncrypted = encryptTotpSecret(pendingSecret, totpKeyRing.currentKey);
      await activateTotpForUser(tx, user.id, activeEncrypted, matchedStep);

      const actorType = resolveAuditActorType(user);
      await appendAuditEvent(tx, {
        actorUserId: user.id,
        actorType,
        action: AUTH_AUDIT_EVENTS.TOTP_ENABLED,
        entityType: 'user',
        entityId: user.id,
        payloadSnapshot: { method: 'totp' },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      const revokedSessionIds = await revokeOtherActiveUserSessions(tx, user.id, currentSessionId);
      for (const revokedSessionId of revokedSessionIds) {
        await appendAuditEvent(tx, {
          actorUserId: user.id,
          actorType,
          action: AUTH_AUDIT_EVENTS.SESSION_REVOKED,
          entityType: 'user_session',
          entityId: revokedSessionId,
          payloadSnapshot: {
            reason: 'totp_enabled',
          },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        });
      }

      return {
        outcome: 'success',
        data: { totpEnabled: true },
      };
    },
  });

  if ('rateLimited' in rateLimitedOutcome) {
    return {
      status: 'RATE_LIMITED',
      retryAfterSeconds: rateLimitedOutcome.retryAfterSeconds,
    };
  }

  return rateLimitedOutcome.data;
}

export async function disableTotp(
  userId: string,
  code: string,
  totpKeyRing: TotpKeyRing,
  meta: RequestNetworkMetadata
): Promise<{ totpEnabled: false } | { status: 'RATE_LIMITED'; retryAfterSeconds: number }> {
  const rateLimitedOutcome = await executeRateLimitedAuth<{ totpEnabled: false }>({
    scope: 'totp',
    normalizedIdentifier: `user:${userId}`,
    sourceIp: meta.ipAddress,
    attempt: async (tx) => {
      const user = await findAuthUserById(tx, userId);
      if (!user || user.accountStatus !== 'ACTIVE') {
        throw new AppError('UNAUTHORIZED', 401, 'Authentication is required.');
      }

      if (!user.totpSecretEncrypted) {
        throw new AppError('TOTP_NOT_ENABLED', 400, 'Two-factor authentication is not enabled.');
      }

      let activeSecret: string;
      try {
        activeSecret = decryptTotpSecretWithKeyRing(
          user.totpSecretEncrypted,
          totpKeyRing
        ).plaintext;
      } catch (err) {
        logSafeTotpDecryptError(user.id, err);
        return {
          outcome: 'failure',
          errorCode: 'MFA_UNAVAILABLE',
          statusCode: 503,
          errorMessage: 'Multi-factor authentication is temporarily unavailable.',
          recordFailedAttempt: false,
        };
      }

      const matchedStep = verifyTotpCode(activeSecret, code);
      if (matchedStep === null) {
        return {
          outcome: 'failure',
          errorCode: 'INVALID_TOTP_CODE',
          statusCode: 401,
          errorMessage: 'Invalid authentication code.',
        };
      }

      const claimed = await claimTotpStepIfUnreplayed(tx, user.id, matchedStep);
      if (!claimed) {
        return {
          outcome: 'failure',
          errorCode: 'INVALID_TOTP_CODE',
          statusCode: 401,
          errorMessage: 'Invalid authentication code.',
        };
      }

      await disableTotpForUser(tx, user.id);

      await appendAuditEvent(tx, {
        actorUserId: user.id,
        actorType: resolveAuditActorType(user),
        action: AUTH_AUDIT_EVENTS.TOTP_DISABLED,
        entityType: 'user',
        entityId: user.id,
        payloadSnapshot: { method: 'totp' },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      return {
        outcome: 'success',
        data: { totpEnabled: false },
      };
    },
  });

  if ('rateLimited' in rateLimitedOutcome) {
    return {
      status: 'RATE_LIMITED',
      retryAfterSeconds: rateLimitedOutcome.retryAfterSeconds,
    };
  }

  return rateLimitedOutcome.data;
}

export async function logoutSession(
  principal: AuthenticatedPrincipal | null,
  meta: RequestNetworkMetadata
): Promise<void> {
  if (!principal) {
    return;
  }

  await withTransaction(async (tx) => {
    const revoked = await revokeSessionById(tx, principal.sessionId);
    if (!revoked) {
      return;
    }

    const user = await findAuthUserById(tx, principal.userId);
    await appendAuditEvent(tx, {
      actorUserId: principal.userId,
      actorType: resolveAuditActorType(user),
      action: AUTH_AUDIT_EVENTS.SESSION_REVOKED,
      entityType: 'user_session',
      entityId: principal.sessionId,
      payloadSnapshot: {
        reason: 'logout',
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  });
}

export async function reauthenticateSession(
  principal: AuthenticatedPrincipal,
  password: string,
  code: string | undefined,
  totpKeyRing: TotpKeyRing,
  meta: RequestNetworkMetadata
): Promise<ReauthenticateServiceResult> {
  const rateLimitedOutcome = await executeReservedRateLimitedWork<
    PasswordVerificationState,
    ReauthenticateServiceResult
  >({
    buckets: [
      {
        scope: 'totp',
        normalizedIdentifier: `reauth:${principal.userId}`,
        sourceIp: meta.ipAddress,
      },
    ],
    prepareInReservationTx: async (tx) => {
      const user = await findAuthUserById(tx, principal.userId);
      return { user, passwordVerified: false };
    },
    afterReserve: async (prepared) => {
      const verified = await runWithArgon2Semaphore(async () => {
        if (!prepared.user || !prepared.user.passwordHash) {
          await passwordVerifier.runDummyPasswordVerification(password);
          return false;
        }
        return passwordVerifier.verifyPassword(password, prepared.user.passwordHash);
      });
      return {
        user: prepared.user,
        passwordVerified: verified,
      };
    },
    settleInTx: async (tx, state) => {
      const user = state.user ? ((await findAuthUserById(tx, state.user.id)) ?? state.user) : null;
      if (!user || user.accountStatus !== 'ACTIVE' || !user.passwordHash) {
        return {
          outcome: 'failure',
          errorCode: 'AUTHENTICATION_FAILED',
          statusCode: 401,
          errorMessage: 'Reauthentication failed.',
        };
      }

      if (!state.passwordVerified) {
        return {
          outcome: 'failure',
          errorCode: 'AUTHENTICATION_FAILED',
          statusCode: 401,
          errorMessage: 'Reauthentication failed.',
        };
      }

      let authenticationLevel: 'password' | 'mfa' = 'password';
      const totpEnabled = user.totpSecretEncrypted !== null;

      if (totpEnabled) {
        if (!code) {
          return {
            outcome: 'failure',
            errorCode: 'INVALID_TOTP_CODE',
            statusCode: 401,
            errorMessage: 'Two-factor code is required.',
          };
        }

        let decrypted: { plaintext: string; usedPreviousKey: boolean };
        try {
          decrypted = decryptTotpSecretWithKeyRing(user.totpSecretEncrypted!, totpKeyRing);
        } catch (err) {
          logSafeTotpDecryptError(user.id, err);
          return {
            outcome: 'failure',
            errorCode: 'MFA_UNAVAILABLE',
            statusCode: 503,
            errorMessage: 'Multi-factor authentication is temporarily unavailable.',
            recordFailedAttempt: false,
            auditInput: {
              actorUserId: user.id,
              actorType: resolveAuditActorType(user),
              action: AUTH_AUDIT_EVENTS.LOGIN_FAILED,
              entityType: 'user_session',
              entityId: principal.sessionId,
              payloadSnapshot: { stage: 'reauthentication', reason: 'totp_decrypt_failed' },
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
            },
          };
        }

        const matchedStep = verifyTotpCode(decrypted.plaintext, code);
        if (matchedStep === null || !(await claimTotpStepIfUnreplayed(tx, user.id, matchedStep))) {
          return {
            outcome: 'failure',
            errorCode: 'INVALID_TOTP_CODE',
            statusCode: 401,
            errorMessage: 'Invalid authentication code.',
          };
        }

        if (decrypted.usedPreviousKey) {
          const reencrypted = encryptTotpSecret(decrypted.plaintext, totpKeyRing.currentKey);
          await updateActiveTotpSecretEncrypted(tx, user.id, reencrypted);
        }

        authenticationLevel = 'mfa';
      }

      const revoked = await revokeSessionById(tx, principal.sessionId);
      if (!revoked) {
        throw new AppError('UNAUTHORIZED', 401, 'Session is already revoked or invalid.');
      }

      const established = await establishAuthenticatedSessionInTx(
        tx,
        user,
        authenticationLevel,
        meta,
        {
          isRecentlyReauthenticated: true,
          emitLoginSucceededAudit: false,
        }
      );

      await appendAuditEvent(tx, {
        actorUserId: user.id,
        actorType: resolveAuditActorType(user),
        action: AUTH_AUDIT_EVENTS.SESSION_REVOKED,
        entityType: 'user_session',
        entityId: principal.sessionId,
        payloadSnapshot: {
          reason: 'reauthentication_rotation',
          replacedBySessionId: established.principal.sessionId,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      return {
        outcome: 'success',
        data: {
          status: 'AUTHENTICATED',
          principal: established.principal,
          capabilities: established.capabilities,
          rawSessionToken: established.rawSessionToken,
          csrfToken: established.csrfToken,
          totpEnabled,
        },
      };
    },
  });

  if ('rateLimited' in rateLimitedOutcome) {
    return {
      status: 'RATE_LIMITED',
      retryAfterSeconds: rateLimitedOutcome.retryAfterSeconds,
    };
  }

  return rateLimitedOutcome.data;
}

export async function refreshSessionCsrfToken(sessionId: string): Promise<string> {
  const csrf = issueCsrfToken(SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000);
  const updated = await updateSessionCsrfTokenHash(getPool(), sessionId, csrf.tokenHash);
  if (!updated) {
    throw new AppError('UNAUTHORIZED', 401, 'Authentication is required.');
  }

  return csrf.rawToken;
}
