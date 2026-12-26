/**
 * @file packages/db/src/schema/auth.ts
 * Drizzle ORM schema definitions for Batch C Authentication & Security tables:
 * `user_sessions`, `mfa_challenges`, `user_totp_state`, and `auth_rate_limit_attempts`.
 */

import { sql } from 'drizzle-orm';
import {
  bigint,
  char,
  check,
  index,
  inet,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './identity.js';

/**
 * Server-controlled authentication sessions (Batch C D2).
 * Only SHA-256 token digests are persisted; revocations are soft via `revoked_at`.
 */
export const userSessions = pgTable(
  'user_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    csrfTokenHash: char('csrf_token_hash', { length: 64 }).notNull(),
    authenticationLevel: varchar('authentication_level', { length: 20 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    authenticatedAt: timestamp('authenticated_at', { withTimezone: true }).notNull().defaultNow(),
    reauthenticatedAt: timestamp('reauthenticated_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
  },
  (table) => [
    check('chk_user_sessions_auth_level', sql`authentication_level IN ('password', 'mfa')`),
    check('chk_user_sessions_token_hash_hex', sql`token_hash ~ '^[0-9a-f]{64}$'`),
    check('chk_user_sessions_csrf_hash_hex', sql`csrf_token_hash ~ '^[0-9a-f]{64}$'`),
    check('chk_user_sessions_expiry_bounds', sql`idle_expires_at <= absolute_expires_at`),
    index('idx_user_sessions_user').on(table.userId),
    index('idx_user_sessions_active_expiry')
      .on(table.idleExpiresAt, table.absoluteExpiresAt)
      .where(sql`revoked_at IS NULL`),
  ]
);

/**
 * Short-lived, single-use MFA verification challenges issued after password verification (Batch C D4).
 */
export const mfaChallenges = pgTable(
  'mfa_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
  },
  (table) => [
    check('chk_mfa_challenges_token_hash_hex', sql`token_hash ~ '^[0-9a-f]{64}$'`),
    index('idx_mfa_challenges_user_expires').on(table.userId, table.expiresAt),
    index('idx_mfa_challenges_expires').on(table.expiresAt),
  ]
);

/**
 * TOTP pending enrollment state and replay-prevention step tracking (Batch C D3).
 */
export const userTotpState = pgTable(
  'user_totp_state',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'restrict' }),
    pendingSecretEncrypted: text('pending_secret_encrypted'),
    pendingExpiresAt: timestamp('pending_expires_at', { withTimezone: true }),
    lastVerifiedStep: bigint('last_verified_step', { mode: 'bigint' }),
    enabledAt: timestamp('enabled_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [
    check(
      'chk_user_totp_state_pending_format',
      sql`pending_secret_encrypted IS NULL OR pending_secret_encrypted ~ '^v[0-9]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'`
    ),
  ]
);

/**
 * PostgreSQL-authoritative authentication rate-limit attempt store (Batch C D5).
 * Stores only SHA-256 bucket digests and timestamps (never raw emails or IPs).
 */
export const authRateLimitAttempts = pgTable(
  'auth_rate_limit_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bucketKey: char('bucket_key', { length: 64 }).notNull(),
    scope: varchar('scope', { length: 20 }).notNull(),
    attemptKind: varchar('attempt_kind', { length: 16 }).notNull().default('failed'),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check('chk_auth_rate_limit_bucket_hex', sql`bucket_key ~ '^[0-9a-f]{64}$'`),
    check('chk_auth_rate_limit_scope', sql`scope IN ('login', 'login_ip', 'totp', 'totp_ip')`),
    check('chk_auth_rate_limit_kind', sql`attempt_kind IN ('pending', 'failed')`),
    index('idx_auth_rate_limit_bucket_time').on(table.bucketKey, table.attemptedAt),
    index('idx_auth_rate_limit_active').on(table.bucketKey, table.scope, table.expiresAt),
    index('idx_auth_rate_limit_expires').on(table.expiresAt),
  ]
);

export type UserSession = typeof userSessions.$inferSelect;
export type NewUserSession = typeof userSessions.$inferInsert;

export type MfaChallenge = typeof mfaChallenges.$inferSelect;
export type NewMfaChallenge = typeof mfaChallenges.$inferInsert;

export type UserTotpState = typeof userTotpState.$inferSelect;
export type NewUserTotpState = typeof userTotpState.$inferInsert;

export type AuthRateLimitAttempt = typeof authRateLimitAttempts.$inferSelect;
export type NewAuthRateLimitAttempt = typeof authRateLimitAttempts.$inferInsert;
