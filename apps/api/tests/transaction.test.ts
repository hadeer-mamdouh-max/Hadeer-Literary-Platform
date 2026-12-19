import { after, afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { appendAuditEvent, closeDb, getPool, type QueryExecutor } from '@hadeer/db';
import { withTransaction, type TxClient } from '../src/transaction.js';

// Mechanical compile-time verification: TxClient satisfies QueryExecutor required by appendAuditEvent.
function asAuditExecutor(tx: TxClient): QueryExecutor {
  return tx;
}

interface RecordedQuery {
  sql: string;
  values?: unknown[];
}

function createFakeClient(options?: {
  failOnSql?: Record<string, Error>;
  auditRow?: Record<string, unknown>;
}) {
  const queries: RecordedQuery[] = [];
  const releaseCalls: Array<Error | boolean | undefined> = [];

  const client = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });

      const normalized = sql.trim().toUpperCase();
      if (options?.failOnSql?.[normalized]) {
        throw options.failOnSql[normalized];
      }

      if (sql.includes('public.audit_append') && options?.auditRow) {
        return { rows: [options.auditRow] };
      }

      return { rows: [] };
    },
    release(err?: Error | boolean) {
      releaseCalls.push(err);
    },
  };

  return {
    client: client as unknown as TxClient,
    queries,
    getReleaseCount: () => releaseCalls.length,
    getReleaseCalls: () => releaseCalls,
  };
}

