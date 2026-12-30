import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUTH_AUDIT_EVENTS, normalizeEmail } from '@hadeer/types';
import { schema } from '../src/schema/index.js';

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(PACKAGE_DIR, '../..');
const MIGRATION_0007_PATH = resolve(PACKAGE_DIR, 'drizzle/0007_auth_security_foundation.sql');
const MIGRATION_0008_PATH = resolve(PACKAGE_DIR, 'drizzle/0008_auth_hardening.sql');
const MIGRATION_0009_PATH = resolve(PACKAGE_DIR, 'drizzle/0009_auth_retention.sql');
const BOOTSTRAP_OWNER_PATH = resolve(PACKAGE_DIR, 'sql/bootstrap_platform_owner.sql');

describe('Batch C Auth Schema, Migration 0007, and Shared Contracts', () => {
  it('defines all four Batch C tables and normalized users email constraint in schema', () => {
    expect(schema.users).toBeDefined();
    expect(schema.userSessions).toBeDefined();
    expect(schema.userSessions.reauthenticatedAt).toBeDefined();
    expect(schema.mfaChallenges).toBeDefined();
    expect(schema.userTotpState).toBeDefined();
    expect(schema.authRateLimitAttempts).toBeDefined();
  });

  it('keeps 0007 migration compliant with email normalization, ON DELETE RESTRICT, and least privilege', () => {
    const sql = readFileSync(MIGRATION_0007_PATH, 'utf8');

    expect(sql).toContain('ADD CONSTRAINT "chk_users_email_normalized"');
    expect(sql).toContain('CHECK (email = LOWER(BTRIM(email)))');
    expect(sql).toContain('CREATE TABLE "public"."user_sessions"');
    expect(sql).toContain('"reauthenticated_at" timestamp with time zone');
    expect(sql).toContain('CREATE TABLE "public"."mfa_challenges"');
    expect(sql).toContain('CREATE TABLE "public"."user_totp_state"');
    expect(sql).toContain('CREATE TABLE "public"."auth_rate_limit_attempts"');

    // Historical / retention foreign keys must restrict deletion (N-01 alignment)
    expect(sql).toContain('"user_sessions_user_id_users_id_fk"');
    expect(sql).toContain('ON DELETE restrict');

    // Least privilege grants for app role
    expect(sql).toContain('REVOKE ALL PRIVILEGES ON TABLE');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.user_sessions TO app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.mfa_challenges TO app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.user_totp_state TO app;');
    expect(sql).toContain(
      'GRANT SELECT, INSERT, DELETE ON TABLE public.auth_rate_limit_attempts TO app;'
    );
  });

  it('exports exactly the five approved authentication audit event names', () => {
    expect(Object.values(AUTH_AUDIT_EVENTS)).toEqual([
      'auth.login.succeeded',
      'auth.login.failed',
      'auth.totp.enabled',
      'auth.totp.disabled',
      'auth.session.revoked',
      'auth.breakglass.password_reset',
      'auth.breakglass.totp_disabled',
      'auth.breakglass.sessions_revoked',
    ]);
  });

  it('normalizes email strictly by trim + lowercase without provider rewrites', () => {
    expect(normalizeEmail('  Reader.Name+Tag@Example.COM  ')).toBe('reader.name+tag@example.com');
    expect(() => normalizeEmail('invalid-email')).toThrow();
  });

  it('keeps 0008 hardening migration, bootstrap normalization, .npmrc, package.json engines, and .env.example consistent', () => {
    expect(schema.authRateLimitAttempts.attemptKind).toBeDefined();

    const sql0008 = readFileSync(MIGRATION_0008_PATH, 'utf8');
    expect(sql0008).toContain('ADD COLUMN "attempt_kind" varchar(16) DEFAULT \'failed\' NOT NULL');
    expect(sql0008).toContain("CHECK (scope IN ('login', 'login_ip', 'totp'))");
    expect(sql0008).toContain("CHECK (attempt_kind IN ('pending', 'failed'))");
    expect(sql0008).toContain('CREATE INDEX "idx_mfa_challenges_expires"');
    expect(sql0008).toContain('CREATE OR REPLACE FUNCTION public.purge_expired_auth_records()');
    expect(sql0008).toContain('SECURITY DEFINER');
    expect(sql0008).toContain('SET search_path = pg_catalog, public');
    expect(sql0008).toContain('consumed_at IS NOT NULL');
    expect(sql0008).toContain(
      'ALTER FUNCTION public.purge_expired_auth_records() OWNER TO migrator'
    );
    expect(sql0008).toContain(
      'REVOKE ALL ON FUNCTION public.purge_expired_auth_records() FROM PUBLIC'
    );
    expect(sql0008).toContain(
      'GRANT EXECUTE ON FUNCTION public.purge_expired_auth_records() TO app'
    );
    expect(sql0008).not.toContain('GRANT DELETE ON TABLE public.user_sessions');
    expect(sql0008).not.toContain('GRANT DELETE ON TABLE public.mfa_challenges');
    expect(sql0008).not.toContain('GRANT UPDATE ON TABLE public.auth_rate_limit_attempts');

    const bootstrapSql = readFileSync(BOOTSTRAP_OWNER_PATH, 'utf8');
    expect(bootstrapSql).toContain('v_email := pg_catalog.lower(pg_catalog.btrim(v_owner_email));');

    const npmrc = readFileSync(resolve(REPO_ROOT, '.npmrc'), 'utf8');
    expect(npmrc).toContain('engine-strict=true');

    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
      scripts?: Record<string, string>;
    };
    expect(rootPkg.engines?.node).toBe('>=24.7.0');
    expect(rootPkg.scripts?.['maintenance:purge']).toBeTruthy();
    expect(rootPkg.scripts?.['admin:mfa-reset']).toBe(
      'node apps/api/dist/cli/admin-mfa-reset.js'
    );
    expect(rootPkg.scripts?.['admin:mfa-reset:dev']).toBe(
      'node --import tsx apps/api/src/cli/admin-mfa-reset.ts'
    );
    expect(rootPkg.scripts?.['admin:set-password']).toBe(
      'node apps/api/dist/cli/admin-set-password.js'
    );
    expect(rootPkg.scripts?.['admin:set-password:dev']).toBe(
      'node --import tsx apps/api/src/cli/admin-set-password.ts'
    );

    const envExample = readFileSync(resolve(REPO_ROOT, '.env.example'), 'utf8');
    const portLines = envExample.split(/\r?\n/).filter((line) => /^PORT=/.test(line.trim()));
    expect(portLines).toEqual(['PORT=4000']);
    expect(envExample).toContain('TRUST_PROXY=false');
    expect(envExample).toContain('TOTP_ENCRYPTION_KEY_PREVIOUS');
    expect(envExample).toContain('openssl rand -base64 32');
    expect(envExample).toContain('AUTH_PURGE_INTERVAL_MS');
    expect(envExample).toContain('AUDIT_VERIFY_INTERVAL_MS');
  });

  it('keeps 0009 retention migration compliant with F3 auth_maintainer role, F4 1h challenge preservation, F6 CLI script, and F8 totp_ip scope', () => {
    const sql0009 = readFileSync(MIGRATION_0009_PATH, 'utf8');
    expect(sql0009).toContain("CHECK (scope IN ('login', 'login_ip', 'totp', 'totp_ip'))");
    expect(sql0009).toContain('CREATE ROLE auth_maintainer WITH');
    expect(sql0009).toContain('NOLOGIN');
    expect(sql0009).toContain('(consumed_at IS NULL AND expires_at <= now())');
    expect(sql0009).toContain("consumed_at <= now() - interval '1 hour'");
    expect(sql0009).toContain(
      'GRANT SELECT, DELETE ON TABLE public.user_sessions TO auth_maintainer;'
    );
    expect(sql0009).toContain(
      'GRANT SELECT, DELETE ON TABLE public.mfa_challenges TO auth_maintainer;'
    );
    expect(sql0009).toContain(
      'GRANT SELECT, DELETE ON TABLE public.auth_rate_limit_attempts TO auth_maintainer;'
    );
    expect(sql0009).toContain(
      'REVOKE ALL PRIVILEGES ON TABLE public.audit_ledger FROM auth_maintainer;'
    );
    expect(sql0009).toContain('REVOKE ALL PRIVILEGES ON TABLE public.users FROM auth_maintainer;');
    expect(sql0009).toContain(
      'ALTER FUNCTION public.purge_expired_auth_records() OWNER TO auth_maintainer;'
    );
    expect(sql0009).toContain(
      'REVOKE ALL ON FUNCTION public.purge_expired_auth_records() FROM PUBLIC;'
    );
    expect(sql0009).toContain(
      'GRANT EXECUTE ON FUNCTION public.purge_expired_auth_records() TO app;'
    );

    const dbPkg = JSON.parse(readFileSync(resolve(PACKAGE_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(dbPkg.scripts?.['maintenance:purge']).toBe('node dist/maintenance.js');
    expect(dbPkg.scripts?.['maintenance:purge:dev']).toBe('tsx src/maintenance.ts');
  });
});
