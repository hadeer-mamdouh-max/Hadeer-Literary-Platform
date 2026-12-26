import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { assertArgon2Supported, validateBootEnv } from '../src/config/env.js';
import { createShutdownHandler, formatSafeError } from '../src/index.js';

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

    const testEnv = validateBootEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://app:top-secret-password@127.0.0.1:5432/hadeer',
      TOTP_ENCRYPTION_KEY: VALID_TOTP_KEY_B64,
      TRUST_PROXY: '127.0.0.1, 10.0.0.0/8, ::1',
    });
    assert.equal(testEnv.secureCookies, false);
    assert.deepEqual(testEnv.trustProxy, ['127.0.0.1', '10.0.0.0/8', '::1']);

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
});
