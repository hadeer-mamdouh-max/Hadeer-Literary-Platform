import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { requestContextMiddleware } from './middleware/request-context.js';
import { healthRouter } from './routes/health.route.js';
import { errorHandler } from './middleware/error-handler.js';

// Load environment variables
dotenv.config();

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

// Centralized Express error-handling middleware (registered last)
app.use(errorHandler);

export { app };
