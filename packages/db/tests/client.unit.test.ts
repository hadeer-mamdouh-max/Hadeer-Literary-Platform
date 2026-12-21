import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb, getPool, getPoolConfig } from '../src/client.js';

const ORIGINAL_ENV = {
  DATABASE_URL: process.env.DATABASE_URL,
  DB_POOL_MAX: process.env.DB_POOL_MAX,
  DB_IDLE_TIMEOUT_MS: process.env.DB_IDLE_TIMEOUT_MS,
  DB_CONNECT_TIMEOUT_MS: process.env.DB_CONNECT_TIMEOUT_MS,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe('@hadeer/db pool keying & env validation', () => {
  afterEach(async () => {
    await closeDb();
    restoreEnv();
  });

  it('keys pools and drizzle clients by connection string without mixing pools', async () => {
    const url1 = 'postgresql://user1:secret-alpha@127.0.0.1:5432/db_one';
    const url2 = 'postgresql://user2:secret-beta@127.0.0.1:5432/db_two';

    const pool1a = getPool(url1);
    const pool1b = getPool(url1);
    const pool2 = getPool(url2);

    expect(pool1a).toBe(pool1b);
    expect(pool1a).not.toBe(pool2);

    const db1 = getDb(url1);
    const db2 = getDb(url2);
    expect(db1).not.toBe(db2);
    expect(getDb(url1)).toBe(db1);

    await closeDb();
    const pool1AfterClose = getPool(url1);
    expect(pool1AfterClose).not.toBe(pool1a);
  });

  it('validates DB_POOL_MAX, DB_IDLE_TIMEOUT_MS, and DB_CONNECT_TIMEOUT_MS without exposing values', () => {
    const dummyUrl = 'postgresql://app:very-sensitive-pw@127.0.0.1:5432/hadeer_test';
    process.env.DATABASE_URL = dummyUrl;

    const defaults = getPoolConfig();
    expect(defaults.max).toBe(20);
    expect(defaults.idleTimeoutMillis).toBe(30000);
    expect(defaults.connectionTimeoutMillis).toBe(5000);

    const invalidCases: Array<{
      key: 'DB_POOL_MAX' | 'DB_IDLE_TIMEOUT_MS' | 'DB_CONNECT_TIMEOUT_MS';
      value: string;
    }> = [
      { key: 'DB_POOL_MAX', value: '0' },
      { key: 'DB_POOL_MAX', value: '-5' },
      { key: 'DB_POOL_MAX', value: '10abc' },
      { key: 'DB_POOL_MAX', value: '501' },
      { key: 'DB_POOL_MAX', value: '' },
      { key: 'DB_IDLE_TIMEOUT_MS', value: '0' },
      { key: 'DB_IDLE_TIMEOUT_MS', value: '3600001' },
      { key: 'DB_CONNECT_TIMEOUT_MS', value: 'abc' },
      { key: 'DB_CONNECT_TIMEOUT_MS', value: '300001' },
    ];

    for (const testCase of invalidCases) {
      restoreEnv();
      process.env.DATABASE_URL = dummyUrl;
      process.env[testCase.key] = testCase.value;

      let thrown: unknown;
      try {
        getPool();
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toContain(testCase.key);
      expect(message).not.toContain('very-sensitive-pw');
      if (testCase.value.length > 1) {
        expect(message).not.toContain(testCase.value);
      }
    }
  });

  it('redacts DSNs and passwords when logging idle pool errors', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pool = getPool('postgresql://app:hidden-secret@127.0.0.1:5432/hadeer_test');
      pool.emit(
        'error',
        new Error('failed postgresql://app:hidden-secret@127.0.0.1:5432/hadeer_test')
      );

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = errorSpy.mock.calls[0]?.map(String).join(' ') ?? '';
      expect(logged).not.toContain('hidden-secret');
      expect(logged).toContain('postgresql://[REDACTED]');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
