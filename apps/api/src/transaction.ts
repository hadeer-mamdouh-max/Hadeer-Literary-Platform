/**
 * @file apps/api/src/transaction.ts
 * Service-layer transaction wrapper reusing the shared @hadeer/db pool singleton.
 * Scope note: kept in `apps/api/src/` until another package or application needs reuse.
 */

import { getPool } from '@hadeer/db';

async function acquireConnection() {
  return getPool().connect();
}

export type TxClient = Awaited<ReturnType<typeof acquireConnection>>;

export async function withTransaction<T>(fn: (tx: TxClient) => Promise<T>): Promise<T> {
  const client = await acquireConnection();
  let begun = false;

  try {
    await client.query('BEGIN');
    begun = true;
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (begun) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original operation or commit failure if ROLLBACK itself fails.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}
