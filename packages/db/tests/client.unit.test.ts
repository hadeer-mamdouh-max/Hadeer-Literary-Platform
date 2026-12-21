import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb, getPool, getPoolConfig, setPoolErrorLogger } from '../src/client.js';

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

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('@hadeer/db pool keying, error logging & env validation', () => {
  afterEach(async () => {
    setPoolErrorLogger(null);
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

  it('redacts DSNs and passwords via registered pool error logger without calling console', () => {
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    setPoolErrorLogger((fields, message) => {
      logged.push({ fields, message });
    });

    const pool = getPool('postgresql://app:hidden-secret@127.0.0.1:5432/hadeer_test');
    pool.emit(
      'error',
      new Error('failed postgresql://app:hidden-secret@127.0.0.1:5432/hadeer_test')
    );

    expect(logged).toHaveLength(1);
    expect(logged[0]!.message).not.toContain('hidden-secret');
    expect(logged[0]!.message).toContain('postgresql://[REDACTED]');
    expect(logged[0]!.fields.event).toBe('db_pool_error');
  });

  it('writes one sanitized JSON line to process.stderr when no pool error logger is registered', () => {
    setPoolErrorLogger(null);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const pool = getPool('postgresql://app:stderr-secret@127.0.0.1:5432/hadeer_test');
      pool.emit(
        'error',
        new Error('idle fail postgresql://app:stderr-secret@127.0.0.1:5432/hadeer_test')
      );

      expect(stderrSpy).toHaveBeenCalledTimes(1);
      const rawLine = String(stderrSpy.mock.calls[0]?.[0] ?? '');
      expect(rawLine.endsWith('\n')).toBe(true);
      expect(rawLine).not.toContain('stderr-secret');

      const parsed = JSON.parse(rawLine) as Record<string, unknown>;
      expect(parsed.level).toBe('error');
      expect(parsed.event).toBe('db_pool_error');
      expect(String(parsed.msg)).toContain('postgresql://[REDACTED]');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('keeps draining pool during closeDb(), shares concurrent drains, returns fresh pool afterward, and clears failed entry', async () => {
    const url = 'postgresql://app:drain-test@127.0.0.1:5432/hadeer_drain';
    const pool1 = getPool(url);
    const deferred1 = createDeferred<void>();
    const endSpy1 = vi.spyOn(pool1, 'end').mockImplementation(() => deferred1.promise);

    const closePromiseA = closeDb();
    const closePromiseB = closeDb();

    // Concurrent calls share a single drain, and getPool returns the draining pool during drain.
    expect(endSpy1).toHaveBeenCalledTimes(1);
    expect(getPool(url)).toBe(pool1);

    deferred1.resolve();
    await Promise.all([closePromiseA, closePromiseB]);

    // After drain resolves, a fresh pool is returned.
    const pool2 = getPool(url);
    expect(pool2).not.toBe(pool1);

    // Failed end() still removes the entry and propagates the error cleanly.
    const deferredFail = createDeferred<void>();
    vi.spyOn(pool2, 'end').mockImplementation(() => deferredFail.promise);

    const failClose = closeDb();
    expect(getPool(url)).toBe(pool2);
    deferredFail.reject(new Error('pool end exploded'));

    await expect(failClose).rejects.toThrow('pool end exploded');

    const pool3 = getPool(url);
    expect(pool3).not.toBe(pool2);
  });
});
