/**
 * @file apps/api/src/config/env.ts
 * Module-relative root `.env` loader and startup environment validation.
 */

import * as crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join, parse, resolve } from 'node:path';
import dotenv from 'dotenv';

export type NodeEnv = 'development' | 'test' | 'production';
export type ExpressTrustProxySetting = boolean | number | string | string[];

export interface ValidatedBootEnv {
  readonly nodeEnv: NodeEnv;
  readonly secureCookies: boolean;
  readonly port: number;
  readonly databaseUrl: string;
  readonly corsOrigin: string;
  readonly totpEncryptionKey: Buffer;
  readonly totpEncryptionKeyPrevious?: Buffer;
  readonly trustProxy: ExpressTrustProxySetting;
  readonly authPurgeIntervalMs: number;
  readonly auditVerifyIntervalMs: number;
}

const VALID_NODE_ENVS = new Set<NodeEnv>(['development', 'test', 'production']);
const DEFAULT_PORT = 4000;
const MAX_PORT = 65535;
const MAX_TRUST_PROXY_HOPS = 32;
const DEFAULT_CORS_ORIGIN = 'http://localhost:3000';
export const DEFAULT_AUTH_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_AUTH_PURGE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_AUDIT_VERIFY_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_AUDIT_VERIFY_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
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

/**
 * Verifies the Node.js runtime provides native `crypto.argon2` (Node >=24.7.0).
 */
export function assertArgon2Supported(...args: [argon2Fn?: unknown]): void {
  const argon2Fn = args.length === 0 ? (crypto as unknown as { argon2?: unknown }).argon2 : args[0];
  if (typeof argon2Fn !== 'function') {
    throw new Error(
      'Unsupported Node.js runtime: Node >=24.7.0 with built-in crypto.argon2 is required.'
    );
  }
}

export function validateNodeEnv(rawNodeEnv: string | undefined): NodeEnv {
  if (rawNodeEnv === undefined || rawNodeEnv.trim().length === 0) {
    throw new Error('Missing NODE_ENV: must be one of "development", "test", or "production".');
  }

  const trimmed = rawNodeEnv.trim();
  if (!VALID_NODE_ENVS.has(trimmed as NodeEnv)) {
    throw new Error('Invalid NODE_ENV: must be one of "development", "test", or "production".');
  }

  return trimmed as NodeEnv;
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

export function validateDatabaseUrl(rawUrl: string | undefined): string {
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

function validateCorsOrigin(rawOrigin: string | undefined, nodeEnv?: NodeEnv): string {
  if (rawOrigin === undefined) {
    if (nodeEnv === 'production') {
      throw new Error('Invalid CORS_ORIGIN: explicit https:// origin is required in production.');
    }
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

  if (nodeEnv === 'production' && parsed.protocol !== 'https:') {
    throw new Error('Invalid CORS_ORIGIN: must use https:// when NODE_ENV is "production".');
  }

  return trimmed;
}

/**
 * Strictly decodes and validates a 32-byte Base64 TOTP key without exposing key material.
 */
export function parseTotpEncryptionKey(
  rawKey: string | undefined,
  envName: string = 'TOTP_ENCRYPTION_KEY'
): Buffer {
  if (rawKey === undefined || rawKey.trim().length === 0) {
    throw new Error(`Missing ${envName} environment variable.`);
  }

  const trimmed = rawKey.trim();
  if (!STRICT_BASE64_RE.test(trimmed)) {
    throw new Error(`Invalid ${envName}: must be valid canonical Base64.`);
  }

  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== TOTP_KEY_BYTES || decoded.toString('base64') !== trimmed) {
    throw new Error(`Invalid ${envName}: decoded key must be exactly ${TOTP_KEY_BYTES} bytes.`);
  }

  return decoded;
}

export function parseOptionalPreviousTotpEncryptionKey(
  rawKey: string | undefined
): Buffer | undefined {
  if (rawKey === undefined) {
    return undefined;
  }
  return parseTotpEncryptionKey(rawKey, 'TOTP_ENCRYPTION_KEY_PREVIOUS');
}

function isValidIpOrCidr(entry: string): boolean {
  const slashIndex = entry.indexOf('/');
  if (slashIndex === -1) {
    return isIP(entry) !== 0;
  }

  const ipPart = entry.slice(0, slashIndex);
  const prefixPart = entry.slice(slashIndex + 1);
  if (ipPart.length === 0 || !/^\d+$/.test(prefixPart)) {
    return false;
  }

  const family = isIP(ipPart);
  if (family === 0) {
    return false;
  }

  const maxPrefix = family === 4 ? 32 : 128;
  const prefix = Number(prefixPart);
  return Number.isSafeInteger(prefix) && prefix >= 0 && prefix <= maxPrefix;
}

/**
 * Parses Express `trust proxy` configuration strictly:
 * - undefined or 'false' -> false (safe default)
 * - non-negative integer '0'..'32' -> numeric hop count
 * - comma-separated valid IPv4/IPv6 addresses or CIDRs -> string | string[]
 * Rejects 'true', negatives, floats, empty segments, and malformed entries.
 */
export function parseTrustProxy(rawTrustProxy: string | undefined): ExpressTrustProxySetting {
  if (rawTrustProxy === undefined) {
    return false;
  }

  const trimmed = rawTrustProxy.trim();
  if (trimmed.length === 0 || trimmed === 'true') {
    throw new Error(
      'Invalid TRUST_PROXY: must be "false", a non-negative integer hop count, or valid IP/CIDR entries.'
    );
  }

  if (trimmed === 'false') {
    return false;
  }

  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (!Number.isSafeInteger(hops) || hops < 0 || hops > MAX_TRUST_PROXY_HOPS) {
      throw new Error(
        `Invalid TRUST_PROXY: hop count must be an integer between 0 and ${MAX_TRUST_PROXY_HOPS}.`
      );
    }
    return hops;
  }

  const segments = trimmed.split(',').map((segment) => segment.trim());
  if (segments.some((segment) => segment.length === 0 || !isValidIpOrCidr(segment))) {
    throw new Error(
      'Invalid TRUST_PROXY: comma-separated entries must be valid IPv4/IPv6 addresses or CIDRs.'
    );
  }

  return segments.length === 1 ? segments[0]! : segments;
}

export function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): ExpressTrustProxySetting {
  return parseTrustProxy(env.TRUST_PROXY);
}

