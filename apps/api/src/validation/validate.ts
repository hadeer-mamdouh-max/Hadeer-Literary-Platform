/**
 * @file apps/api/src/validation/validate.ts
 * Reusable Express boundary validation middleware backed by Zod `safeParse`.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ZodIssue, ZodType } from 'zod';
import { AppError } from '../errors/app-error.js';

export interface ValidationSchemas<TBody = unknown, TParams = unknown, TQuery = unknown> {
  body?: ZodType<TBody>;
  params?: ZodType<TParams>;
  query?: ZodType<TQuery>;
}

export interface ValidatedIssueSummary {
  target: 'body' | 'params' | 'query';
  path: string;
  message: string;
}

export interface ValidatedRequestData<TBody = unknown, TParams = unknown, TQuery = unknown> {
  body?: TBody;
  params?: TParams;
  query?: TQuery;
}

export interface TypedValidatedRequestData<
  TSchemas extends ValidationSchemas<unknown, unknown, unknown>,
> {
  body: TSchemas['body'] extends ZodType<infer TBody> ? TBody : undefined;
  params: TSchemas['params'] extends ZodType<infer TParams> ? TParams : undefined;
  query: TSchemas['query'] extends ZodType<infer TQuery> ? TQuery : undefined;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      validated?: ValidatedRequestData;
    }
  }
}

function collectIssues(
  target: 'params' | 'query' | 'body',
  zodIssues: readonly ZodIssue[],
  output: ValidatedIssueSummary[]
): void {
  for (const issue of zodIssues) {
    output.push({
      target,
      path: issue.path.map(String).join('.'),
      message: issue.message,
    });
  }
}

function isParamsRecord(value: unknown): value is Request['params'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  return Object.values(value).every((item) => typeof item === 'string');
}

export function validateRequest<TBody = unknown, TParams = unknown, TQuery = unknown>(
  schemas: ValidationSchemas<TBody, TParams, TQuery>
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const issues: ValidatedIssueSummary[] = [];
    const validated: ValidatedRequestData<TBody, TParams, TQuery> = {};

    if (schemas.params) {
      const result = schemas.params.safeParse(req.params);
      if (!result.success) {
        collectIssues('params', result.error.issues, issues);
      } else {
        validated.params = result.data;
        if (isParamsRecord(result.data)) {
          req.params = result.data;
        }
      }
    }

    if (schemas.query) {
      const result = schemas.query.safeParse(req.query);
      if (!result.success) {
        collectIssues('query', result.error.issues, issues);
      } else {
        // Express 5 defines `req.query` as a getter-only property; expose validated query via `req.validated.query`.
        validated.query = result.data;
      }
    }

    if (schemas.body) {
      const result = schemas.body.safeParse(req.body);
      if (!result.success) {
        collectIssues('body', result.error.issues, issues);
      } else {
        validated.body = result.data;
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

/**
 * Retrieves validated request data typed against the route's Zod schema bundle.
 * Runtime validation must already have succeeded via `validateRequest(schemas)`.
 */
export function getValidated<TSchemas extends ValidationSchemas<unknown, unknown, unknown>>(
  req: Request,
  _schemas: TSchemas
): TypedValidatedRequestData<TSchemas> {
  if (!req.validated) {
    throw new AppError('INTERNAL_SERVER_ERROR', 500, 'Validated request data is not initialized.');
  }

  return req.validated as TypedValidatedRequestData<TSchemas>;
}
