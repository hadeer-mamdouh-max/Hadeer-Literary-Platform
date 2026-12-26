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

    const envExample = readFileSync(resolve(REPO_ROOT, '.env.example'), 'utf8');
    const portLines = envExample.split(/\r?\n/).filter((line) => /^PORT=/.test(line.trim()));
    expect(portLines).toEqual(['PORT=4000']);
    expect(envExample).toContain('TRUST_PROXY=false');
    expect(envExample).toContain('TOTP_ENCRYPTION_KEY_PREVIOUS');
    expect(envExample).toContain('openssl rand -base64 32');
  });
});
