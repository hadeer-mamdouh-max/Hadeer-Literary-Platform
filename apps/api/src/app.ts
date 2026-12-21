import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { resolveCorsOrigin } from './config/env.js';
import { logger, type Logger } from './logger.js';
import { createRequestLoggerMiddleware } from './middleware/request-logger.js';
import { requestContextMiddleware } from './middleware/request-context.js';
import { healthRouter } from './routes/health.route.js';
import { notFoundHandler } from './middleware/not-found.js';
import { errorHandler } from './middleware/error-handler.js';

export interface CreateAppOptions {
  corsOrigin?: string;
  logger?: Logger;
}

export function createApp(config?: CreateAppOptions): Express {
  const expressApp: Express = express();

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

  // Explicit per-request context initialization
  expressApp.use(requestContextMiddleware);

  // Application routes
  expressApp.use(healthRouter);

  // Unmatched route 404 handler (registered after routes, before centralized error handler)
  expressApp.use(notFoundHandler);

  // Centralized Express error-handling middleware (registered last)
  expressApp.use(errorHandler);

  return expressApp;
}

const app: Express = createApp();

export { app };
