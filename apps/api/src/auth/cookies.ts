/**
 * @file apps/api/src/auth/cookies.ts
 * Single source of truth for session/MFA lifetimes and cookie serialization helpers.
 */

import type { Response } from 'express';

export const SESSION_COOKIE_NAME = 'hadeer_session';
export const MFA_CHALLENGE_COOKIE_NAME = 'hadeer_mfa_challenge';
export const CSRF_COOKIE_NAME = 'hadeer_csrf';

export const SESSION_IDLE_TIMEOUT_SECONDS = 7200; // 2 hours
export const SESSION_ABSOLUTE_LIFETIME_SECONDS = 43200; // 12 hours
export const MFA_CHALLENGE_LIFETIME_SECONDS = 300; // 5 minutes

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

export function setSessionCookies(
  res: Response,
  rawSessionToken: string,
  rawCsrfToken: string,
  secureCookies: boolean
): void {
  res.cookie(SESSION_COOKIE_NAME, rawSessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
    maxAge: SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000,
  });

  res.cookie(CSRF_COOKIE_NAME, rawCsrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
    maxAge: SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000,
  });
}

export function setCsrfRefreshCookie(
  res: Response,
  rawCsrfToken: string,
  secureCookies: boolean
): void {
  res.cookie(CSRF_COOKIE_NAME, rawCsrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
    maxAge: SESSION_ABSOLUTE_LIFETIME_SECONDS * 1000,
  });
}

export function clearSessionCookieOnly(res: Response, secureCookies: boolean): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
  });
}

export function clearSessionCookies(res: Response, secureCookies: boolean): void {
  clearSessionCookieOnly(res, secureCookies);

  res.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
  });
}

export function setMfaChallengeCookies(
  res: Response,
  rawChallengeToken: string,
  rawCsrfToken: string,
  secureCookies: boolean
): void {
  res.cookie(MFA_CHALLENGE_COOKIE_NAME, rawChallengeToken, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
    maxAge: MFA_CHALLENGE_LIFETIME_SECONDS * 1000,
  });

  res.cookie(CSRF_COOKIE_NAME, rawCsrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
    maxAge: MFA_CHALLENGE_LIFETIME_SECONDS * 1000,
  });
}

export function clearMfaChallengeCookie(res: Response, secureCookies: boolean): void {
  res.clearCookie(MFA_CHALLENGE_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: secureCookies,
  });
}

export function clearAllAuthCookies(res: Response, secureCookies: boolean): void {
  clearSessionCookies(res, secureCookies);
  clearMfaChallengeCookie(res, secureCookies);
}
