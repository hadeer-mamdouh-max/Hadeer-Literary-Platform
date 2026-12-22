/**
 * @file apps/api/src/middleware/request-context.ts
 * Per-request execution context middleware aligned with @hadeer/types capability definitions.
 */

import type { NextFunction, Request, Response } from 'express';
import type { AuthenticatedPrincipal, Capability } from '@hadeer/types';

/**
 * Explicit per-request context passed from thin routes into domain services.
 * Populated by authentication middleware when a live server-side session is validated;
 * unauthenticated requests strictly retain `principal: null` and `capabilities: []`.
 */
export interface RequestContext {
  readonly principal: AuthenticatedPrincipal | null;
  readonly capabilities: readonly Capability[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      context: RequestContext;
    }
  }
}

export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  req.context = {
    principal: null,
    capabilities: [],
  };
  next();
}
