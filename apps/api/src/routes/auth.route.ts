/**
 * @file apps/api/src/routes/auth.route.ts
 * Thin Express routes for Batch C authentication, MFA, TOTP management, sessions, and logout.
 */

import { Router, type Request, type Response } from 'express';
import type {
  AuthLoginResponse,
  AuthSessionResponse,
  AuthStatusResponse,
  AuthTotpEnrollResponse,
  AuthTotpStatusResponse,
} from '@hadeer/types';
import {
  clearMfaChallengeCookie,
  clearSessionCookieOnly,
  clearSessionCookies,
  CSRF_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
  parseCookies,
  SESSION_ABSOLUTE_LIFETIME_SECONDS,
  setMfaChallengeCookies,
  setSessionCookies,
} from '../auth/cookies.js';
import { requireAuth, requireMfa, requireRecentReauth } from '../middleware/require-auth.js';
import {
  activateTotp,
  disableTotp,
  enrollTotp,
  loginWithPassword,
  logoutSession,
  reauthenticateSession,
  refreshSessionCsrfToken,
  verifyMfaLoginChallenge,
  type RequestNetworkMetadata,
} from '../services/auth.service.js';
import { constantTimeEqualHex, hashOpaqueToken } from '../security/tokens.js';
import { getValidated, validateRequest } from '../validation/validate.js';
import { loginSchema, reauthenticateSchema, totpCodeSchema } from '../validation/auth.schemas.js';
import { AppError } from '../errors/app-error.js';

function extractClientNetworkMetadata(req: Request): RequestNetworkMetadata {
  const rawIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
  const strippedZoneIp = rawIp.split('%')[0] || '127.0.0.1';
  const rawUserAgent = req.headers['user-agent'];
  const userAgent =
    typeof rawUserAgent === 'string' && rawUserAgent.length > 0 ? rawUserAgent : null;

  return {
    ipAddress: strippedZoneIp,
    userAgent,
  };
}

function throwRateLimited(res: Response, retryAfterSeconds: number): never {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  throw new AppError(
    'RATE_LIMITED',
    429,
    'Too many authentication attempts. Please try again later.'
  );
}

