/**
 * @file apps/api/src/routes/health.route.ts
 * Thin HTTP route handler for the health check endpoint.
 */

import { Router, type Request, type Response } from 'express';
import type { HealthResponse } from '@hadeer/types';
import { getHealthStatus } from '../services/health.service.js';

export const healthRouter: Router = Router();

healthRouter.get('/api/v1/health', (_req: Request, res: Response<HealthResponse>) => {
  const response = getHealthStatus();
  res.status(200).json(response);
});
