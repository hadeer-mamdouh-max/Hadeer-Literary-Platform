/**
 * @file packages/db/src/client.ts
 * PostgreSQL connection pool and Drizzle ORM client initialization.
 */

import pg, { type PoolConfig } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { schema } from './schema/index.js';

const { Pool } = pg;

export type Database = NodePgDatabase<typeof schema>;

let poolInstance: pg.Pool | null = null;
let dbInstance: Database | null = null;

/**
 * Returns connection pool configuration options from environment.
 */
export function getPoolConfig(connectionString?: string): PoolConfig {
  const connectionUrl = connectionString || process.env.DATABASE_URL;

  if (!connectionUrl) {
    throw new Error(
      'DATABASE_URL environment variable is missing. ' +
        'Please define DATABASE_URL in your environment or .env file.'
    );
  }

  const isProduction = process.env.NODE_ENV === 'production';

  return {
    connectionString: connectionUrl,
    max: parseInt(process.env.DB_POOL_MAX || '20', 10),
    idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT_MS || '30000', 10),
    connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS || '5000', 10),
    ssl: isProduction ? { rejectUnauthorized: true } : undefined,
  };
}

/**
 * Lazily initializes and returns the shared PostgreSQL pool singleton.
 */
export function getPool(connectionString?: string): pg.Pool {
  if (!poolInstance) {
    const config = getPoolConfig(connectionString);
    poolInstance = new Pool(config);

    // Prevent unhandled errors on idle clients from crashing the process
    poolInstance.on('error', (err: Error) => {
      console.error('[DB] Unexpected error on idle PostgreSQL client:', err);
    });
  }

  return poolInstance;
}

/**
 * Lazily initializes and returns the shared Drizzle ORM client singleton.
 */
export function getDb(connectionString?: string): Database {
  if (!dbInstance) {
    const pool = getPool(connectionString);
    dbInstance = drizzle(pool, { schema });
  }

  return dbInstance;
}

/**
 * Gracefully terminates the connection pool during application shutdown.
 */
export async function closeDb(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
    dbInstance = null;
  }
}
