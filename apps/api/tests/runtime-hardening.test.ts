import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  assertArgon2Supported,
  DEFAULT_AUDIT_VERIFY_INTERVAL_MS,
  DEFAULT_AUTH_PURGE_INTERVAL_MS,
  validateBootEnv,
} from '../src/config/env.js';
import { createShutdownHandler, formatSafeError } from '../src/index.js';
import { createLogger } from '../src/logger.js';
import { startAuditVerifyScheduler } from '../src/security/audit-verify-scheduler.js';
import { startAuthPurgeScheduler } from '../src/security/purge-scheduler.js';

const execFileAsync = promisify(execFile);
const API_DIR = resolve(__dirname, '..');
const REPO_ROOT = resolve(API_DIR, '../..');
const TSX_IMPORT_URL = pathToFileURL(require.resolve('tsx')).href;

function killProcessTree(child: ChildProcess): Promise<void> {
  return new Promise((resolveDone) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveDone();
      return;
    }

    child.once('exit', () => resolveDone());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      resolveDone();
    }, 3000).unref();
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server still starting.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for API server at ${baseUrl}`);
}

const VALID_TOTP_KEY_BUFFER = Buffer.alloc(32, 7);
const VALID_TOTP_KEY_B64 = VALID_TOTP_KEY_BUFFER.toString('base64');

describe('API Runtime Hardening (Env, Entrypoint, Shutdown)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    mock.timers.reset();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('validates NODE_ENV, PORT, DATABASE_URL, CORS_ORIGIN, TRUST_PROXY, TOTP keys, and Argon2 support without leaking values', () => {
    const prevTotpKey = Buffer.alloc(32, 8).toString('base64');
    const valid = validateBootEnv({
      NODE_ENV: 'production',
      PORT: '4050',
      DATABASE_URL: 'postgresql://app:top-secret-password@127.0.0.1:5432/hadeer',
      CORS_ORIGIN: 'https://hadeer.example.com',
      TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
      TOTP_ENCRYPTION_KEY_PREVIOUS: prevTotpKey,
      TRUST_PROXY: '1',
    });

    assert.equal(valid.nodeEnv, 'production');
    assert.equal(valid.secureCookies, true);
    assert.equal(valid.port, 4050);
    assert.equal(valid.databaseUrl, 'postgresql://app:top-secret-password@127.0.0.1:5432/hadeer');
    assert.equal(valid.corsOrigin, 'https://hadeer.example.com');
    assert.equal(Buffer.compare(valid.totpEncryptionKey, VALID_TOTP_KEY_BUFFER), 0);
    assert.ok(valid.totpEncryptionKeyPrevious);
    assert.equal(Buffer.compare(valid.totpEncryptionKeyPrevious, Buffer.alloc(32, 8)), 0);
    assert.equal(valid.trustProxy, 1);
    assert.equal(valid.authPurgeIntervalMs, DEFAULT_AUTH_PURGE_INTERVAL_MS);
    assert.equal(valid.auditVerifyIntervalMs, DEFAULT_AUDIT_VERIFY_INTERVAL_MS);

    const disabledInProd = validateBootEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://app:top-secret-password@127.0.0.1:5432/hadeer',
      CORS_ORIGIN: 'https://hadeer.example.com',
      TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
      AUTH_PURGE_INTERVAL_MS: '0',
      AUDIT_VERIFY_INTERVAL_MS: '0',
    });
    assert.equal(disabledInProd.authPurgeIntervalMs, 0);
    assert.equal(disabledInProd.auditVerifyIntervalMs, 0);

    const testEnv = validateBootEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://app:top-secret-password@127.0.0.1:5432/hadeer',
      TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
      TRUST_PROXY: '127.0.0.1, 10.0.0.0/8, ::1',
    });
    assert.equal(testEnv.secureCookies, false);
    assert.deepEqual(testEnv.trustProxy, ['127.0.0.1', '10.0.0.0/8', '::1']);
    assert.equal(testEnv.authPurgeIntervalMs, 0);
    assert.equal(testEnv.auditVerifyIntervalMs, 0);

    assert.throws(() => assertArgon2Supported(undefined), /Node >=24\.7\.0.*crypto\.argon2/i);

    const invalidCases: Array<{ env: NodeJS.ProcessEnv; forbiddenLeak?: string }> = [
      {
        env: {
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      },
      {
        env: {
          NODE_ENV: 'staging',
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      },
      {
        env: {
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:5432/db',
          CORS_ORIGIN: 'http://localhost:3000',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '0',
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '70000',
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
        forbiddenLeak: '70000',
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: 'not-a-port',
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
        forbiddenLeak: 'not-a-port',
      },
      {
        env: { NODE_ENV: 'test', PORT: '4000', TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64 },
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'mysql://app:secret-mysql@127.0.0.1:3306/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
        forbiddenLeak: 'secret-mysql',
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          CORS_ORIGIN: 'ftp://bad-origin.example/path',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
        forbiddenLeak: 'secret-pg',
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          CORS_ORIGIN: 'http://localhost:3000/trailing-path',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
        forbiddenLeak: 'trailing-path',
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
        },
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: 'not!valid!base64!secret',
        },
        forbiddenLeak: 'not!valid!base64!secret',
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          TOTP_ENCRYPTION_KEY_PREVIOUS: Buffer.alloc(16, 4).toString('base64'),
        },
        forbiddenLeak: Buffer.alloc(16, 4).toString('base64'),
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          TRUST_PROXY: 'true',
        },
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          TRUST_PROXY: '10.0.0.1/33',
        },
      },
      {
        env: {
          NODE_ENV: 'test',
          PORT: '4000',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          TRUST_PROXY: '127.0.0.1,',
        },
      },
      {
        env: {
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          AUTH_PURGE_INTERVAL_MS: '-1',
        },
      },
      {
        env: {
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          AUTH_PURGE_INTERVAL_MS: '6h',
        },
      },
      {
        env: {
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          AUDIT_VERIFY_INTERVAL_MS: '-5',
        },
      },
      {
        env: {
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://app:secret-pg@127.0.0.1:5432/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
          AUDIT_VERIFY_INTERVAL_MS: 'not-an-int',
        },
      },
    ];

    for (const testCase of invalidCases) {
      assert.throws(
        () => validateBootEnv(testCase.env),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          if (testCase.forbiddenLeak) {
            assert.equal(err.message.includes(testCase.forbiddenLeak), false);
          }
          return true;
        }
      );
    }
  });

  it('exits with code 1 when started with missing or invalid environment variables', async () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_ENV;
    delete cleanEnv.DATABASE_URL;
    delete cleanEnv.PORT;
    delete cleanEnv.CORS_ORIGIN;
    delete cleanEnv.TOTP_ENCRYPTION_KEY;
    delete cleanEnv.TOTP_ENCRYPTION_KEY_PREVIOUS;
    delete cleanEnv.TRUST_PROXY;

    await assert.rejects(
      execFileAsync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: API_DIR,
        env: {
          ...cleanEnv,
          NODE_ENV: 'production',
          CORS_ORIGIN: 'http://localhost:3000',
          DATABASE_URL: 'postgresql://app:placeholder@127.0.0.1:5432/hadeer_test',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      }),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string; stdout?: string };
        assert.equal(execErr.code, 1);
        return true;
      }
    );

    await assert.rejects(
      execFileAsync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: API_DIR,
        env: {
          ...cleanEnv,
          DATABASE_URL: 'postgresql://app:placeholder@127.0.0.1:5432/hadeer_test',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      }),
      (err: unknown) => {
        const execErr = err as { code?: number };
        assert.equal(execErr.code, 1);
        return true;
      }
    );

    await assert.rejects(
      execFileAsync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: API_DIR,
        env: {
          ...cleanEnv,
          NODE_ENV: 'test',
          DATABASE_URL: 'mysql://app:never-leak-this-secret@127.0.0.1:3306/db',
          TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
        },
      }),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string; stdout?: string };
        assert.equal(execErr.code, 1);
        assert.equal((execErr.stderr ?? '').includes('never-leak-this-secret'), false);
        assert.equal((execErr.stdout ?? '').includes('never-leak-this-secret'), false);
        return true;
      }
    );

    const invalidShortKey = Buffer.alloc(16, 9).toString('base64');
    await assert.rejects(
      execFileAsync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: API_DIR,
        env: {
          ...cleanEnv,
          NODE_ENV: 'test',
          DATABASE_URL: 'postgresql://app:placeholder@127.0.0.1:5432/hadeer_test',
          TOTP_ENCRYPTION_KEY: invalidShortKey,
        },
      }),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string; stdout?: string };
        assert.equal(execErr.code, 1);
        assert.equal((execErr.stderr ?? '').includes(invalidShortKey), false);
        assert.equal((execErr.stdout ?? '').includes(invalidShortKey), false);
        return true;
      }
    );
  });

  it('loads root .env PORT=4999 via module-relative path even when launched from another cwd', async () => {
    const fakeRepoRoot = mkdtempSync(join(tmpdir(), 'hadeer-env-root-'));
    const unrelatedCwd = mkdtempSync(join(tmpdir(), 'hadeer-other-cwd-'));
    tempDirs.push(fakeRepoRoot, unrelatedCwd);

    writeFileSync(
      join(fakeRepoRoot, 'package.json'),
      JSON.stringify({ name: 'temp-root', private: true, workspaces: ['apps/api', 'packages/*'] })
    );
    writeFileSync(
      join(fakeRepoRoot, '.env'),
      [
        'NODE_ENV=test',
        'PORT=4999',
        'DATABASE_URL=postgresql://app:placeholder@127.0.0.1:5432/hadeer_test',
        'CORS_ORIGIN=http://localhost:3000',
        `TOTP_ENCRYPTION_KEY=${VALID_TOTP_KEY_B64}`,
      ].join('\n')
    );

    const tempApiDir = join(fakeRepoRoot, 'apps', 'api');
    mkdirSync(tempApiDir, { recursive: true });
    cpSync(join(API_DIR, 'src'), join(tempApiDir, 'src'), { recursive: true });
    cpSync(join(API_DIR, 'package.json'), join(tempApiDir, 'package.json'));

    const junctionType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(fakeRepoRoot, 'node_modules'), junctionType);
    symlinkSync(join(REPO_ROOT, 'packages'), join(fakeRepoRoot, 'packages'), junctionType);

    const childEnv = { ...process.env };
    delete childEnv.NODE_ENV;
    delete childEnv.PORT;
    delete childEnv.DATABASE_URL;
    delete childEnv.CORS_ORIGIN;
    delete childEnv.TOTP_ENCRYPTION_KEY;
    delete childEnv.TOTP_ENCRYPTION_KEY_PREVIOUS;
    delete childEnv.TRUST_PROXY;

    const child = spawn(
      process.execPath,
      ['--import', TSX_IMPORT_URL, join(tempApiDir, 'src', 'index.ts')],
      {
        cwd: unrelatedCwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    try {
      await waitForHealth('http://127.0.0.1:4999');

      const healthRes = await fetch('http://127.0.0.1:4999/api/v1/health');
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { status: 'ok' });

      const notFoundRes = await fetch('http://127.0.0.1:4999/api/v1/does-not-exist');
      assert.equal(notFoundRes.status, 404);
      assert.deepEqual(await notFoundRes.json(), {
        error: {
          code: 'NOT_FOUND',
          message: 'Route not found.',
        },
      });
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\nstderr: ${stderr}`);
    } finally {
      await killProcessTree(child);
    }
  });

  it('deduplicates shutdown signals, closes server/connections/DB, and exits 0', async () => {
    let closeCalls = 0;
    let closeAllCalls = 0;
    let closeIdleCalls = 0;
    let closeDbCalls = 0;
    const exitCodes: number[] = [];

    const shutdown = createShutdownHandler({
      server: {
        close(cb) {
          closeCalls += 1;
          setTimeout(() => cb?.(), 10);
          return this as never;
        },
        closeAllConnections() {
          closeAllCalls += 1;
        },
        closeIdleConnections() {
          closeIdleCalls += 1;
        },
      },
      closeDatabase: async () => {
        closeDbCalls += 1;
      },
      exit: (code) => exitCodes.push(code),
      log: () => {},
      logError: () => {},
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

    assert.equal(closeCalls, 1);
    assert.equal(closeIdleCalls, 1);
    assert.equal(closeAllCalls, 1);
    assert.equal(closeDbCalls, 1);
    assert.deepEqual(exitCodes, [0]);
  });

  it('logs fatal error without masking it when cleanup throws and exits with code 1', async () => {
    const errors: string[] = [];
    const exitCodes: number[] = [];

    const shutdown = createShutdownHandler({
      server: {
        close(cb) {
          cb?.();
          return this as never;
        },
        closeAllConnections() {},
      },
      closeDatabase: async () => {
        throw new Error('pool close failed');
      },
      exit: (code) => exitCodes.push(code),
      log: () => {},
      logError: (msg) => errors.push(msg),
    });

    await shutdown('uncaughtException', new Error('fatal boom'));

    assert.equal(
      errors.some((m) => m.includes('fatal boom')),
      true
    );
    assert.equal(
      errors.some((m) => m.includes('pool close failed')),
      true
    );
    assert.deepEqual(exitCodes, [1]);
  });

  it('forces exit 1 when graceful shutdown exceeds timeout', async () => {
    const exitCodes: number[] = [];
    let closeAllCalls = 0;

    const shutdown = createShutdownHandler({
      server: {
        close() {
          return this as never;
        },
        closeAllConnections() {
          closeAllCalls += 1;
        },
      },
      closeDatabase: async () => {},
      exit: (code) => exitCodes.push(code),
      timeoutMs: 30,
      log: () => {},
      logError: () => {},
    });

    void shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(closeAllCalls, 1);
    assert.deepEqual(exitCodes, [1]);
  });

  it('still calls closeDatabase and exits 1 when server.close fails during signal shutdown', async () => {
    let closeDbCalls = 0;
    const errors: string[] = [];
    const exitCodes: number[] = [];

    const shutdown = createShutdownHandler({
      server: {
        close(cb) {
          cb?.(new Error('server close failure'));
          return this as never;
        },
        closeAllConnections() {},
      },
      closeDatabase: async () => {
        closeDbCalls += 1;
      },
      exit: (code) => exitCodes.push(code),
      log: () => {},
      logError: (msg) => errors.push(msg),
    });

    await shutdown('SIGTERM');

    assert.equal(closeDbCalls, 1);
    assert.equal(
      errors.some((m) => m.includes('server close failure')),
      true
    );
    assert.deepEqual(exitCodes, [1]);
  });

  it('redacts connection strings and credentials in formatSafeError', () => {
    const formatted = formatSafeError(
      new Error(
        'connect failed for postgresql://app:super-secret@127.0.0.1:5432/hadeer password=abc'
      )
    );
    assert.equal(formatted.includes('super-secret'), false);
    assert.equal(formatted.includes('password=abc'), false);
    assert.equal(formatted.includes('postgresql://[REDACTED]'), true);
  });

  it('F2: fires periodic purge scheduler when enabled, prevents overlaps, logs safely, skips when 0, and clears on shutdown', async () => {
    mock.timers.enable({ apis: ['setInterval'] });

    const logChunks: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        logChunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const testLogger = createLogger({ destination: sink });

    // 1. Interval 0 disables scheduler completely
    let disabledCalls = 0;
    const disabledHandle = startAuthPurgeScheduler({
      intervalMs: 0,
      logger: testLogger,
      runPurge: async () => {
        disabledCalls += 1;
        return { deletedSessions: 0, deletedMfaChallenges: 0, deletedRateLimitAttempts: 0 };
      },
    });
    assert.equal(disabledHandle.active, false);
    mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(disabledCalls, 0);

    // 2. Fires when enabled, prevents overlapping runs, and logs deleted counts / safe error only
    let callCount = 0;
    let resolveSlowRun!: (value: {
      deletedSessions: number;
      deletedMfaChallenges: number;
      deletedRateLimitAttempts: number;
    }) => void;

    const scheduler = startAuthPurgeScheduler({
      intervalMs: 1_000,
      logger: testLogger,
      runPurge: async () => {
        callCount += 1;
        if (callCount === 1) {
          return await new Promise((resolveDone) => {
            resolveSlowRun = resolveDone;
          });
        }
        const secretErr = new Error('postgresql://app:do-not-leak@127.0.0.1:5432/db details');
        secretErr.name = 'DatabasePurgeError';
        (secretErr as Error & { code: string }).code = '57P01';
        throw secretErr;
      },
    });
    assert.equal(scheduler.active, true);

    // Tick twice while run #1 is still pending -> overlap must be skipped
    mock.timers.tick(1_000);
    assert.equal(callCount, 1);
    mock.timers.tick(1_000);
    assert.equal(callCount, 1);

    resolveSlowRun({
      deletedSessions: 3,
      deletedMfaChallenges: 2,
      deletedRateLimitAttempts: 5,
    });
    await new Promise<void>((r) => setImmediate(r));

    // Tick #3 triggers failure path -> logs only safe error metadata
    mock.timers.tick(1_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(callCount, 2);

    // 3. Shutdown handler clears interval so subsequent ticks never fire
    const exitCodes: number[] = [];
    const shutdown = createShutdownHandler({
      server: {
        close(cb) {
          cb?.();
          return this as never;
        },
        closeAllConnections() {},
      },
      closeDatabase: async () => {},
      stopPurgeScheduler: () => scheduler.stop(),
      exit: (code) => exitCodes.push(code),
      log: () => {},
      logError: () => {},
    });
    await shutdown('SIGTERM');
    assert.deepEqual(exitCodes, [0]);

    mock.timers.tick(5_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(callCount, 2);

    const rawLogText = logChunks.join('');
    assert.equal(rawLogText.includes('do-not-leak'), false);
    assert.equal(rawLogText.includes('postgresql://'), false);

    const entries = rawLogText
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(entries.length, 2);
    assert.deepEqual(
      {
        event: entries[0]?.event,
        deletedSessions: entries[0]?.deletedSessions,
        deletedMfaChallenges: entries[0]?.deletedMfaChallenges,
        deletedRateLimitAttempts: entries[0]?.deletedRateLimitAttempts,
      },
      {
        event: 'auth_purge_completed',
        deletedSessions: 3,
        deletedMfaChallenges: 2,
        deletedRateLimitAttempts: 5,
      }
    );
    assert.equal(entries[1]?.event, 'auth_purge_failed');
    assert.deepEqual(entries[1]?.err, { name: 'DatabasePurgeError', code: '57P01' });
  });

  it('AIR-04: invokes audit verifier, respects 0, skips overlaps, unrefs/clears on shutdown, and logs tamper/error loudly', async () => {
    mock.timers.enable({ apis: ['setInterval'] });

    const originalSetInterval = globalThis.setInterval;
    let unrefCalled = false;
    mock.method(
      globalThis,
      'setInterval',
      ((...args: Parameters<typeof setInterval>) => {
        const handle = originalSetInterval(...args);
        if (handle && typeof handle === 'object' && typeof handle.unref === 'function') {
          const origUnref = handle.unref.bind(handle);
          handle.unref = () => {
            unrefCalled = true;
            return origUnref();
          };
        }
        return handle;
      }) as typeof setInterval
    );

    const logChunks: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        logChunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const testLogger = createLogger({ destination: sink });

    // 1. Interval 0 disables scheduler completely
    let disabledCalls = 0;
    const disabledHandle = startAuditVerifyScheduler({
      intervalMs: 0,
      logger: testLogger,
      runVerify: async () => {
        disabledCalls += 1;
        return {
          isValid: true,
          checkedCount: 0n,
          firstSequence: null,
          lastSequence: null,
          headHash: null,
          brokenSequence: null,
          failureReason: null,
        };
      },
    });
    assert.equal(disabledHandle.active, false);
    mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(disabledCalls, 0);

    // 2. Fires verifier, skips overlaps, and logs valid / tamper / exception cleanly
    let callCount = 0;
    let resolveSlowRun!: (value: {
      isValid: boolean;
      checkedCount: bigint;
      firstSequence: bigint | null;
      lastSequence: bigint | null;
      headHash: string | null;
      brokenSequence: bigint | null;
      failureReason: string | null;
    }) => void;

    const scheduler = startAuditVerifyScheduler({
      intervalMs: 2_000,
      logger: testLogger,
      runVerify: async () => {
        callCount += 1;
        if (callCount === 1) {
          return await new Promise((resolveDone) => {
            resolveSlowRun = resolveDone;
          });
        }
        if (callCount === 2) {
          return {
            isValid: false,
            checkedCount: 12n,
            firstSequence: 1n,
            lastSequence: 12n,
            headHash: 'a'.repeat(64),
            brokenSequence: 9n,
            failureReason: 'current_hash mismatch at sequence_number 9',
          };
        }
        const secretErr = new Error('postgresql://app:audit-secret@127.0.0.1:5432/db');
        secretErr.name = 'AuditVerifyConnectionError';
        (secretErr as Error & { code: string }).code = '08006';
        throw secretErr;
      },
    });
    assert.equal(scheduler.active, true);
    assert.equal(unrefCalled, true);

    // Tick #1 + overlapping Tick #2 while #1 is still running
    mock.timers.tick(2_000);
    assert.equal(callCount, 1);
    mock.timers.tick(2_000);
    assert.equal(callCount, 1);

    resolveSlowRun({
      isValid: true,
      checkedCount: 10n,
      firstSequence: 1n,
      lastSequence: 10n,
      headHash: '0'.repeat(64),
      brokenSequence: null,
      failureReason: null,
    });
    await new Promise<void>((r) => setImmediate(r));

    // Call #2 -> integrity tamper alert (fatal level 60)
    mock.timers.tick(2_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(callCount, 2);

    // Call #3 -> exception caught & logged safely (error level 50, zero secret leak)
    mock.timers.tick(2_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(callCount, 3);

    // 3. Shutdown handler stops scheduler timer cleanly
    const exitCodes: number[] = [];
    const shutdown = createShutdownHandler({
      server: {
        close(cb) {
          cb?.();
          return this as never;
        },
        closeAllConnections() {},
      },
      closeDatabase: async () => {},
      stopAuditVerifyScheduler: () => scheduler.stop(),
      exit: (code) => exitCodes.push(code),
      log: () => {},
      logError: () => {},
    });
    await shutdown('SIGTERM');
    assert.deepEqual(exitCodes, [0]);

    mock.timers.tick(10_000);
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(callCount, 3);

    const rawLogText = logChunks.join('');
    assert.equal(rawLogText.includes('audit-secret'), false);
    assert.equal(rawLogText.includes('postgresql://'), false);

    const entries = rawLogText
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]?.event, 'audit_verify_completed');
    assert.equal(entries[0]?.isValid, true);
    assert.equal(entries[0]?.checkedCount, '10');
    assert.equal(entries[1]?.level, 60);
    assert.equal(entries[1]?.event, 'audit_verify_tamper_detected');
    assert.equal(entries[1]?.isValid, false);
    assert.equal(entries[1]?.brokenSequence, '9');
    assert.equal(entries[2]?.level, 50);
    assert.equal(entries[2]?.event, 'audit_verify_failed');
    assert.deepEqual(entries[2]?.err, { name: 'AuditVerifyConnectionError', code: '08006' });
  });
});
