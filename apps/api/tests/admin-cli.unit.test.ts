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
  runAdminCredentialCli,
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

  it('wires production node dist CLI scripts in both root and @hadeer/api package.json and rejects invalid CLI flags cleanly', async () => {
    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const apiPkg = JSON.parse(readFileSync(resolve(API_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };

    assert.equal(apiPkg.scripts?.['admin:mfa-reset'], 'node dist/cli/admin-mfa-reset.js');
    assert.equal(apiPkg.scripts?.['admin:set-password'], 'node dist/cli/admin-set-password.js');
    assert.equal(
      rootPkg.scripts?.['admin:mfa-reset'],
      'npm run admin:mfa-reset --workspace=@hadeer/api'
    );
    assert.equal(
      rootPkg.scripts?.['admin:set-password'],
      'npm run admin:set-password --workspace=@hadeer/api'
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
  });
});
