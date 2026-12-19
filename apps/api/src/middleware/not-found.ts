/**
 * @file apps/api/src/middleware/not-found.ts
 * Catch-all 404 middleware returning standardized ApiErrorResponse for unmatched routes.
 */

import type { Request, Response } from 'express';
import type { ApiErrorResponse } from '@hadeer/types';

export function notFoundHandler(_req: Request, res: Response<ApiErrorResponse>): void {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Route not found.',
    },
  });
}
