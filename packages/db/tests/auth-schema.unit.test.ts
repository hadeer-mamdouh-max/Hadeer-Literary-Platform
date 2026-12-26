import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUTH_AUDIT_EVENTS, normalizeEmail } from '@hadeer/types';
import { schema } from '../src/schema/index.js';

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION_0007_PATH = resolve(PACKAGE_DIR, 'drizzle/0007_auth_security_foundation.sql');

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
});