describe('withTransaction & TxClient', () => {
  const testDatabaseUrl = 'postgresql://app:placeholder@127.0.0.1:5432/hadeer_test';
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = testDatabaseUrl;
  const pool = getPool(testDatabaseUrl);

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await closeDb();
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it('Case A: acquires connection from existing pool, runs BEGIN -> callback(tx) -> COMMIT without ROLLBACK, and releases cleanly once', async () => {
    const fake = createFakeClient();
    const connectMock = mock.method(pool, 'connect', async () => fake.client);

    let receivedTx: TxClient | undefined;
    const output = await withTransaction(async (tx) => {
      receivedTx = tx;
      await tx.query('SELECT 1');
      return 'ok';
    });

    assert.equal(output, 'ok');
    assert.equal(connectMock.mock.callCount(), 1);
    assert.equal(receivedTx, fake.client);
    assert.deepEqual(
      fake.queries.map((q) => q.sql),
      ['BEGIN', 'SELECT 1', 'COMMIT']
    );
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [undefined]);
  });

  it('Case B: rolls back on callback rejection, skips COMMIT, propagates original error, and releases cleanly once', async () => {
    const fake = createFakeClient();
    mock.method(pool, 'connect', async () => fake.client);
    const callbackError = new Error('domain invariant violated');

    await assert.rejects(
      withTransaction(async () => {
        throw callbackError;
      }),
      (err) => err === callbackError
    );

    assert.deepEqual(
      fake.queries.map((q) => q.sql),
      ['BEGIN', 'ROLLBACK']
    );
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [undefined]);
  });

  it('Case C: preserves original callback error and passes rollback error to release(err) so corrupted connection is discarded', async () => {
    const rollbackError = new Error('connection lost during rollback');
    const callbackError = new Error('original callback error');
    const fake = createFakeClient({ failOnSql: { ROLLBACK: rollbackError } });
    mock.method(pool, 'connect', async () => fake.client);

    await assert.rejects(
      withTransaction(async () => {
        throw callbackError;
      }),
      (err) => err === callbackError
    );

    assert.deepEqual(
      fake.queries.map((q) => q.sql),
      ['BEGIN', 'ROLLBACK']
    );
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [rollbackError]);
  });

  it('Case D1: rolls back when COMMIT fails, propagates commit error, and discards client with commit error', async () => {
    const commitError = new Error('serialization failure on commit');
    const fake = createFakeClient({ failOnSql: { COMMIT: commitError } });
    mock.method(pool, 'connect', async () => fake.client);

    await assert.rejects(
      withTransaction(async (tx) => {
        await tx.query('UPDATE public.users SET failed_login_attempts = 1');
        return 42;
      }),
      (err) => err === commitError
    );

    assert.deepEqual(
      fake.queries.map((q) => q.sql),
      ['BEGIN', 'UPDATE public.users SET failed_login_attempts = 1', 'COMMIT', 'ROLLBACK']
    );
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [commitError]);
  });

  it('Case D2: preserves original COMMIT error and passes rollback error to release(err) when subsequent ROLLBACK fails', async () => {
    const commitError = new Error('commit failed');
    const rollbackError = new Error('rollback failed after commit');
    const fake = createFakeClient({
      failOnSql: { COMMIT: commitError, ROLLBACK: rollbackError },
    });
    mock.method(pool, 'connect', async () => fake.client);

    await assert.rejects(
      withTransaction(async () => 'done'),
      (err) => err === commitError
    );

    assert.deepEqual(
      fake.queries.map((q) => q.sql),
      ['BEGIN', 'COMMIT', 'ROLLBACK']
    );
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [rollbackError]);
  });

  it('Case E: passes identical TxClient to multiple repository operations and appendAuditEvent with only one connection', async () => {
    const occurredAt = new Date('2026-12-17T19:00:00.000Z');
    const fake = createFakeClient({
      auditRow: {
        sequence_number: '1',
        occurred_at: occurredAt,
        actor_user_id: null,
        actor_type: 'SYSTEM_INTERNAL',
        action: 'TEST_MUTATION',
        entity_type: 'users',
        entity_id: 'user-1',
        payload_snapshot: { ok: true },
        ip_address: null,
        user_agent: null,
        previous_hash: '0'.repeat(64),
        current_hash: 'a'.repeat(64),
      },
    });
    const connectMock = mock.method(pool, 'connect', async () => fake.client);

    const repoHandles: TxClient[] = [];
    const repoOne = async (tx: TxClient) => {
      repoHandles.push(tx);
      await tx.query('SELECT 1');
    };
    const repoTwo = async (tx: TxClient) => {
      repoHandles.push(tx);
      await tx.query('SELECT 2');
    };

    const auditEntry = await withTransaction(async (tx) => {
      await repoOne(tx);
      await repoTwo(tx);
      return appendAuditEvent(asAuditExecutor(tx), {
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: 'TEST_MUTATION',
        entityType: 'users',
        entityId: 'user-1',
        payloadSnapshot: { ok: true },
      });
    });

    assert.equal(connectMock.mock.callCount(), 1);
    assert.equal(repoHandles.length, 2);
    assert.equal(repoHandles[0], fake.client);
    assert.equal(repoHandles[1], fake.client);
    assert.equal(auditEntry.sequenceNumber, 1n);
    assert.equal(fake.queries[0]?.sql, 'BEGIN');
    assert.equal(fake.queries[3]?.sql.includes('public.audit_append'), true);
    assert.equal(fake.queries[4]?.sql, 'COMMIT');
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [undefined]);
  });

  it('Case F: connection acquisition failure does not attempt release; BEGIN failure releases cleanly without open transaction', async () => {
    const connectError = new Error('pool exhausted');
    mock.method(pool, 'connect', async () => {
      throw connectError;
    });

    let callbackInvoked = false;
    await assert.rejects(
      withTransaction(async () => {
        callbackInvoked = true;
      }),
      (err) => err === connectError
    );
    assert.equal(callbackInvoked, false);

    mock.restoreAll();

    const beginError = new Error('BEGIN failed');
    const fake = createFakeClient({ failOnSql: { BEGIN: beginError } });
    mock.method(pool, 'connect', async () => fake.client);

    await assert.rejects(
      withTransaction(async () => {
        callbackInvoked = true;
      }),
      (err) => err === beginError
    );

    assert.equal(callbackInvoked, false);
    assert.deepEqual(
      fake.queries.map((q) => q.sql),
      ['BEGIN']
    );
    assert.equal(fake.getReleaseCount(), 1);
    assert.deepEqual(fake.getReleaseCalls(), [undefined]);
  });
});
