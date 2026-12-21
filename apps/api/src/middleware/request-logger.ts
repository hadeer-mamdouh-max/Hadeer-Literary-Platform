/**
 * @file apps/api/src/middleware/request-logger.ts
 * Request-scoped HTTP correlation and structured logging middleware via `pino-http`.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';
import {
  extractSafePathname,
  logger,
  serializeSafeError,
  serializeSafeRequest,
  type Logger,
} from '../logger.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function getSafeRequestPathname(req: IncomingMessage): string {
  const candidate = req as IncomingMessage & { originalUrl?: unknown };
  const rawUrl =
    typeof candidate.originalUrl === 'string' && candidate.originalUrl.length > 0
      ? candidate.originalUrl
      : req.url;
  return extractSafePathname(rawUrl);
}

export function createRequestLoggerMiddleware(loggerInstance: Logger = logger): RequestHandler {
  const middleware = pinoHttp<IncomingMessage, ServerResponse>({
    logger: loggerInstance,
    serializers: {
      req: serializeSafeRequest,
      err: serializeSafeError,
    },
    genReqId(req, res) {
      const inbound = req.headers['x-request-id'];
      const id =
        typeof inbound === 'string' && REQUEST_ID_RE.test(inbound) ? inbound : randomUUID();
      res.setHeader('X-Request-ID', id);
      return id;
    },
    customProps(req) {
      return { reqId: req.id };
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) {
        return 'error';
      }
      if (res.statusCode >= 400) {
        return 'warn';
      }
      return 'info';
    },
    customSuccessMessage(req, res) {
      return `${req.method ?? 'UNKNOWN'} ${getSafeRequestPathname(req)} completed (${res.statusCode})`;
    },
    customErrorMessage(req, res) {
      return `${req.method ?? 'UNKNOWN'} ${getSafeRequestPathname(req)} failed with status ${res.statusCode}`;
    },
  });

  return middleware as unknown as RequestHandler;
}
