/**
 * @file apps/api/src/middleware/authenticate.ts
 * Validates server-side session cookies against PostgreSQL and populates `req.context`.
 */

import type { NextFunction, Request, Response } from 'express';
import { getPool } from '@hadeer/db';
import type { AuthenticatedPrincipal } from '@hadeer/types';
import { resolveCapabilitiesForRoles } from '../auth/capabilities.js';
import { parseCookies, SESSION_COOKIE_NAME } from '../auth/cookies.js';
import { hashOpaqueToken } from '../security/tokens.js';
import {
  touchAndLoadActiveSession,
  type ActiveSessionRow,
} from '../repositories/auth.repository.js';

export interface AuthSessionMetadata {
  readonly sessionId: string;
  readonly csrfTokenHash: string;
  readonly totpEnabled: boolean;
  readonly userType: 'STAFF' | 'READER';
  readonly isPlatformOwner: boolean;
  readonly reauthenticatedAt: Date | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      authSession?: AuthSessionMetadata;
    }
  }
}

export function buildAuthenticatedPrincipal(session: ActiveSessionRow): AuthenticatedPrincipal {
  return {
    userId: session.userId,
    sessionId: session.sessionId,
    roles: session.roles,
    personId: session.personId,
    authenticatedAt: session.authenticatedAt.toISOString(),
    authenticationLevel: session.authenticationLevel,
  };
}

export type SessionLoader = (tokenHash: string) => Promise<ActiveSessionRow | null>;

export function createAuthenticateMiddleware(customLoader?: SessionLoader) {
  const loadSession: SessionLoader =
    customLoader ?? ((tokenHash: string) => touchAndLoadActiveSession(getPool(), tokenHash));

  return (req: Request, _res: Response, next: NextFunction): void => {
    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME];

    if (!rawToken || rawToken.trim().length === 0) {
      req.context = { principal: null, capabilities: [] };
      req.authSession = undefined;
      next();
      return;
    }

    const tokenHash = hashOpaqueToken(rawToken);
    void loadSession(tokenHash)
      .then((session) => {
        if (!session || session.accountStatus !== 'ACTIVE') {
          req.context = { principal: null, capabilities: [] };
          req.authSession = undefined;
          next();
          return;
        }

        const principal = buildAuthenticatedPrincipal(session);
        const capabilities = resolveCapabilitiesForRoles(session.roles, session.isPlatformOwner);

        req.context = {
          principal,
          capabilities,
        };
        req.authSession = {
          sessionId: session.sessionId,
          csrfTokenHash: session.csrfTokenHash,
          totpEnabled: session.totpSecretEncrypted !== null,
          userType: session.userType,
          isPlatformOwner: session.isPlatformOwner,
          reauthenticatedAt: session.reauthenticatedAt,
        };
        next();
      })
      .catch(next);
  };
}
