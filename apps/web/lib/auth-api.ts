/**
 * @file apps/web/lib/auth-api.ts
 * Thin credentialed API client for Batch C authentication flows.
 * Stores CSRF tokens strictly in React memory (never localStorage or sessionStorage).
 */

import type {
  ApiErrorResponse,
  AuthLoginResponse,
  AuthSessionResponse,
  AuthTotpEnrollResponse,
  AuthTotpStatusResponse,
} from '@hadeer/types';

export class AuthApiError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'AuthApiError';
    this.code = code;
    this.status = status;
  }
}

function resolveApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  const base = configured && configured.length > 0 ? configured : 'http://localhost:4000';
  return base.replace(/\/+$/, '');
}

async function requestJson<T>(
  path: string,
  options: {
    method: 'GET' | 'POST';
    body?: unknown;
    csrfToken?: string | null;
  }
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.csrfToken) {
    headers['X-CSRF-Token'] = options.csrfToken;
  }

  const response = await fetch(`${resolveApiBaseUrl()}${path}`, {
    method: options.method,
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    cache: 'no-store',
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const payload = (await response.json().catch(() => null)) as
    (T & Partial<ApiErrorResponse>) | null;

  if (!response.ok) {
    const errorCode = payload?.error?.code ?? 'REQUEST_FAILED';
    const errorMessage = payload?.error?.message ?? 'تعذّر إتمام الطلب.';
    throw new AuthApiError(errorCode, response.status, errorMessage);
  }

  if (!payload) {
    throw new AuthApiError('INVALID_RESPONSE', response.status, 'استجابة غير صالحة من الخادم.');
  }

  return payload as T;
}

export async function fetchSession(): Promise<AuthSessionResponse | null> {
  try {
    return await requestJson<AuthSessionResponse>('/api/v1/auth/session', {
      method: 'GET',
    });
  } catch (err) {
    if (err instanceof AuthApiError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

export function loginWithPasswordApi(email: string, password: string): Promise<AuthLoginResponse> {
  return requestJson<AuthLoginResponse>('/api/v1/auth/login', {
    method: 'POST',
    body: { email, password },
  });
}

export function verifyMfaChallengeApi(code: string, csrfToken: string): Promise<AuthLoginResponse> {
  return requestJson<AuthLoginResponse>('/api/v1/auth/mfa/verify', {
    method: 'POST',
    body: { code },
    csrfToken,
  });
}

export function enrollTotpApi(csrfToken: string): Promise<AuthTotpEnrollResponse> {
  return requestJson<AuthTotpEnrollResponse>('/api/v1/auth/totp/enroll', {
    method: 'POST',
    csrfToken,
  });
}

export function activateTotpApi(code: string, csrfToken: string): Promise<AuthTotpStatusResponse> {
  return requestJson<AuthTotpStatusResponse>('/api/v1/auth/totp/activate', {
    method: 'POST',
    body: { code },
    csrfToken,
  });
}

export function disableTotpApi(code: string, csrfToken: string): Promise<AuthTotpStatusResponse> {
  return requestJson<AuthTotpStatusResponse>('/api/v1/auth/totp/disable', {
    method: 'POST',
    body: { code },
    csrfToken,
  });
}

export function reauthenticateApi(
  password: string,
  code: string | undefined,
  csrfToken: string
): Promise<AuthLoginResponse> {
  return requestJson<AuthLoginResponse>('/api/v1/auth/reauthenticate', {
    method: 'POST',
    body: code ? { password, code } : { password },
    csrfToken,
  });
}

export function logoutApi(csrfToken: string): Promise<void> {
  return requestJson<void>('/api/v1/auth/logout', {
    method: 'POST',
    csrfToken,
  });
}
