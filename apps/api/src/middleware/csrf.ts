/**
 * @file apps/api/src/middleware/csrf.ts
 * Server-side CSRF protection for cookie-authenticated and MFA-challenge state-changing requests.
 */

import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../errors/app-error.js';
import {
  CSRF_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  parseCookies,
} from '../auth/cookies.js';
import { constantTimeEqualHex, hashOpaqueToken } from '../security/tokens.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CSRF_TOKEN_RE = /^[0-9a-f]{64}\.(\d{13})$/;

function extractOriginFromHeader(
  originHeader: string | undefined,
  refererHeader: string | undefined
): string | null {
  if (originHeader !== undefined) {
    const trimmed = originHeader.trim();
    if (trimmed.length === 0) {
      return '__INVALID_ORIGIN__';
    }
    try {
      const parsed = new URL(trimmed);
      return parsed.origin === trimmed ? parsed.origin : '__INVALID_ORIGIN__';
    } catch {
      return '__INVALID_ORIGIN__';
    }
  }
  if (refererHeader && refererHeader.trim().length > 0) {
    try {
      return new URL(refererHeader.trim()).origin;
    } catch {
      return '__INVALID_ORIGIN__';
    }
  }
  return null;
}

/**
 * Generates an opaque CSPRNG CSRF token carrying an embedded expiry timestamp.
 * Server stores SHA-256 of the entire string so the timestamp cannot be forged.
 */
export function issueCsrfToken(ttlMs: number): { rawToken: string; tokenHash: string } {
  const nonceHex = randomBytes(32).toString('hex');
  const expiresAtMs = Date.now() + ttlMs;
  const rawToken = `${nonceHex}.${expiresAtMs}`;
  return {
    rawToken,
    tokenHash: hashOpaqueToken(rawToken),
  };
}

export function createCsrfProtectionMiddleware(allowedOrigin: string): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    // Strict Origin / Referer enforcement runs on ALL unsafe requests before any cookie-presence skip,
    // protecting cookie-less login as well as cookie-authenticated and MFA challenge endpoints.
    const rawOrigin = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    const rawReferer = Array.isArray(req.headers.referer)
      ? req.headers.referer[0]
      : req.headers.referer;
    const requestOrigin = extractOriginFromHeader(rawOrigin, rawReferer);
    if (requestOrigin === null || requestOrigin !== allowedOrigin) {
      next(new AppError('CSRF_INVALID', 403, 'Invalid or missing request origin.'));
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const hasSessionCookie = Boolean(cookies[SESSION_COOKIE_NAME]);
    const hasMfaChallengeCookie = Boolean(cookies[MFA_CHALLENGE_COOKIE_NAME]);
    const isAuthenticated = Boolean(req.context.principal && req.authSession);

    // Idempotent logout: Origin validation above still protects against cross-origin logout CSRF.
    // When no live session is active (already revoked, expired, or absent), skip session CSRF token
    // validation so repeated or stale-session logout succeeds idempotently (HTTP 204).
    if (!isAuthenticated && req.path === '/api/v1/auth/logout') {
      next();
      return;
    }

    if (!isAuthenticated && !hasSessionCookie && !hasMfaChallengeCookie) {
      next();
      return;
    }

    const headerTokenRaw = req.headers['x-csrf-token'];
    const headerToken = typeof headerTokenRaw === 'string' ? headerTokenRaw.trim() : '';

    if (headerToken.length === 0) {
      next(new AppError('CSRF_MISSING', 403, 'CSRF token is required.'));
      return;
    }

    const match = CSRF_TOKEN_RE.exec(headerToken);
    if (!match) {
      next(new AppError('CSRF_INVALID', 403, 'Invalid CSRF token.'));
      return;
    }

    const expiresAtMs = Number(match[1]);

    if (isAuthenticated && req.authSession) {
      const providedHash = hashOpaqueToken(headerToken);
      if (!constantTimeEqualHex(providedHash, req.authSession.csrfTokenHash)) {
        next(new AppError('CSRF_INVALID', 403, 'Invalid CSRF token.'));
        return;
      }

      if (!Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) {
        next(new AppError('CSRF_EXPIRED', 403, 'CSRF token has expired.'));
        return;
      }

      next();
      return;
    }

    // MFA challenge or cookie-present pre-session double-submit check:
    const cookieToken = cookies[CSRF_COOKIE_NAME]?.trim() ?? '';
    if (cookieToken.length === 0) {
      next(new AppError('CSRF_MISSING', 403, 'CSRF token is required.'));
      return;
    }

    if (!constantTimeEqualHex(hashOpaqueToken(headerToken), hashOpaqueToken(cookieToken))) {
      next(new AppError('CSRF_INVALID', 403, 'Invalid CSRF token.'));
      return;
    }

    if (!Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) {
      next(new AppError('CSRF_EXPIRED', 403, 'CSRF token has expired.'));
      return;
    }

    next();
  };
}
