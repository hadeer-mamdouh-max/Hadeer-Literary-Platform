/**
 * @file apps/api/src/logger.ts
 * Single structured JSON logger module powered by Pino.
 */

import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  'req.headers["x-api-key"]',
  'req.headers["x-csrf-token"]',
  'authorization',
  'cookie',
  'csrfToken',
  '*.csrfToken',
  'password',
  '*.password',
  'passwordHash',
  '*.passwordHash',
  'token',
  '*.token',
  'accessToken',
  'refreshToken',
  '*.accessToken',
  '*.refreshToken',
  'secret',
  '*.secret',
  'totpSecret',
  '*.totpSecret',
  'provisioningUri',
  '*.provisioningUri',
  'manualEntryKey',
  '*.manualEntryKey',
  'email',
  '*.email',
  'emailAddress',
  '*.emailAddress',
];

export interface SafeSerializedError {
  name: string;
  code?: string | number;
}

export function serializeSafeError(err: unknown): SafeSerializedError {
  if (typeof err !== 'object' || err === null) {
    return { name: 'Error' };
  }

  const candidate = err as { name?: unknown; code?: unknown };
  const name =
    typeof candidate.name === 'string' && candidate.name.length > 0 ? candidate.name : 'Error';

  if (typeof candidate.code === 'string' || typeof candidate.code === 'number') {
    return { name, code: candidate.code };
  }

  return { name };
}

export function extractSafePathname(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return '/';
  }

  const queryIndex = rawUrl.indexOf('?');
  const hashIndex = rawUrl.indexOf('#');
  let endIndex = rawUrl.length;

  if (queryIndex !== -1 && queryIndex < endIndex) {
    endIndex = queryIndex;
  }
  if (hashIndex !== -1 && hashIndex < endIndex) {
    endIndex = hashIndex;
  }

  const pathname = rawUrl.slice(0, endIndex);
  return pathname.length > 0 ? pathname : '/';
}

export function serializeSafeRequest(req: unknown): Record<string, unknown> {
  if (typeof req !== 'object' || req === null) {
    return {};
  }

  const candidate = req as Record<string, unknown>;
  const rawUrl =
    typeof candidate.originalUrl === 'string' && candidate.originalUrl.length > 0
      ? candidate.originalUrl
      : candidate.url;

  return {
    ...(candidate.id !== undefined ? { id: candidate.id } : {}),
    ...(candidate.method !== undefined ? { method: candidate.method } : {}),
    url: extractSafePathname(rawUrl),
    ...(candidate.params !== undefined ? { params: candidate.params } : {}),
    ...(candidate.headers !== undefined ? { headers: candidate.headers } : {}),
    ...(candidate.remoteAddress !== undefined ? { remoteAddress: candidate.remoteAddress } : {}),
    ...(candidate.remotePort !== undefined ? { remotePort: candidate.remotePort } : {}),
  };
}

export function createLogger(options?: {
  level?: string;
  destination?: NodeJS.WritableStream;
}): Logger {
  const loggerOptions: LoggerOptions = {
    level: options?.level ?? 'info',
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...REDACT_PATHS],
      censor: '[REDACTED]',
    },
    serializers: {
      err: serializeSafeError,
      req: serializeSafeRequest,
    },
  };

  if (options?.destination) {
    return pino(loggerOptions, options.destination as DestinationStream);
  }

  return pino(loggerOptions);
}

export const logger: Logger = createLogger();
