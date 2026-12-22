/**
 * @file apps/api/src/middleware/require-auth.ts
 * Authorization guards for authenticated sessions, MFA authentication level, and server-side capabilities.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Capability } from '@hadeer/types';
import { AppError } from '../errors/app-error.js';

export const REAUTHENTICATION_MAX_AGE_MS = 5 * 60 * 1000;

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.context.principal) {
    next(new AppError('UNAUTHORIZED', 401, 'Authentication is required.'));
    return;
  }
  next();
}

export function requireMfa(req: Request, _res: Response, next: NextFunction): void {
  if (!req.context.principal) {
    next(new AppError('UNAUTHORIZED', 401, 'Authentication is required.'));
    return;
  }
  if (req.context.principal.authenticationLevel !== 'mfa') {
    next(new AppError('MFA_REQUIRED', 403, 'Multi-factor authentication is required.'));
    return;
  }
  next();
}

export function requireRecentReauth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.context.principal || !req.authSession) {
    next(new AppError('UNAUTHORIZED', 401, 'Authentication is required.'));
    return;
  }

  const reauthenticatedAt = req.authSession.reauthenticatedAt;
  if (
    !reauthenticatedAt ||
    Date.now() - reauthenticatedAt.getTime() > REAUTHENTICATION_MAX_AGE_MS
  ) {
    next(
      new AppError(
        'REAUTHENTICATION_REQUIRED',
        403,
        'Recent reauthentication within the last 5 minutes is required.'
      )
    );
    return;
  }

  next();
}

export function requireCapability(
  capability: Capability,
  options?: { requireMfa?: boolean }
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.context.principal) {
      next(new AppError('UNAUTHORIZED', 401, 'Authentication is required.'));
      return;
    }

    if (options?.requireMfa && req.context.principal.authenticationLevel !== 'mfa') {
      next(new AppError('MFA_REQUIRED', 403, 'Multi-factor authentication is required.'));
      return;
    }

    if (!req.context.capabilities.includes(capability)) {
      next(new AppError('FORBIDDEN', 403, 'Insufficient permissions.'));
      return;
    }

    next();
  };
}
