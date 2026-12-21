/**
 * @file packages/db/src/client.ts
 * PostgreSQL connection pool and Drizzle ORM client initialization.
 */

import pg, { type PoolConfig } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { schema } from './schema/index.js';

const { Pool } = pg;

export type Database = NodePgDatabase<typeof schema>;

export type PoolErrorLogger = (fields: Record<string, unknown>, message: string) => void;

const poolInstances = new Map<string, pg.Pool>();
const dbInstances = new Map<string, Database>();
let poolErrorLogger: PoolErrorLogger | null = null;
let closeDbInFlight: Promise<void> | null = null;

/**
 * Registers or clears the logger hook invoked on idle PostgreSQL pool errors.
 */
export function setPoolErrorLogger(fn: PoolErrorLogger | null): void {
  poolErrorLogger = fn;
}

const DEFAULT_DB_POOL_MAX = 20;
const MAX_DB_POOL_MAX = 500;
const DEFAULT_DB_IDLE_TIMEOUT_MS = 30000;
const MAX_DB_IDLE_TIMEOUT_MS = 3600000;
const DEFAULT_DB_CONNECT_TIMEOUT_MS = 5000;
const MAX_DB_CONNECT_TIMEOUT_MS = 300000;

function resolveConnectionUrl(connectionString?: string): string {
  const raw = connectionString !== undefined ? connectionString : process.env.DATABASE_URL;
  const connectionUrl = raw?.trim();

  if (!connectionUrl) {
    throw new Error(
      'DATABASE_URL environment variable is missing. ' +
        'Please define DATABASE_URL in your environment or .env file.'
    );
  }

  return connectionUrl;
}

function parsePositiveIntEnv(name: string, defaultValue: number, maxValue: number): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return defaultValue;
  }

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected an integer between 1 and ${maxValue}.`);
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxValue) {
    throw new Error(`Invalid ${name}: expected an integer between 1 and ${maxValue}.`);
  }

  return parsed;
}

/**
 * Returns connection pool configuration options from environment.
 */
export function getPoolConfig(connectionString?: string): PoolConfig {
  const connectionUrl = resolveConnectionUrl(connectionString);
  const isProduction = process.env.NODE_ENV === 'production';

  return {
    connectionString: connectionUrl,
    // Cap pool size to prevent exhausting PostgreSQL max_connections under misconfiguration.
    max: parsePositiveIntEnv('DB_POOL_MAX', DEFAULT_DB_POOL_MAX, MAX_DB_POOL_MAX),
    // Cap idle timeout at 1 hour and connect timeout at 5 minutes to avoid hanging workers.
    idleTimeoutMillis: parsePositiveIntEnv(
      'DB_IDLE_TIMEOUT_MS',
      DEFAULT_DB_IDLE_TIMEOUT_MS,
      MAX_DB_IDLE_TIMEOUT_MS
    ),
    connectionTimeoutMillis: parsePositiveIntEnv(
      'DB_CONNECT_TIMEOUT_MS',
      DEFAULT_DB_CONNECT_TIMEOUT_MS,
      MAX_DB_CONNECT_TIMEOUT_MS
    ),
    ssl: isProduction ? { rejectUnauthorized: true } : undefined,
  };
}

function sanitizePoolErrorMessage(message: string): string {
  return message
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(password|secret|token)=([^\s,;]+)/gi, '$1=[REDACTED]');
}

/**
 * Lazily initializes and returns the shared PostgreSQL pool keyed by connection string.
 */
export function getPool(connectionString?: string): pg.Pool {
  const connectionUrl = resolveConnectionUrl(connectionString);
  const existing = poolInstances.get(connectionUrl);
  if (existing) {
    return existing;
  }

  const config = getPoolConfig(connectionUrl);
  const pool = new Pool(config);

  // Prevent unhandled errors on idle clients from crashing the process without printing DSNs.
  pool.on('error', (err: Error) => {
    const safeMessage = sanitizePoolErrorMessage(err.message);
    const maybeCode = (err as { code?: unknown }).code;
    const fields: Record<string, unknown> = {
      event: 'db_pool_error',
      errorName: err.name || 'Error',
      ...(typeof maybeCode === 'string' || typeof maybeCode === 'number'
        ? { errorCode: maybeCode }
        : {}),
    };

    if (poolErrorLogger) {
      poolErrorLogger(fields, safeMessage);
      return;
    }

    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        time: new Date().toISOString(),
        ...fields,
        msg: safeMessage,
      })}\n`
    );
  });

  poolInstances.set(connectionUrl, pool);
  return pool;
}

/**
 * Lazily initializes and returns the shared Drizzle ORM client keyed by connection string.
 */
export function getDb(connectionString?: string): Database {
  const connectionUrl = resolveConnectionUrl(connectionString);
  const existing = dbInstances.get(connectionUrl);
  if (existing) {
    return existing;
  }

  const pool = getPool(connectionUrl);
  const db = drizzle(pool, { schema });
  dbInstances.set(connectionUrl, db);
  return db;
}

/**
 * Gracefully terminates all created connection pools during application shutdown.
 * Concurrent calls share the active drain, and entries are removed only after `end()` completes.
 */
export async function closeDb(): Promise<void> {
  if (closeDbInFlight) {
    return closeDbInFlight;
  }

  const entries = Array.from(poolInstances.entries());
  if (entries.length === 0) {
    dbInstances.clear();
    return;
  }

  closeDbInFlight = (async () => {
    try {
      await Promise.all(
        entries.map(async ([url, pool]) => {
          try {
            await pool.end();
          } finally {
            if (poolInstances.get(url) === pool) {
              poolInstances.delete(url);
            }
            dbInstances.delete(url);
          }
        })
      );
    } finally {
      closeDbInFlight = null;
    }
  })();

  return closeDbInFlight;
}
