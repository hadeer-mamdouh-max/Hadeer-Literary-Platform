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
  let releaseError: Error | undefined;

  try {
    await client.query('BEGIN');
    begun = true;
    const result = await fn(client);
    try {
      await client.query('COMMIT');
    } catch (commitError) {
      releaseError =
        commitError instanceof Error ? commitError : new Error(String(commitError));
      throw commitError;
    }
    return result;
  } catch (error) {
    if (begun) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError =
          rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
      }
    }
    throw error;
  } finally {
    if (releaseError !== undefined) {
      client.release(releaseError);
    } else {
      client.release();
    }
  }
}
