import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import {
  parseOptionalPreviousTotpEncryptionKey,
  parseTotpEncryptionKey,
  resolveCorsOrigin,
  resolveTrustProxy,
  type ExpressTrustProxySetting,
} from './config/env.js';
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
  corsOrigin?: string;
  logger?: Logger;
  totpEncryptionKey?: Buffer;
  totpEncryptionKeyPrevious?: Buffer;
  secureCookies?: boolean;
  trustProxy?: ExpressTrustProxySetting;
  sessionLoader?: SessionLoader;
}

export function createApp(config?: CreateAppOptions): Express {
  const expressApp: Express = express();

  // Explicit reverse-proxy trust configuration (safe default: false)
  expressApp.set('trust proxy', config?.trustProxy ?? resolveTrustProxy());

  // Structured request logging and X-Request-ID correlation (first in middleware chain)
  expressApp.use(createRequestLoggerMiddleware(config?.logger ?? logger));

  // Security middleware
  expressApp.use(helmet());

  // CORS configuration based on explicit config or resolved environment origin
  const allowedOrigin = config?.corsOrigin ?? resolveCorsOrigin();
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
  expressApp.use(createAuthenticateMiddleware(config?.sessionLoader));
  expressApp.use(createCsrfProtectionMiddleware(allowedOrigin));

  // Application routes
  expressApp.use(healthRouter);
  expressApp.use(
    createAuthRouter({
      secureCookies: config?.secureCookies ?? false,
      getTotpKeyRing: () => ({
        currentKey:
          config?.totpEncryptionKey ?? parseTotpEncryptionKey(process.env.TOTP_ENCRYPTION_KEY),
        previousKey:
          config?.totpEncryptionKeyPrevious ??
          parseOptionalPreviousTotpEncryptionKey(process.env.TOTP_ENCRYPTION_KEY_PREVIOUS),
      }),
    })
  );

  // Unmatched route 404 handler (registered after routes, before centralized error handler)
  expressApp.use(notFoundHandler);

  // Centralized Express error-handling middleware (registered last)
  expressApp.use(errorHandler);

  return expressApp;
}

const app: Express = createApp();

export { app };
