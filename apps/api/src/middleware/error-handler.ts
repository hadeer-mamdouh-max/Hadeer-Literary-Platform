/**
 * @file apps/api/src/middleware/error-handler.ts
 * Centralized Express error-handling middleware registered after all routes.
 */

import type { NextFunction, Request, Response } from 'express';
import type { ApiErrorResponse } from '@hadeer/types';
import { AppError } from '../errors/app-error.js';
import { logger, serializeSafeError } from '../logger.js';

interface ClientHttpError {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
}

const BODY_PARSER_ERROR_MAPPINGS: Record<
  string,
  { status: number; code: string; message: string }
> = {
  'entity.parse.failed': {
    status: 400,
    code: 'INVALID_JSON',
    message: 'Malformed JSON request body.',
  },
  'entity.too.large': {
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body is too large.',
  },
  'charset.unsupported': {
    status: 415,
    code: 'UNSUPPORTED_CHARSET',
    message: 'Unsupported request charset.',
  },
};

function getClientErrorStatus(err: unknown): { status: number; type?: string } | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }

  const candidate = err as ClientHttpError;
  const rawStatus =
    typeof candidate.status === 'number'
      ? candidate.status
      : typeof candidate.statusCode === 'number'
        ? candidate.statusCode
        : undefined;

  if (
    rawStatus === undefined ||
    !Number.isInteger(rawStatus) ||
    rawStatus < 400 ||
    rawStatus > 499
  ) {
    return null;
  }

  return {
    status: rawStatus,
    ...(typeof candidate.type === 'string' ? { type: candidate.type } : {}),
  };
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response<ApiErrorResponse>,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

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

  const clientError = getClientErrorStatus(err);
  if (clientError !== null) {
    const mapped =
      clientError.type !== undefined && Object.hasOwn(BODY_PARSER_ERROR_MAPPINGS, clientError.type)
        ? BODY_PARSER_ERROR_MAPPINGS[clientError.type]
        : undefined;

    if (mapped) {
      const payload: ApiErrorResponse = {
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      };
      res.status(mapped.status).json(payload);
      return;
    }

    const payload: ApiErrorResponse = {
      error: {
        code: 'INVALID_REQUEST',
        message: 'Invalid request.',
      },
    };
    res.status(clientError.status).json(payload);
    return;
  }

  const activeLogger = req.log ?? logger;
  activeLogger.error({ err: serializeSafeError(err) }, 'Unhandled internal server error');
  const payload: ApiErrorResponse = {
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred.',
    },
  };
  res.status(500).json(payload);
}
