/**
 * @file packages/db/src/schema/operations.ts
 * Drizzle ORM schema definitions for Phase 3 Operational Infrastructure tables.
 * Strictly aligned with docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md (§4.1).
 *
 * Note: `audit_ledger` is explicitly excluded from Stage 2 and reserved for a separate
 * controlled implementation step covering role privileges and hash-chain verification.
 */

import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * PostgreSQL-native ACID transactional task dispatcher (ADR-03).
 * Consumers claim jobs using `SELECT ... FOR UPDATE SKIP LOCKED`.
 */
export const jobQueue = pgTable(
  'job_queue',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    queueName: varchar('queue_name', { length: 50 }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: varchar('status', { length: 20 }).notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: varchar('locked_by', { length: 100 }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'chk_job_queue_status',
      sql`status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER')`
    ),
    index('idx_job_queue_poll')
      .on(table.queueName, table.status, table.runAt)
      .where(sql`status = 'PENDING'`),
  ]
);

export type JobQueue = typeof jobQueue.$inferSelect;
export type NewJobQueue = typeof jobQueue.$inferInsert;