/**
 * Resolves and validates `CORS_ORIGIN` without requiring `DATABASE_URL`.
 */
export function resolveCorsOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return validateCorsOrigin(env.CORS_ORIGIN);
}

function validateSchedulerIntervalMs(
  rawInterval: string | undefined,
  nodeEnv: NodeEnv,
  envName: string,
  defaultMs: number,
  maxMs: number
): number {
  if (rawInterval === undefined) {
    return nodeEnv === 'test' ? 0 : defaultMs;
  }

  const trimmed = rawInterval.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${envName}: expected 0 (disabled) or an integer up to ${maxMs} ms.`
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxMs) {
    throw new Error(
      `Invalid ${envName}: expected 0 (disabled) or an integer up to ${maxMs} ms.`
    );
  }

  return parsed;
}

export function validateAuthPurgeIntervalMs(
  rawInterval: string | undefined,
  nodeEnv: NodeEnv
): number {
  return validateSchedulerIntervalMs(
    rawInterval,
    nodeEnv,
    'AUTH_PURGE_INTERVAL_MS',
    DEFAULT_AUTH_PURGE_INTERVAL_MS,
    MAX_AUTH_PURGE_INTERVAL_MS
  );
}

export function validateAuditVerifyIntervalMs(
  rawInterval: string | undefined,
  nodeEnv: NodeEnv
): number {
  return validateSchedulerIntervalMs(
    rawInterval,
    nodeEnv,
    'AUDIT_VERIFY_INTERVAL_MS',
    DEFAULT_AUDIT_VERIFY_INTERVAL_MS,
    MAX_AUDIT_VERIFY_INTERVAL_MS
  );
}

/**
 * Validates required startup environment configuration without exposing raw values or secrets.
 */
export function validateBootEnv(env: NodeJS.ProcessEnv = process.env): ValidatedBootEnv {
  assertArgon2Supported();
  const nodeEnv = validateNodeEnv(env.NODE_ENV);

  return {
    nodeEnv,
    secureCookies: nodeEnv === 'production',
    port: validatePort(env.PORT),
    databaseUrl: validateDatabaseUrl(env.DATABASE_URL),
    corsOrigin: validateCorsOrigin(env.CORS_ORIGIN, nodeEnv),
    totpEncryptionKey: parseTotpEncryptionKey(env.TOTP_ENCRYPTION_KEY, 'TOTP_ENCRYPTION_KEY'),
    totpEncryptionKeyPrevious: parseOptionalPreviousTotpEncryptionKey(
      env.TOTP_ENCRYPTION_KEY_PREVIOUS
    ),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    authPurgeIntervalMs: validateAuthPurgeIntervalMs(env.AUTH_PURGE_INTERVAL_MS, nodeEnv),
    auditVerifyIntervalMs: validateAuditVerifyIntervalMs(env.AUDIT_VERIFY_INTERVAL_MS, nodeEnv),
  };
}
