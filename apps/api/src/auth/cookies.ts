/**
 * @file apps/api/src/auth/cookies.ts
 * Session, MFA challenge, and CSRF cookie serialization and parsing helpers (Batch C D2 & Phase 6).
 */

import type { Response } from 'express';

export const SESSION_COOKIE_NAME = 'hadeer_session';
export const MFA_CHALLENGE_COOKIE_NAME = 'hadeer_mfa_challenge';
export const CSRF_COOKIE_NAME = 'hadeer_csrf';

export const SESSION_IDLE_TIMEOUT_SECONDS = 30 * 60;
export const SESSION_ABSOLUTE_LIFETIME_SECONDS = 12 * 60 * 60;
export const MFA_CHALLENGE_LIFETIME_SECONDS = 5 * 60;

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }

  for (const segment of cookieHeader.split(';')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = segment.slice(0, eqIndex).trim();
    const rawValue = segment.slice(eqIndex + 1).trim();
    if (!name || Object.hasOwn(result, name)) {
      continue;
    }
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }

  return result;
}

function isProductionCookieSecure(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function setSessionCookies(
  res: Response,
  rawSessionToken: string,
  rawCsrfToken: string
): void {
  const secure = isProductionCookieSecure();

  res.cookie(SESSION_COOKIE_NAME, rawSessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
    maxAge: SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000,
  });

  res.cookie(CSRF_COOKIE_NAME, rawCsrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure,
    maxAge: SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000,
  });
}

export function clearSessionCookieOnly(res: Response): void {
  const secure = isProductionCookieSecure();

  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
  });
}

export function clearSessionCookies(res: Response): void {
  clearSessionCookieOnly(res);
  const secure = isProductionCookieSecure();

  res.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure,
  });
}

export function setMfaChallengeCookies(
  res: Response,
  rawChallengeToken: string,
  rawCsrfToken: string
): void {
  const secure = isProductionCookieSecure();

  res.cookie(MFA_CHALLENGE_COOKIE_NAME, rawChallengeToken, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
    maxAge: MFA_CHALLENGE_LIFETIME_SECONDS * 1000,
  });

  res.cookie(CSRF_COOKIE_NAME, rawCsrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure,
    maxAge: MFA_CHALLENGE_LIFETIME_SECONDS * 1000,
  });
}

export function clearMfaChallengeCookie(res: Response): void {
  const secure = isProductionCookieSecure();

  res.clearCookie(MFA_CHALLENGE_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
  });
}
