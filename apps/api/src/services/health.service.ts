/**
 * @file apps/api/src/services/health.service.ts
 * Health status service preserving existing GET /api/v1/health response contract.
 */

import type { HealthResponse } from '@hadeer/types';

export function getHealthStatus(): HealthResponse {
  return {
    status: 'ok',
  };
}
