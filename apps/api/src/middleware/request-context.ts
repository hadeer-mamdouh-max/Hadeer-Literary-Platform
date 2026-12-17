/**
 * @file apps/api/src/middleware/request-context.ts
 * Per-request execution context middleware aligned with @hadeer/types capability definitions.
 */

import type { NextFunction, Request, Response } from 'express';
import type { Capability } from '@hadeer/types';

/**
 * Explicit per-request context passed from thin routes into domain services.
 * Pre-Phase-4 foundation keeps `principal` strictly `null` and `capabilities` empty
 * until authentication and authorization are implemented in Phase 4.
 */
export interface RequestContext {
  readonly principal: null;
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

export function requestContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  req.context = {
    principal: null,
    capabilities: [],
  };
  next();
}
