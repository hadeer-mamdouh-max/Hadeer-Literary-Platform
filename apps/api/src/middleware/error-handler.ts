/**
 * @file apps/api/src/middleware/error-handler.ts
 * Centralized Express error-handling middleware registered after all routes.
 */

import type { NextFunction, Request, Response } from 'express';
import type { ApiErrorResponse } from '@hadeer/types';
import { AppError } from '../errors/app-error.js';

interface BodyParserSyntaxError extends SyntaxError {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
  body?: unknown;
}

function isMalformedJsonError(err: unknown): err is BodyParserSyntaxError {
  if (!(err instanceof SyntaxError)) {
    return false;
  }

  const candidate = err as BodyParserSyntaxError;
  const hasBadRequestStatus = candidate.status === 400 || candidate.statusCode === 400;
  return hasBadRequestStatus && candidate.type === 'entity.parse.failed';
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response<ApiErrorResponse>,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    const payload: ApiErrorResponse = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
    res.status(err.statusCode).json(payload);
    return;
  }

  if (isMalformedJsonError(err)) {
    const payload: ApiErrorResponse = {
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body.',
      },
    };
    res.status(400).json(payload);
    return;
  }

  console.error('[API] Unhandled error:', err);
  const payload: ApiErrorResponse = {
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred.',
    },
  };
  res.status(500).json(payload);
}
