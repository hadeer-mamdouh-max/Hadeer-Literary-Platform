import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import {
  parseAdminCliArgs,
  readPasswordFromStdin,
  resolveBreakglassOperatorMetadata,
  runAdminCredentialCli,
  runAdminCredentialCliMain,
} from '../src/cli/admin-credential-cli.js';
import { closeDb, getPool } from '@hadeer/db';

const execFileAsync = promisify(execFile);
const API_DIR = resolve(__dirname, '..');
const REPO_ROOT = resolve(API_DIR, '../..');

describe('Admin Credential CLIs (p4_3 admin:mfa-reset & bootstrap admin:set-password)', () => {
  it('validates explicit targeting rules, rejects missing/conflicting/duplicate targets and --password flags', () => {
    assert.throws(() => parseAdminCliArgs([]), /Missing target flag/i);
    assert.throws(
      () => parseAdminCliArgs(['--email', 'a@example.com', '--user-id', '11111111-1111-4111-8111-111111111111']),
      /Conflicting target flags/i
    );
    assert.throws(
      () => parseAdminCliArgs(['--email', 'a@example.com', '--email', 'b@example.com']),
      /duplicate/i
    );
    assert.throws(
      () => parseAdminCliArgs(['--email', 'a@example.com', '--password', 'SuperSecret123!']),
      /forbidden/i
    );
    assert.throws(
      () => parseAdminCliArgs(['--email', 'a@example.com', '--password=SuperSecret123!']),
      /forbidden/i
    );
    assert.throws(() => parseAdminCliArgs(['--user-id', 'not-a-uuid']), /canonical UUID/i);
    assert.throws(() => parseAdminCliArgs(['--email', 'not-an-email']), /Invalid "--email"/i);
    assert.throws(() => parseAdminCliArgs(['--unknown-flag']), /Unsupported CLI argument/i);

    const parsedEmail = parseAdminCliArgs(['  --email=Owner@Example.COM '.trim(), '--yes']);
    assert.deepEqual(parsedEmail, {
      target: { by: 'email', email: 'owner@example.com' },
      yes: true,
    });

    const parsedId = parseAdminCliArgs([
      '--user-id',
      '11111111-2222-4333-8444-555555555555',
    ]);
    assert.deepEqual(parsedId, {
      target: { by: 'userId', userId: '11111111-2222-4333-8444-555555555555' },
      yes: false,
    });
  });

  it('reads piped stdin safely and suppresses echo on interactive TTY without logging passwords', async () => {
    const piped = new PassThrough();
    piped.end('Piped-Strong-Password#2026\n');
    const pipedStderr = new PassThrough();
    const pipedResult = await readPasswordFromStdin(piped, pipedStderr);
    assert.equal(pipedResult, 'Piped-Strong-Password#2026');

    const rawModeHistory: boolean[] = [];
    let stderrOutput = '';
    const ttyStream = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(mode: boolean) {
        rawModeHistory.push(mode);
      },
    });
    const stderrCapture = new PassThrough();
    stderrCapture.on('data', (chunk: Buffer) => {
      stderrOutput += chunk.toString('utf8');
    });

    const ttyPromise = readPasswordFromStdin(ttyStream, stderrCapture, 'Password: ');
    ttyStream.write('SecretX\x7f-2026!\r');
    const ttyResult = await ttyPromise;
    assert.equal(ttyResult, 'Secret-2026!');
    assert.deepEqual(rawModeHistory, [true, false]);
    assert.equal(stderrOutput.includes('Secret-2026!'), false);
  });

  it('requires --yes before writing and rejects READER accounts without performing DB mutations', async () => {
    const originalDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://app:cli-secret-pw@127.0.0.1:5432/hadeer_test';
    const pool = getPool(process.env.DATABASE_URL);

    let writeQueries = 0;
    const origQuery = pool.query.bind(pool);
    (pool as unknown as { query: typeof pool.query }).query = (async (sql: unknown) => {
      const text = String(sql);
      if (text.includes('FROM public.users u')) {
        return {
          rows: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              email: 'staff@example.com',
              person_id: null,
              user_type: 'STAFF',
              account_status: 'ACTIVE',
              password_hash: null,
              totp_secret_encrypted: null,
              is_platform_owner: true,
              roles: [],
            },
          ],
        };
      }
      writeQueries += 1;
      return { rows: [] };
    }) as typeof pool.query;

    try {
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const makeOut = (bucket: string[]) =>
        Object.assign(new PassThrough(), {
          write(chunk: Buffer | string) {
            bucket.push(String(chunk));
            return true;
          },
        });

      const dryRun = await runAdminCredentialCli(
        'mfa-reset',
        ['--email', 'staff@example.com'],
        {
          stdin: new PassThrough(),
          stdout: makeOut(stdoutChunks),
          stderr: makeOut(stderrChunks),
        }
      );

      assert.equal(dryRun.executed, false);
      assert.equal(writeQueries, 0);
      assert.ok(stdoutChunks.join('').includes('staff@example.com'));
      assert.ok(stderrChunks.join('').includes('--yes'));
    } finally {
      (pool as unknown as { query: typeof pool.query }).query = origQuery;
      await closeDb();
      if (originalDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDbUrl;
      }
    }
  });

  it('rejects READER accounts without performing DB mutations for both mfa-reset and set-password', async () => {
    const originalDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://app:cli-secret-pw@127.0.0.1:5432/hadeer_test';
    const pool = getPool(process.env.DATABASE_URL);

    let writeQueries = 0;
    const origQuery = pool.query.bind(pool);
    (pool as unknown as { query: typeof pool.query }).query = (async (sql: unknown) => {
      const text = String(sql);
      if (text.includes('FROM public.users u')) {
        return {
          rows: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              email: 'reader@example.com',
              person_id: '33333333-3333-4333-8333-333333333333',
              user_type: 'READER',
              account_status: 'ACTIVE',
              password_hash: null,
              totp_secret_encrypted: null,
              is_platform_owner: false,
              roles: ['READER'],
            },
          ],
        };
      }
      writeQueries += 1;
      return { rows: [] };
    }) as typeof pool.query;

    try {
      for (const mode of ['mfa-reset', 'set-password'] as const) {
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        const makeOut = (bucket: string[]) =>
          Object.assign(new PassThrough(), {
            write(chunk: Buffer | string) {
              bucket.push(String(chunk));
              return true;
            },
          });

        await assert.rejects(
          () =>
            runAdminCredentialCli(mode, ['--email', 'reader@example.com'], {
              stdin: new PassThrough(),
              stdout: makeOut(stdoutChunks),
              stderr: makeOut(stderrChunks),
            }),
          /READER accounts are not eligible/i
        );
      }
      assert.equal(writeQueries, 0);
    } finally {
      (pool as unknown as { query: typeof pool.query }).query = origQuery;
      await closeDb();
      if (originalDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDbUrl;
      }
    }
  });

  it('sanitizes breakglass operator metadata, strips control chars, bounds to 128 chars, and falls back when os.userInfo throws', () => {
    const cleaned = resolveBreakglassOperatorMetadata({
      userInfo: () => ({ username: `\u0000\u001f  op\u007f\u0085-admin-${'x'.repeat(200)}` }),
      hostname: () => `\nprod\t-host-${'h'.repeat(200)}\r`,
      env: {},
      now: () => new Date('2026-12-30T12:00:00.000Z'),
    });
    assert.equal(cleaned.operatorUsername.length, 128);
    assert.equal(cleaned.operatorUsername.startsWith('op-admin-'), true);
    assert.equal(cleaned.operatorHostname.length, 128);
    assert.equal(cleaned.operatorHostname.startsWith('prod\t-host-') === false, true);
    assert.equal(cleaned.operatorHostname.startsWith('prod-host-'), true);
    assert.equal(cleaned.executedAt, '2026-12-30T12:00:00.000Z');

    const fallbackUser = resolveBreakglassOperatorMetadata({
      userInfo: () => {
        throw new Error('no passwd entry');
      },
      hostname: () => 'bastion-01',
      env: { USER: 'ci-operator' },
      now: () => new Date('2026-12-30T12:05:00.000Z'),
    });
    assert.equal(fallbackUser.operatorUsername, 'ci-operator');

    const fallbackWindows = resolveBreakglassOperatorMetadata({
      userInfo: () => {
        throw new Error('no passwd entry');
      },
      hostname: () => 'win-host',
      env: { USERNAME: 'win-ops' },
    });
    assert.equal(fallbackWindows.operatorUsername, 'win-ops');

    const fallbackUnknown = resolveBreakglassOperatorMetadata({
      userInfo: () => {
        throw new Error('no passwd entry');
      },
      hostname: () => '   ',
      env: {},
    });
    assert.equal(fallbackUnknown.operatorUsername, 'unknown');
    assert.equal(fallbackUnknown.operatorHostname, 'unknown');
  });

  it('records sanitized operator metadata on all three auth.breakglass.* audit events and exits 0 on valid read-only preview', async () => {
    const originalDbUrl = process.env.DATABASE_URL;
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    process.env.DATABASE_URL = 'postgresql://app:cli-secret-pw@127.0.0.1:5432/hadeer_test';
    const pool = getPool(process.env.DATABASE_URL);

    const staffRow = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'staff@example.com',
      person_id: null,
      user_type: 'STAFF',
      account_status: 'ACTIVE',
      password_hash: 'existing-hash',
      totp_secret_encrypted: 'encrypted-totp',
      is_platform_owner: true,
      roles: ['ADMIN'],
    };

    const capturedAuditCalls: Array<{
      actorType: unknown;
      action: unknown;
      payload: Record<string, unknown>;
    }> = [];

    const origQuery = pool.query.bind(pool);
    const origConnect = pool.connect.bind(pool);

    (pool as unknown as { query: typeof pool.query }).query = (async (sql: unknown) => {
      const text = String(sql);
      if (text.includes('FROM public.users u')) {
        return { rows: [staffRow] };
      }
      return { rows: [] };
    }) as typeof pool.query;

    (pool as unknown as { connect: typeof pool.connect }).connect = (async () => ({
      async query(sql: unknown, values: unknown[] = []) {
        const text = String(sql);
        if (text.includes('FROM public.users u')) {
          return { rows: [staffRow] };
        }
        if (text.includes('FROM public.audit_append(')) {
          const payload = JSON.parse(String(values[5] ?? '{}')) as Record<string, unknown>;
          capturedAuditCalls.push({
            actorType: values[1],
            action: values[2],
            payload,
          });
          return {
            rows: [
              {
                sequence_number: String(capturedAuditCalls.length),
                occurred_at: new Date(),
                actor_user_id: values[0],
                actor_type: values[1],
                action: values[2],
                entity_type: values[3],
                entity_id: values[4],
                payload_snapshot: payload,
                ip_address: values[6],
                user_agent: values[7],
                previous_hash: '0'.repeat(64),
                current_hash: 'a'.repeat(64),
              },
            ],
          };
        }
        if (text.includes('UPDATE public.sessions')) {
          return { rows: [{ id: 'sess-1' }] };
        }
        return { rows: [] };
      },
      release() {},
    })) as unknown as typeof pool.connect;

    try {
      // 1. Full --yes execution emits operator metadata on all three auth.breakglass.* events
      const stdin = new PassThrough();
      stdin.end('Strong-Breakglass-Pass#2026\n');
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const makeOut = (bucket: string[]) =>
        Object.assign(new PassThrough(), {
          write(chunk: Buffer | string) {
            bucket.push(String(chunk));
            return true;
          },
        });

      const executed = await runAdminCredentialCli(
        'mfa-reset',
        ['--email', 'staff@example.com', '--yes'],
        {
          stdin,
          stdout: makeOut(stdoutChunks),
          stderr: makeOut(stderrChunks),
        }
      );

      assert.equal(executed.executed, true);
      assert.deepEqual(
        capturedAuditCalls.map((c) => c.action),
        [
          'auth.breakglass.password_reset',
          'auth.breakglass.totp_disabled',
          'auth.breakglass.sessions_revoked',
        ]
      );
      for (const call of capturedAuditCalls) {
        assert.equal(call.actorType, 'SYSTEM_INTERNAL');
        assert.equal(typeof call.payload.operatorUsername, 'string');
        assert.ok(
          (call.payload.operatorUsername as string).length > 0 &&
            (call.payload.operatorUsername as string).length <= 128
        );
        assert.equal(typeof call.payload.operatorHostname, 'string');
        assert.ok(
          (call.payload.operatorHostname as string).length > 0 &&
            (call.payload.operatorHostname as string).length <= 128
        );
        assert.equal(typeof call.payload.executedAt, 'string');
        assert.equal(Number.isNaN(Date.parse(call.payload.executedAt as string)), false);
      }

      // 2. Valid preview via runAdminCredentialCliMain exits cleanly with exitCode 0
      // (Reuses currently open mocked pool; closeDb() runs in runAdminCredentialCliMain's finally block.)
      process.argv = ['node', 'admin-mfa-reset', '--email', 'staff@example.com'];
      process.exitCode = undefined;
      await runAdminCredentialCliMain('mfa-reset');
      assert.equal(process.exitCode ?? 0, 0);

      // 3. Invalid CLI flags via runAdminCredentialCliMain still exit 1
      process.argv = ['node', 'admin-mfa-reset', '--unknown-flag'];
      process.exitCode = undefined;
      await runAdminCredentialCliMain('mfa-reset');
      assert.equal(process.exitCode, 1);
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
      (pool as unknown as { query: typeof pool.query }).query = origQuery;
      (pool as unknown as { connect: typeof pool.connect }).connect = origConnect;
      await closeDb();
      if (originalDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDbUrl;
      }
    }
  });

  it('wires direct node CLI scripts in both root and @hadeer/api package.json and rejects invalid CLI flags cleanly', async () => {
    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const apiPkg = JSON.parse(readFileSync(resolve(API_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };

    assert.equal(apiPkg.scripts?.['admin:mfa-reset'], 'node dist/cli/admin-mfa-reset.js');
    assert.equal(apiPkg.scripts?.['admin:set-password'], 'node dist/cli/admin-set-password.js');
    assert.equal(rootPkg.scripts?.['admin:mfa-reset'], 'node apps/api/dist/cli/admin-mfa-reset.js');
    assert.equal(
      rootPkg.scripts?.['admin:mfa-reset:dev'],
      'node --import tsx apps/api/src/cli/admin-mfa-reset.ts'
    );
    assert.equal(
      rootPkg.scripts?.['admin:set-password'],
      'node apps/api/dist/cli/admin-set-password.js'
    );
    assert.equal(
      rootPkg.scripts?.['admin:set-password:dev'],
      'node --import tsx apps/api/src/cli/admin-set-password.ts'
    );

    // Compiled dist entrypoint rejects --password flag cleanly with exit code 1
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [resolve(API_DIR, 'dist/cli/admin-mfa-reset.js'), '--email', 'staff@example.com', '--password', 'leak'],
        {
          cwd: API_DIR,
          env: {
            ...process.env,
            DATABASE_URL: 'postgresql://app:cli-secret-pw@127.0.0.1:1/hadeer_test',
          },
        }
      ),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string };
        assert.equal(execErr.code, 1);
        assert.match(execErr.stderr ?? '', /forbidden/i);
        assert.equal((execErr.stderr ?? '').includes('cli-secret-pw'), false);
        return true;
      }
    );

    // Root :dev entrypoint resolves tsx from repository root cleanly
    await assert.rejects(
      execFileAsync(
        process.execPath,
        ['--import', 'tsx', 'apps/api/src/cli/admin-mfa-reset.ts', '--email', 'staff@example.com', '--password', 'leak'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            DATABASE_URL: 'postgresql://app:cli-secret-pw@127.0.0.1:1/hadeer_test',
          },
        }
      ),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string };
        assert.equal(execErr.code, 1);
        assert.match(execErr.stderr ?? '', /forbidden/i);
        return true;
      }
    );
  });
});
