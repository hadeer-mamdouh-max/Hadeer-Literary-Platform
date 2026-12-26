import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import type { ExpressTrustProxySetting } from './config/env.js';
import { logger, type Logger } from './logger.js';
import { createRequestLoggerMiddleware } from './middleware/request-logger.js';
import { requestContextMiddleware } from './middleware/request-context.js';
import { createAuthenticateMiddleware, type SessionLoader } from './middleware/authenticate.js';
import { createCsrfProtectionMiddleware } from './middleware/csrf.js';
import { healthRouter } from './routes/health.route.js';
import { createAuthRouter } from './routes/auth.route.js';
import { notFoundHandler } from './middleware/not-found.js';
import { errorHandler } from './middleware/error-handler.js';

export interface CreateAppOptions {
  corsOrigin: string;
  totpEncryptionKey: Buffer;
  totpEncryptionKeyPrevious?: Buffer;
  secureCookies: boolean;
  trustProxy: ExpressTrustProxySetting;
  logger?: Logger;
  sessionLoader?: SessionLoader;
}

const TOTP_KEY_BYTES = 32;

function validateAppConfig(config: CreateAppOptions): void {
  if (!config || typeof config !== 'object') {
    throw new Error('createApp requires explicit validated CreateAppOptions configuration.');
  }

  if (typeof config.corsOrigin !== 'string' || config.corsOrigin.trim().length === 0) {
    throw new Error('createApp requires an explicit non-empty corsOrigin.');
  }

  if (typeof config.secureCookies !== 'boolean') {
    throw new Error('createApp requires an explicit boolean secureCookies setting.');
  }

  if (config.trustProxy === undefined) {
    throw new Error('createApp requires an explicit trustProxy setting.');
  }

  if (
    !Buffer.isBuffer(config.totpEncryptionKey) ||
    config.totpEncryptionKey.length !== TOTP_KEY_BYTES
  ) {
    throw new Error(`createApp requires an explicit ${TOTP_KEY_BYTES}-byte totpEncryptionKey.`);
  }

  if (
    config.totpEncryptionKeyPrevious !== undefined &&
    (!Buffer.isBuffer(config.totpEncryptionKeyPrevious) ||
      config.totpEncryptionKeyPrevious.length !== TOTP_KEY_BYTES)
  ) {
    throw new Error(
      `createApp requires totpEncryptionKeyPrevious to be a ${TOTP_KEY_BYTES}-byte Buffer when provided.`
    );
  }
}

export function createApp(config: CreateAppOptions): Express {
  validateAppConfig(config);

  const expressApp: Express = express();

  // Explicit reverse-proxy trust configuration supplied by validated config
  expressApp.set('trust proxy', config.trustProxy);

  // Structured request logging and X-Request-ID correlation (first in middleware chain)
  expressApp.use(createRequestLoggerMiddleware(config.logger ?? logger));

  // Security middleware
  expressApp.use(helmet());

  // CORS configuration based on explicit validated origin
  const allowedOrigin = config.corsOrigin.trim();
  expressApp.use(
    cors({
      origin: allowedOrigin,
      credentials: true,
    })
  );

  // Standard JSON parser
  expressApp.use(express.json());

  // Explicit per-request context initialization, session resolution, and CSRF protection
  expressApp.use(requestContextMiddleware);
  expressApp.use(createAuthenticateMiddleware(config.sessionLoader));
  expressApp.use(createCsrfProtectionMiddleware(allowedOrigin));

  // Application routes
  expressApp.use(healthRouter);
  expressApp.use(
    createAuthRouter({
      secureCookies: config.secureCookies,
      getTotpKeyRing: () => ({
        currentKey: config.totpEncryptionKey,
        previousKey: config.totpEncryptionKeyPrevious,
      }),
    })
  );

  // Unmatched route 404 handler (registered after routes, before centralized error handler)
  expressApp.use(notFoundHandler);

  // Centralized Express error-handling middleware (registered last)
  expressApp.use(errorHandler);

  return expressApp;
}
