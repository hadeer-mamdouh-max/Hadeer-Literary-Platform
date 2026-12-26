import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadMaintenanceEnv, resolveMaintenanceRepoRoot } from '../src/maintenance.js';

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('@hadeer/db maintenance CLI environment loading (F1) & non-devDependencies execution (F6)', () => {
  const tempDirs: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it('resolves monorepo root and loads .env identically from both src and dist directories without overriding exported DATABASE_URL', () => {
    const fakeRepo = mkdtempSync(join(tmpdir(), 'hadeer-maint-root-'));
    tempDirs.push(fakeRepo);

    writeFileSync(
      join(fakeRepo, 'package.json'),
      JSON.stringify({ name: 'fake-root', private: true, workspaces: ['packages/*'] })
    );
    writeFileSync(
      join(fakeRepo, '.env'),
      'DATABASE_URL=postgresql://app:from-root-env@127.0.0.1:5432/hadeer_local\n'
    );

    const srcDir = join(fakeRepo, 'packages', 'db', 'src');
    const distDir = join(fakeRepo, 'packages', 'db', 'dist');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });

    expect(resolveMaintenanceRepoRoot(srcDir)).toBe(fakeRepo);
    expect(resolveMaintenanceRepoRoot(distDir)).toBe(fakeRepo);

    delete process.env.DATABASE_URL;
    loadMaintenanceEnv(distDir);
    expect(process.env.DATABASE_URL).toBe(
      'postgresql://app:from-root-env@127.0.0.1:5432/hadeer_local'
    );

    process.env.DATABASE_URL = 'postgresql://app:already-set@127.0.0.1:5432/override';
    loadMaintenanceEnv(srcDir);
    expect(process.env.DATABASE_URL).toBe('postgresql://app:already-set@127.0.0.1:5432/override');
  });

  it('defines production maintenance:purge without tsx and emits dist/maintenance.js', async () => {
    const pkgJson = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };

    expect(pkgJson.scripts?.['maintenance:purge']).toBe('node dist/maintenance.js');
    expect(pkgJson.scripts?.['maintenance:purge:dev']).toBe('tsx src/maintenance.ts');

    // Run compiled dist/maintenance.js with invalid port (no live DB mutation) and verify it fails cleanly
    // due to connection refusal rather than missing tsx or missing module-relative env loader.
    const cleanEnv = { ...process.env };
    delete cleanEnv.DATABASE_URL;

    await expect(
      execFileAsync(process.execPath, [join(PACKAGE_DIR, 'dist', 'maintenance.js')], {
        cwd: tmpdir(),
        env: {
          ...cleanEnv,
          DATABASE_URL: 'postgresql://app:pw@127.0.0.1:1/nonexistent_db',
        },
      })
    ).rejects.toMatchObject({
      code: 1,
    });
  });
});
