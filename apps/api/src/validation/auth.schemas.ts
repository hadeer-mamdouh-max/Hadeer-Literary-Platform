/**
 * @file apps/api/src/validation/auth.schemas.ts
 * Zod validation schemas for Batch C authentication HTTP boundaries.
 */

import { z } from 'zod';

export const loginSchema = {
  body: z.object({
    email: z.string().trim().min(1).max(255).email(),
    password: z.string().min(1).max(1024),
  }),
};

export const totpCodeSchema = {
  body: z.object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'TOTP code must be a 6-digit numeric string.'),
  }),
};

export const reauthenticateSchema = {
  body: z.object({
    password: z.string().min(1).max(1024),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'TOTP code must be a 6-digit numeric string.')
      .optional(),
  }),
};
