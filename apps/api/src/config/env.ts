/**
 * @file apps/api/src/config/env.ts
 * Module-relative root `.env` loader and startup environment validation.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import dotenv from 'dotenv';

export interface ValidatedBootEnv {
  readonly port: number;
  readonly databaseUrl: string;
  readonly corsOrigin: string;
  readonly totpEncryptionKey: Buffer;
  readonly trustProxy: boolean;
}

const DEFAULT_PORT = 4000;
const MAX_PORT = 65535;
const DEFAULT_CORS_ORIGIN = 'http://localhost:3000';
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TOTP_KEY_BYTES = 32;

let envLoaded = false;

function isMonorepoRoot(dir: string): boolean {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) {
    return false;
  }

  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown };
    return Array.isArray(parsed.workspaces);
  } catch {
    return false;
  }
}

export function resolveRepoRoot(fromDir: string = __dirname): string {
  let currentDir = resolve(fromDir);
  const rootAnchor = parse(currentDir).root;

  while (true) {
    if (isMonorepoRoot(currentDir)) {
      return currentDir;
    }
    if (currentDir === rootAnchor) {
      break;
    }
    const parent = dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  // Fallback for unexpected layouts: four levels up from src/config/ or dist/config/.
  return resolve(fromDir, '../../../..');
}

/**
 * Idempotently loads the repository-root `.env` file regardless of `process.cwd()`.
 */
export function loadEnv(): void {
  if (envLoaded) {
    return;
  }

  envLoaded = true;
  const repoRoot = resolveRepoRoot(__dirname);
  const rootEnvPath = join(repoRoot, '.env');
  if (existsSync(rootEnvPath)) {
    dotenv.config({ path: rootEnvPath });
  }
}

function validatePort(rawPort: string | undefined): number {
  if (rawPort === undefined) {
    return DEFAULT_PORT;
  }

  const trimmed = rawPort.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid PORT: expected an integer between 1 and ${MAX_PORT}.`);
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PORT) {
    throw new Error(`Invalid PORT: expected an integer between 1 and ${MAX_PORT}.`);
  }

  return parsed;
}

function validateDatabaseUrl(rawUrl: string | undefined): string {
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    throw new Error('Missing DATABASE_URL environment variable.');
  }

  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('postgresql://')) {
    throw new Error('Invalid DATABASE_URL: must begin with "postgresql://".');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid DATABASE_URL: must be a well-formed PostgreSQL connection URI.');
  }

  if (parsed.protocol !== 'postgresql:' || parsed.hostname.length === 0) {
    throw new Error('Invalid DATABASE_URL: must include a valid PostgreSQL host.');
  }

  return trimmed;
}

function validateCorsOrigin(rawOrigin: string | undefined): string {
  if (rawOrigin === undefined) {
    return DEFAULT_CORS_ORIGIN;
  }

  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0) {
    throw new Error('Invalid CORS_ORIGIN: must not be empty when defined.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid CORS_ORIGIN: must be a valid http:// or https:// origin.');
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.origin !== trimmed ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      'Invalid CORS_ORIGIN: must be an exact http:// or https:// origin without path, query, or hash.'
    );
  }

  return trimmed;
}

/**
 * Strictly decodes and validates a 32-byte Base64 `TOTP_ENCRYPTION_KEY` without exposing key material.
 */
export function parseTotpEncryptionKey(rawKey: string | undefined): Buffer {
  if (rawKey === undefined || rawKey.trim().length === 0) {
    throw new Error('Missing TOTP_ENCRYPTION_KEY environment variable.');
  }

  const trimmed = rawKey.trim();
  if (!STRICT_BASE64_RE.test(trimmed)) {
    throw new Error('Invalid TOTP_ENCRYPTION_KEY: must be valid canonical Base64.');
  }

  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== TOTP_KEY_BYTES || decoded.toString('base64') !== trimmed) {
    throw new Error(
      `Invalid TOTP_ENCRYPTION_KEY: decoded key must be exactly ${TOTP_KEY_BYTES} bytes.`
    );
  }

  return decoded;
}

/**
 * Resolves Express `trust proxy` configuration safely (defaults strictly to `false`).
 */
export function resolveTrustProxy(): boolean {
  return false;
}

/**
 * Resolves and validates `CORS_ORIGIN` without requiring `DATABASE_URL`.
 */
export function resolveCorsOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return validateCorsOrigin(env.CORS_ORIGIN);
}

/**
 * Validates required startup environment configuration without exposing raw values or secrets.
 */
export function validateBootEnv(env: NodeJS.ProcessEnv = process.env): ValidatedBootEnv {
  return {
    port: validatePort(env.PORT),
    databaseUrl: validateDatabaseUrl(env.DATABASE_URL),
    corsOrigin: validateCorsOrigin(env.CORS_ORIGIN),
    totpEncryptionKey: parseTotpEncryptionKey(env.TOTP_ENCRYPTION_KEY),
    trustProxy: resolveTrustProxy(),
  };
}