export function createAuthRouter(totpEncryptionKeyOrResolver: Buffer | (() => Buffer)): Router {
  const router = Router();
  const resolveTotpKey =
    typeof totpEncryptionKeyOrResolver === 'function'
      ? totpEncryptionKeyOrResolver
      : () => totpEncryptionKeyOrResolver;

  router.post(
    '/api/v1/auth/login',
    validateRequest(loginSchema),
    async (req: Request, res: Response<AuthLoginResponse>) => {
      const { body } = getValidated(req, loginSchema);
      const result = await loginWithPassword(
        body.email,
        body.password,
        extractClientNetworkMetadata(req)
      );

      if (result.status === 'RATE_LIMITED') {
        throwRateLimited(res, result.retryAfterSeconds);
      }

      if (result.status === 'MFA_REQUIRED') {
        clearSessionCookieOnly(res);
        setMfaChallengeCookies(res, result.rawChallengeToken, result.csrfToken);
        res.status(200).json({
          status: 'MFA_REQUIRED',
          expiresAt: result.expiresAt,
          csrfToken: result.csrfToken,
        });
        return;
      }

      clearMfaChallengeCookie(res);
      setSessionCookies(res, result.rawSessionToken, result.csrfToken);
      res.status(200).json({
        status: 'AUTHENTICATED',
        principal: result.principal,
        capabilities: result.capabilities,
        csrfToken: result.csrfToken,
        totpEnabled: result.totpEnabled,
      });
    }
  );

  router.post(
    '/api/v1/auth/mfa/verify',
    validateRequest(totpCodeSchema),
    async (req: Request, res: Response<AuthLoginResponse>) => {
      const { body } = getValidated(req, totpCodeSchema);
      const cookies = parseCookies(req.headers.cookie);
      const rawChallenge = cookies[MFA_CHALLENGE_COOKIE_NAME];

      const result = await verifyMfaLoginChallenge(
        rawChallenge,
        body.code,
        resolveTotpKey(),
        extractClientNetworkMetadata(req)
      );

      if (result.status === 'RATE_LIMITED') {
        throwRateLimited(res, result.retryAfterSeconds);
      }

      clearMfaChallengeCookie(res);
      setSessionCookies(res, result.rawSessionToken, result.csrfToken);
      res.status(200).json({
        status: 'AUTHENTICATED',
        principal: result.principal,
        capabilities: result.capabilities,
        csrfToken: result.csrfToken,
        totpEnabled: result.totpEnabled,
      });
    }
  );

  router.get(
    '/api/v1/auth/session',
    requireAuth,
    async (req: Request, res: Response<AuthSessionResponse>) => {
      const principal = req.context.principal!;
      const authSession = req.authSession!;

      const cookies = parseCookies(req.headers.cookie);
      const existingCsrf = cookies[CSRF_COOKIE_NAME]?.trim() ?? '';
      let csrfToken = existingCsrf;

      const csrfMatch = /^[0-9a-f]{64}\.(\d{13})$/.exec(existingCsrf);
      const existingValid =
        Boolean(csrfMatch) &&
        Number(csrfMatch![1]) > Date.now() &&
        constantTimeEqualHex(hashOpaqueToken(existingCsrf), authSession.csrfTokenHash);

      if (!existingValid) {
        csrfToken = await refreshSessionCsrfToken(principal.sessionId);
        res.cookie(CSRF_COOKIE_NAME, csrfToken, {
          httpOnly: false,
          sameSite: 'lax',
          path: '/',
          secure: process.env.NODE_ENV === 'production',
          maxAge: SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000,
        });
      }

      res.status(200).json({
        authenticated: true,
        principal,
        capabilities: req.context.capabilities,
        csrfToken,
        totpEnabled: authSession.totpEnabled,
      });
    }
  );

  router.post(
    '/api/v1/auth/totp/enroll',
    requireAuth,
    requireRecentReauth,
    async (req: Request, res: Response<AuthTotpEnrollResponse>) => {
      const principal = req.context.principal!;
      const enrollment = await enrollTotp(principal.userId, resolveTotpKey());
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.status(200).json(enrollment);
    }
  );

  router.post(
    '/api/v1/auth/totp/activate',
    requireAuth,
    requireRecentReauth,
    validateRequest(totpCodeSchema),
    async (req: Request, res: Response<AuthTotpStatusResponse>) => {
      const principal = req.context.principal!;
      const { body } = getValidated(req, totpCodeSchema);

      const result = await activateTotp(
        principal.userId,
        body.code,
        resolveTotpKey(),
        extractClientNetworkMetadata(req)
      );

      if ('status' in result && result.status === 'RATE_LIMITED') {
        throwRateLimited(res, result.retryAfterSeconds);
      }

      res.status(200).json({ totpEnabled: true });
    }
  );

  router.post(
    '/api/v1/auth/totp/disable',
    requireMfa,
    requireRecentReauth,
    validateRequest(totpCodeSchema),
    async (req: Request, res: Response<AuthTotpStatusResponse>) => {
      const principal = req.context.principal!;
      const { body } = getValidated(req, totpCodeSchema);

      const result = await disableTotp(
        principal.userId,
        body.code,
        resolveTotpKey(),
        extractClientNetworkMetadata(req)
      );

      if ('status' in result && result.status === 'RATE_LIMITED') {
        throwRateLimited(res, result.retryAfterSeconds);
      }

      res.status(200).json({ totpEnabled: false });
    }
  );

  router.post(
    '/api/v1/auth/reauthenticate',
    requireAuth,
    validateRequest(reauthenticateSchema),
    async (req: Request, res: Response<AuthLoginResponse>) => {
      const principal = req.context.principal!;
      const { body } = getValidated(req, reauthenticateSchema);

      const result = await reauthenticateSession(
        principal,
        body.password,
        body.code,
        resolveTotpKey(),
        extractClientNetworkMetadata(req)
      );

      if (result.status === 'RATE_LIMITED') {
        throwRateLimited(res, result.retryAfterSeconds);
      }

      setSessionCookies(res, result.rawSessionToken, result.csrfToken);
      res.status(200).json({
        status: 'AUTHENTICATED',
        principal: result.principal,
        capabilities: result.capabilities,
        csrfToken: result.csrfToken,
        totpEnabled: result.totpEnabled,
      });
    }
  );

  router.post(
    '/api/v1/auth/logout',
    requireAuth,
    async (req: Request, res: Response<AuthStatusResponse>) => {
      const principal = req.context.principal!;
      await logoutSession(principal, extractClientNetworkMetadata(req));
      clearSessionCookies(res);
      res.status(200).json({ status: 'ok' });
    }
  );

  return router;
}
