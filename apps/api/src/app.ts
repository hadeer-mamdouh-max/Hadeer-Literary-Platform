import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { requestContextMiddleware } from './middleware/request-context.js';
import { healthRouter } from './routes/health.route.js';
import { notFoundHandler } from './middleware/not-found.js';
import { errorHandler } from './middleware/error-handler.js';

const app: Express = express();

// Security middleware
app.use(helmet());

// CORS configuration based on environment
const allowedOrigin = process.env.CORS_ORIGIN || 'http://localhost:3000';
app.use(
  cors({
    origin: allowedOrigin,
    credentials: true,
  })
);

// Standard JSON parser
app.use(express.json());

// Explicit per-request context initialization
app.use(requestContextMiddleware);

// Application routes
app.use(healthRouter);

// Unmatched route 404 handler (registered after routes, before centralized error handler)
app.use(notFoundHandler);

// Centralized Express error-handling middleware (registered last)
app.use(errorHandler);

export { app };
