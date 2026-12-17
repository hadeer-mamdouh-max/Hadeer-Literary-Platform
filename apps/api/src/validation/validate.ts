/**
 * @file apps/api/src/validation/validate.ts
 * Reusable Express boundary validation middleware backed by Zod `safeParse`.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ZodType } from 'zod';
import { AppError } from '../errors/app-error.js';

export interface ValidationSchemas<
  TBody = unknown,
  TParams = unknown,
  TQuery = unknown,
> {
  body?: ZodType<TBody>;
  params?: ZodType<TParams>;
  query?: ZodType<TQuery>;
}

export interface ValidatedIssueSummary {
  target: 'body' | 'params' | 'query';
  path: string;
  message: string;
}

export interface ValidatedRequestData<
  TBody = unknown,
  TParams = unknown,
  TQuery = unknown,
> {
  body?: TBody;
  params?: TParams;
  query?: TQuery;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      validated?: ValidatedRequestData;
    }
  }
}

export function validateRequest<TBody = unknown, TParams = unknown, TQuery = unknown>(
  schemas: ValidationSchemas<TBody, TParams, TQuery>
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const issues: ValidatedIssueSummary[] = [];
    const validated: ValidatedRequestData<TBody, TParams, TQuery> = {};

    const targets: Array<{
      target: 'params' | 'query' | 'body';
      schema: ZodType | undefined;
      raw: unknown;
    }> = [
      { target: 'params', schema: schemas.params, raw: req.params },
      { target: 'query', schema: schemas.query, raw: req.query },
      { target: 'body', schema: schemas.body, raw: req.body },
    ];

    for (const entry of targets) {
      if (!entry.schema) {
        continue;
      }

      const result = entry.schema.safeParse(entry.raw);
      if (!result.success) {
        for (const issue of result.error.issues) {
          issues.push({
            target: entry.target,
            path: issue.path.map(String).join('.'),
            message: issue.message,
          });
        }
        continue;
      }

      if (entry.target === 'params') {
        validated.params = result.data as TParams;
        req.params = result.data as Request['params'];
      } else if (entry.target === 'query') {
        // Express 5 defines `req.query` as a getter-only property; expose validated query via `req.validated.query`.
        validated.query = result.data as TQuery;
      } else {
        validated.body = result.data as TBody;
        req.body = result.data;
      }
    }

    if (issues.length > 0) {
      next(new AppError('VALIDATION_ERROR', 400, 'Request validation failed.', { issues }));
      return;
    }

    req.validated = validated;
    next();
  };
}
