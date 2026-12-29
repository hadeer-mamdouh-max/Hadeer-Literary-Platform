import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS_PREVIOUS_HASH,
  appendAuditEvent,
  buildAuditPreimageBuffer,
  computeAuditSha256Hex,
  formatOccurredAtUtcMicros,
  verifyAuditLedgerInternal,
} from '../src/audit.js';
import { purgeExpiredAuthRecords } from '../src/maintenance.js';
import { VECTOR_GENESIS_ARABIC_EMPTY_UA, VECTOR_SECOND_UUID_INET } from './audit-test-vector.js';
import {
  DEFAULT_CLUSTER_ROLES as CLUSTER_ROLES,
  createSingleFlightPgCleanup,
  dropClusterRoles,
  dropTestDatabaseIfExists,
  runWithSetupCleanup,
} from './pg-cleanup.js';

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL;
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DB_PREFIX = 'hadeer_audit_test_';
const DEFAULT_ROLES = [
  'ADMIN',
  'EDITOR',
  'DATA_ANALYST',
  'PROOFREADER',
  'CONTRIBUTING_AUTHOR',
  'READER',
];

function buildRoleUrl(
  baseUrl: string,
  databaseName: string,
  username: string,
  password: string
): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  parsed.username = encodeURIComponent(username);
  parsed.password = encodeURIComponent(password);
  return parsed.toString();
}

describe.skipIf(!ADMIN_URL)(
  'PostgreSQL 16 Role Separation & Audit Ledger Integration Tests',
  () => {
    let adminPool: Pool | undefined;
    let migratorPool!: Pool;
    let appPool!: Pool;
    let testDbName: string | undefined;
    let rolesManagedByRun = false;
    let migrationUrl: string;
    let runtimeUrl: string;
    let migratorPassword: string;
    let appPassword: string;

    const cleanup = createSingleFlightPgCleanup({
      closeAppPool: async () => {
        await (appPool as Pool | undefined)?.end();
      },
      closeMigratorPool: async () => {
        await (migratorPool as Pool | undefined)?.end();
      },
      hasAdminPool: () => adminPool !== undefined,
      getTestDbName: () => testDbName,
      clearTestDbName: () => {
        testDbName = undefined;
      },
      areRolesManagedByRun: () => rolesManagedByRun,
      clearRolesManagedByRun: () => {
        rolesManagedByRun = false;
      },
      dropDatabase: async (dbName) => {
        if (adminPool) {
          await dropTestDatabaseIfExists(adminPool, dbName);
        }
      },
      dropRoles: async () => {
        if (adminPool) {
          await dropClusterRoles(adminPool, CLUSTER_ROLES);
        }
      },
      closeAdminPool: async () => {
        await adminPool?.end();
      },
      clearAdminPool: () => {
        adminPool = undefined;
      },
    });

    beforeAll(async () => {
      if (!ADMIN_URL) {
        throw new Error('TEST_PG_ADMIN_URL is required for PostgreSQL integration tests.');
      }

      await runWithSetupCleanup(async () => {
        adminPool = new Pool({ connectionString: ADMIN_URL });

        const existingRolesRes = await adminPool.query<{ rolname: string }>(
          `SELECT rolname
           FROM pg_catalog.pg_roles
           WHERE rolname = ANY($1::text[])
           ORDER BY rolname ASC`,
          [CLUSTER_ROLES]
        );

        if (existingRolesRes.rows.length > 0) {
          const blockingRefs = await adminPool.query<{
            role_name: string;
            database_name: string;
          }>(
            `SELECT DISTINCT role_name, database_name
             FROM (
               SELECT
                 r.rolname AS role_name,
                 d.datname AS database_name
               FROM pg_catalog.pg_shdepend sd
               JOIN pg_catalog.pg_roles r ON r.oid = sd.refobjid
               JOIN pg_catalog.pg_database d
                 ON d.oid = CASE
                   WHEN sd.dbid = 0 AND sd.classid = 'pg_catalog.pg_database'::regclass THEN sd.objid
                   ELSE sd.dbid
                 END
               WHERE sd.refclassid = 'pg_catalog.pg_authid'::regclass
                 AND r.rolname = ANY($1::text[])
                 AND d.datname <> current_database()
                 AND d.datname NOT LIKE $2
               UNION
               SELECT
                 r.rolname AS role_name,
                 d.datname AS database_name
               FROM pg_catalog.pg_database d
               JOIN pg_catalog.pg_roles r ON r.oid = d.datdba
               WHERE r.rolname = ANY($1::text[])
                 AND d.datname <> current_database()
                 AND d.datname NOT LIKE $2
             ) AS refs
             ORDER BY role_name ASC, database_name ASC`,
            [CLUSTER_ROLES, `${TEST_DB_PREFIX}%`]
          );

          if (blockingRefs.rows.length > 0) {
            const detail = blockingRefs.rows
              .map((row) => `${row.role_name} in database "${row.database_name}"`)
              .join(', ');
            throw new Error(
              `Aborting preflight before modifying anything: cluster role(s) [${detail}] indicate ` +
                `the cluster appears to host a project database. This suite only runs on a dedicated instance.`
            );
          }

          const staleTestDbs = await adminPool.query<{ datname: string }>(
            `SELECT datname
             FROM pg_catalog.pg_database
             WHERE datname LIKE $1
             ORDER BY datname ASC`,
            [`${TEST_DB_PREFIX}%`]
          );

          for (const row of staleTestDbs.rows) {
            await dropTestDatabaseIfExists(adminPool, row.datname);
          }

          await dropClusterRoles(adminPool);
        }

        const candidateDbName = `${TEST_DB_PREFIX}${randomBytes(6).toString('hex')}`;
        migratorPassword = `mig_${randomBytes(12).toString('hex')}`;
        appPassword = `app_${randomBytes(12).toString('hex')}`;

        await adminPool.query(`CREATE DATABASE "${candidateDbName}"`);
        testDbName = candidateDbName;
        rolesManagedByRun = true;

        const dbAdminPool = new Pool({
          connectionString: (() => {
            const parsed = new URL(ADMIN_URL);
            parsed.pathname = `/${candidateDbName}`;
            return parsed.toString();
          })(),
        });

        try {
          const bootstrapSql = readFileSync(
            resolve(PACKAGE_DIR, 'sql/bootstrap_roles.sql'),
            'utf8'
          );
          await dbAdminPool.query(bootstrapSql);
          await dbAdminPool.query(
            `ALTER ROLE migrator WITH PASSWORD '${migratorPassword.replace(/'/g, "''")}';`
          );
          await dbAdminPool.query(
            `ALTER ROLE app WITH PASSWORD '${appPassword.replace(/'/g, "''")}';`
          );
        } finally {
          await dbAdminPool.end();
        }

        migrationUrl = buildRoleUrl(ADMIN_URL, candidateDbName, 'migrator', migratorPassword);
        runtimeUrl = buildRoleUrl(ADMIN_URL, candidateDbName, 'app', appPassword);

        execFileSync('npx', ['drizzle-kit', 'migrate'], {
          cwd: PACKAGE_DIR,
          env: {
            ...process.env,
            MIGRATION_DATABASE_URL: migrationUrl,
          },
          stdio: 'pipe',
          shell: process.platform === 'win32',
        });

        migratorPool = new Pool({ connectionString: migrationUrl, max: 4 });
        appPool = new Pool({ connectionString: runtimeUrl, max: 8 });
      }, cleanup);
    }, 60_000);

    afterAll(async () => {
      await cleanup();
    });

    it('verifies separated migrator and app role identities, ownership, and NOLOGIN audit_writer privileges', async () => {
      const migUser = await migratorPool.query<{ current_user: string }>('SELECT current_user');
      const appUser = await appPool.query<{ current_user: string }>('SELECT current_user');
      expect(migUser.rows[0]?.current_user).toBe('migrator');
      expect(appUser.rows[0]?.current_user).toBe('app');

      const rolesRes = await migratorPool.query<{ id: string }>(
        'SELECT id FROM public.roles ORDER BY id ASC'
      );
      expect(rolesRes.rows.map((r) => r.id)).toEqual([...DEFAULT_ROLES].sort());

      const ownerRes = await appPool.query<{ tableowner: string }>(
        "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'audit_ledger'"
      );
      expect(ownerRes.rows[0]?.tableowner).toBe('migrator');

      const colRes = await appPool.query<{ column_default: string | null; is_nullable: string }>(
        `SELECT column_default, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'audit_ledger' AND column_name = 'occurred_at'`
      );
      expect(colRes.rows[0]?.column_default).toBeNull();
      expect(colRes.rows[0]?.is_nullable).toBe('NO');

      const privRes = await appPool.query<{
        app_select: boolean;
        app_insert: boolean;
        app_update: boolean;
        app_delete: boolean;
        app_truncate: boolean;
        app_seq_usage: boolean;
        app_seq_select: boolean;
        app_schema_create: boolean;
        writer_select: boolean;
        writer_insert: boolean;
        writer_update: boolean;
        writer_delete: boolean;
        writer_truncate: boolean;
        writer_seq_usage: boolean;
        writer_seq_select: boolean;
        writer_users_select: boolean;
        app_exec_append: boolean;
        public_exec_append: boolean;
        app_exec_preimage: boolean;
        writer_exec_preimage: boolean;
        public_exec_preimage: boolean;
        app_exec_verify: boolean;
        public_exec_verify: boolean;
        migrator_member_of_writer: boolean;
      }>(`
      SELECT
        has_table_privilege('app', 'public.audit_ledger', 'SELECT') AS app_select,
        has_table_privilege('app', 'public.audit_ledger', 'INSERT') AS app_insert,
        has_table_privilege('app', 'public.audit_ledger', 'UPDATE') AS app_update,
        has_table_privilege('app', 'public.audit_ledger', 'DELETE') AS app_delete,
        has_table_privilege('app', 'public.audit_ledger', 'TRUNCATE') AS app_truncate,
        has_sequence_privilege('app', 'public.audit_ledger_sequence_number_seq', 'USAGE') AS app_seq_usage,
        has_sequence_privilege('app', 'public.audit_ledger_sequence_number_seq', 'SELECT') AS app_seq_select,
        has_schema_privilege('app', 'public', 'CREATE') AS app_schema_create,
        has_table_privilege('audit_writer', 'public.audit_ledger', 'SELECT') AS writer_select,
        has_table_privilege('audit_writer', 'public.audit_ledger', 'INSERT') AS writer_insert,
        has_table_privilege('audit_writer', 'public.audit_ledger', 'UPDATE') AS writer_update,
        has_table_privilege('audit_writer', 'public.audit_ledger', 'DELETE') AS writer_delete,
        has_table_privilege('audit_writer', 'public.audit_ledger', 'TRUNCATE') AS writer_truncate,
        has_sequence_privilege('audit_writer', 'public.audit_ledger_sequence_number_seq', 'USAGE') AS writer_seq_usage,
        has_sequence_privilege('audit_writer', 'public.audit_ledger_sequence_number_seq', 'SELECT') AS writer_seq_select,
        has_table_privilege('audit_writer', 'public.users', 'SELECT') AS writer_users_select,
        has_function_privilege(
          'app',
          'public.audit_append(uuid, varchar, varchar, varchar, varchar, jsonb, inet, text)',
          'EXECUTE'
        ) AS app_exec_append,
        has_function_privilege(
          'public',
          'public.audit_append(uuid, varchar, varchar, varchar, varchar, jsonb, inet, text)',
          'EXECUTE'
        ) AS public_exec_append,
        has_function_privilege(
          'app',
          'public.audit_build_preimage(text, uuid, text, text, text, text, jsonb, inet, text, timestamptz)',
          'EXECUTE'
        ) AS app_exec_preimage,
        has_function_privilege(
          'audit_writer',
          'public.audit_build_preimage(text, uuid, text, text, text, text, jsonb, inet, text, timestamptz)',
          'EXECUTE'
        ) AS writer_exec_preimage,
        has_function_privilege(
          'public',
          'public.audit_build_preimage(text, uuid, text, text, text, text, jsonb, inet, text, timestamptz)',
          'EXECUTE'
        ) AS public_exec_preimage,
        has_function_privilege('app', 'public.audit_verify_chain()', 'EXECUTE') AS app_exec_verify,
        has_function_privilege('public', 'public.audit_verify_chain()', 'EXECUTE') AS public_exec_verify,
        pg_has_role('migrator', 'audit_writer', 'MEMBER') AS migrator_member_of_writer
    `);

      expect(privRes.rows[0]).toEqual({
        app_select: true,
        app_insert: false,
        app_update: false,
        app_delete: false,
        app_truncate: false,
        app_seq_usage: false,
        app_seq_select: false,
        app_schema_create: false,
        writer_select: true,
        writer_insert: true,
        writer_update: false,
        writer_delete: false,
        writer_truncate: false,
        writer_seq_usage: true,
        writer_seq_select: true,
        writer_users_select: false,
        app_exec_append: true,
        public_exec_append: false,
        app_exec_preimage: true,
        writer_exec_preimage: true,
        public_exec_preimage: false,
        app_exec_verify: true,
        public_exec_verify: false,
        migrator_member_of_writer: true,
      });

      const procRes = await appPool.query<{
        owner_name: string;
        rolcanlogin: boolean;
        prosecdef: boolean;
        provolatile: string;
        proconfig: string[] | null;
        writer_has_schema_create: boolean;
      }>(`
      SELECT
        r.rolname AS owner_name,
        r.rolcanlogin,
        p.prosecdef,
        p.provolatile::text AS provolatile,
        p.proconfig,
        has_schema_privilege('audit_writer', 'public', 'CREATE') AS writer_has_schema_create
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'public' AND p.proname = 'audit_append'
    `);

      expect(procRes.rows[0]).toEqual({
        owner_name: 'audit_writer',
        rolcanlogin: false,
        prosecdef: true,
        provolatile: 'v',
        proconfig: ['search_path=pg_catalog'],
        writer_has_schema_create: false,
      });

      const memberRes = await appPool.query<{ role_name: string }>(`
      WITH RECURSIVE role_tree AS (
        SELECT m.roleid
        FROM pg_auth_members m
        JOIN pg_roles member_role ON member_role.oid = m.member
        WHERE member_role.rolname = 'app'
        UNION
        SELECT m.roleid
        FROM pg_auth_members m
        JOIN role_tree rt ON rt.roleid = m.member
      )
      SELECT r.rolname AS role_name
      FROM role_tree rt
      JOIN pg_roles r ON r.oid = rt.roleid
      WHERE r.rolname IN ('audit_writer', 'migrator') OR r.rolsuper = true OR r.rolbypassrls = true
    `);
      expect(memberRes.rows).toHaveLength(0);
    });

    it('rejects direct INSERT, UPDATE, DELETE, TRUNCATE on audit_ledger for app and UPDATE/DELETE/TRUNCATE for audit_writer', async () => {
      await expect(
        appPool.query(
          `INSERT INTO public.audit_ledger
         (occurred_at, actor_type, action, entity_type, entity_id, payload_snapshot, previous_hash, current_hash)
         VALUES (clock_timestamp(), 'SYSTEM_INTERNAL', 'DIRECT', 'audit_ledger', 'x', '{}'::jsonb, repeat('0', 64), repeat('a', 64))`
        )
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        appPool.query(`UPDATE public.audit_ledger SET action = 'MODIFIED'`)
      ).rejects.toMatchObject({ code: '42501' });

      await expect(appPool.query('DELETE FROM public.audit_ledger')).rejects.toMatchObject({
        code: '42501',
      });

      await expect(appPool.query('TRUNCATE TABLE public.audit_ledger')).rejects.toMatchObject({
        code: '42501',
      });

      const writerClient = await migratorPool.connect();
      try {
        await writerClient.query('BEGIN');
        await writerClient.query('SET LOCAL ROLE audit_writer');
        await expect(
          writerClient.query(`UPDATE public.audit_ledger SET action = 'MODIFIED'`)
        ).rejects.toMatchObject({ code: '42501' });
        await writerClient.query('ROLLBACK');

        await writerClient.query('BEGIN');
        await writerClient.query('SET LOCAL ROLE audit_writer');
        await expect(writerClient.query('DELETE FROM public.audit_ledger')).rejects.toMatchObject({
          code: '42501',
        });
        await writerClient.query('ROLLBACK');

        await writerClient.query('BEGIN');
        await writerClient.query('SET LOCAL ROLE audit_writer');
        await expect(
          writerClient.query('TRUNCATE TABLE public.audit_ledger')
        ).rejects.toMatchObject({
          code: '42501',
        });
        await writerClient.query('ROLLBACK');
      } finally {
        writerClient.release();
      }
    });

    it('enforces hash format CHECK constraints rejecting malformed hex and accepting genesis 64 zeros', async () => {
      await expect(
        migratorPool.query(
          `INSERT INTO public.audit_ledger
           (occurred_at, actor_type, action, entity_type, entity_id, payload_snapshot, previous_hash, current_hash)
           VALUES (clock_timestamp(), 'SYSTEM_INTERNAL', 'BAD_PREV_UPPER', 'audit_ledger', 'x', '{}'::jsonb, repeat('A', 64), repeat('a', 64))`
        )
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        migratorPool.query(
          `INSERT INTO public.audit_ledger
           (occurred_at, actor_type, action, entity_type, entity_id, payload_snapshot, previous_hash, current_hash)
           VALUES (clock_timestamp(), 'SYSTEM_INTERNAL', 'BAD_CURR_SHORT', 'audit_ledger', 'x', '{}'::jsonb, repeat('0', 64), 'abc')`
        )
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('matches committed D-03 deterministic preimage and SHA-256 test vectors inside PostgreSQL 16', async () => {
      for (const vector of [VECTOR_GENESIS_ARABIC_EMPTY_UA, VECTOR_SECOND_UUID_INET]) {
        const res = await appPool.query<{ preimage_hex: string; digest_hex: string }>(
          `SELECT
           encode(
             public.audit_build_preimage(
               $1::text,
               $2::uuid,
               $3::text,
               $4::text,
               $5::text,
               $6::text,
               $7::jsonb,
               $8::inet,
               $9::text,
               $10::timestamptz
             ),
             'hex'
           ) AS preimage_hex,
           encode(
             pg_catalog.sha256(
               public.audit_build_preimage(
                 $1::text,
                 $2::uuid,
                 $3::text,
                 $4::text,
                 $5::text,
                 $6::text,
                 $7::jsonb,
                 $8::inet,
                 $9::text,
                 $10::timestamptz
               )
             ),
             'hex'
           ) AS digest_hex`,
          [
            vector.previousHash,
            vector.actorUserId,
            vector.actorType,
            vector.action,
            vector.entityType,
            vector.entityId,
            JSON.stringify(vector.payloadSnapshotObject),
            vector.ipAddressText,
            vector.userAgent,
            vector.occurredAtUtcIsoMicros,
          ]
        );

        expect(res.rows[0]?.preimage_hex).toBe(vector.expectedPreimageHex);
        expect(res.rows[0]?.digest_hex).toBe(vector.expectedSha256Hex);
      }
    });

    it('enforces actor integrity, READ COMMITTED isolation, concurrent serialization, sequence gaps, N-01 RESTRICT, and tamper detection', async () => {
      // 1. Actor integrity constraint rejects human actor without actor_user_id
      await expect(
        appendAuditEvent(appPool, {
          actorUserId: null,
          actorType: 'STAFF_USER',
          action: 'INVALID_NULL_ACTOR',
          entityType: 'users',
          entityId: 'none',
        })
      ).rejects.toMatchObject({ code: '23514' });

      // 2. REPEATABLE READ transaction is rejected before reading chain tip
      const rrClient = await appPool.connect();
      try {
        await rrClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await expect(
          rrClient.query(
            `SELECT * FROM public.audit_append(NULL, 'SYSTEM_INTERNAL', 'RR_FAIL', 'audit_ledger', 'rr', '{}'::jsonb, NULL, NULL)`
          )
        ).rejects.toThrow(/audit_append requires READ COMMITTED/);
        await rrClient.query('ROLLBACK');
      } finally {
        rrClient.release();
      }

      // 3. Insert a real STAFF_USER user as migrator so ON DELETE RESTRICT can be verified
      const staffUserId = randomUUID();
      await migratorPool.query(
        `INSERT INTO public.users (id, email, password_hash, user_type, account_status)
       VALUES ($1, $2, 'argon2id$placeholder', 'STAFF', 'ACTIVE')`,
        [staffUserId, `staff_${staffUserId}@example.invalid`]
      );

      // 4. Genesis event + TypeScript recomputation check
      const first = await appendAuditEvent(appPool, {
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: 'GENESIS_EVENT',
        entityType: 'audit_ledger',
        entityId: 'bootstrap',
        payloadSnapshot: { step: 'genesis' },
        ipAddress: null,
        userAgent: '',
      });
      expect(first.previousHash).toBe(AUDIT_GENESIS_PREVIOUS_HASH);
      const firstTextRow = await appPool.query<{ ptext: string; occurred_utc_micros: string }>(
        `SELECT
         payload_snapshot::text AS ptext,
         pg_catalog.to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_utc_micros
       FROM public.audit_ledger
       WHERE sequence_number = $1`,
        [first.sequenceNumber]
      );
      const recomputedFirst = computeAuditSha256Hex(
        buildAuditPreimageBuffer({
          previousHash: first.previousHash,
          actorUserId: first.actorUserId,
          actorType: first.actorType,
          action: first.action,
          entityType: first.entityType,
          entityId: first.entityId,
          payloadSnapshotText: firstTextRow.rows[0]?.ptext ?? '{}',
          ipAddressText: first.ipAddress,
          userAgent: first.userAgent,
          occurredAtUtcIsoMicros:
            firstTextRow.rows[0]?.occurred_utc_micros ??
            formatOccurredAtUtcMicros(first.occurredAt),
        })
      );
      expect(recomputedFirst).toBe(first.currentHash);

      // 5. Concurrent appends serialize without forking
      const concurrentEvents = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          appendAuditEvent(appPool, {
            actorUserId: staffUserId,
            actorType: 'STAFF_USER',
            action: 'CONCURRENT_EVENT',
            entityType: 'users',
            entityId: staffUserId,
            payloadSnapshot: { index },
            ipAddress: '192.0.2.42/32',
            userAgent: 'VitestConcurrent/1.0',
          })
        )
      );
      expect(concurrentEvents).toHaveLength(6);

      // 6. Rolled-back transaction creating a sequence_number gap does not break chain verification
      const gapClient = await appPool.connect();
      try {
        await gapClient.query('BEGIN');
        await gapClient.query(
          `SELECT * FROM public.audit_append(NULL, 'SYSTEM_INTERNAL', 'ROLLED_BACK', 'audit_ledger', 'gap', '{}'::jsonb, NULL, NULL)`
        );
        await gapClient.query('ROLLBACK');
      } finally {
        gapClient.release();
      }

      const postGap = await appendAuditEvent(appPool, {
        actorUserId: null,
        actorType: 'PAYMENT_WEBHOOK',
        action: 'POST_GAP_EVENT',
        entityType: 'audit_ledger',
        entityId: 'gap-check',
        payloadSnapshot: { gapSafe: true },
      });
      const maxConcurrentSeq = Math.max(...concurrentEvents.map((e) => Number(e.sequenceNumber)));
      expect(Number(postGap.sequenceNumber)).toBeGreaterThan(maxConcurrentSeq + 1);

      // 7. Read-only verifier passes via both SQL function and TypeScript helper
      const verifySql = await appPool.query<{ is_valid: boolean; checked_count: string }>(
        'SELECT is_valid, checked_count FROM public.audit_verify_chain()'
      );
      expect(verifySql.rows[0]?.is_valid).toBe(true);
      expect(Number(verifySql.rows[0]?.checked_count)).toBe(8);

      const verifyTs = await verifyAuditLedgerInternal(appPool);
      expect(verifyTs.isValid).toBe(true);
      expect(verifyTs.checkedCount).toBe(8n);

      // 8. N-01: Even migrator cannot physically delete a user referenced by audit_ledger (RESTRICT)
      await expect(
        migratorPool.query('DELETE FROM public.users WHERE id = $1', [staffUserId])
      ).rejects.toMatchObject({ code: '23503' });

      // 9. Out-of-band tamper simulation via table owner (migrator) is detected by audit_verify_chain(),
      // then restored so subsequent clean-chain assertions remain order-independent.
      const originalRowRes = await migratorPool.query<{ action: string }>(
        'SELECT action FROM public.audit_ledger WHERE sequence_number = $1',
        [first.sequenceNumber]
      );
      const originalAction = originalRowRes.rows[0]?.action;
      expect(originalAction).toBe(first.action);

      try {
        await migratorPool.query(
          `UPDATE public.audit_ledger SET action = 'TAMPERED_ACTION' WHERE sequence_number = $1`,
          [first.sequenceNumber]
        );
        const tamperedVerify = await verifyAuditLedgerInternal(appPool);
        expect(tamperedVerify.isValid).toBe(false);
        expect(tamperedVerify.brokenSequence).toBe(first.sequenceNumber);
      } finally {
        await migratorPool.query(
          'UPDATE public.audit_ledger SET action = $2 WHERE sequence_number = $1',
          [first.sequenceNumber, originalAction]
        );
      }

      const restoredVerify = await verifyAuditLedgerInternal(appPool);
      expect(restoredVerify.isValid).toBe(true);
      expect(restoredVerify.brokenSequence).toBeNull();
    });

    it('enforces N-01 / D-01 effective table privilege matrix for app across Batch 1, Batch B, and Batch C tables', async () => {
      const writableTables = [
        'users',
        'user_roles',
        'persons',
        'person_languages',
        'organization_memberships',
        'job_queue',
        'user_sessions',
        'mfa_challenges',
        'user_totp_state',
      ] as const;

      const rateLimitTables = ['auth_rate_limit_attempts'] as const;
      const readOnlyTables = ['roles', 'platform_owner'] as const;
      const allTargetTables = [...writableTables, ...rateLimitTables, ...readOnlyTables] as const;
      const allTablePrivileges = [
        'SELECT',
        'INSERT',
        'UPDATE',
        'DELETE',
        'TRUNCATE',
        'REFERENCES',
        'TRIGGER',
      ] as const;

      const effectiveRes = await appPool.query<{
        table_name: string;
        app_select: boolean;
        app_insert: boolean;
        app_update: boolean;
        app_delete: boolean;
        app_truncate: boolean;
        app_references: boolean;
        app_trigger: boolean;
      }>(
        `
        SELECT
          t.table_name,
          has_table_privilege('app', format('public.%I', t.table_name), 'SELECT') AS app_select,
          has_table_privilege('app', format('public.%I', t.table_name), 'INSERT') AS app_insert,
          has_table_privilege('app', format('public.%I', t.table_name), 'UPDATE') AS app_update,
          has_table_privilege('app', format('public.%I', t.table_name), 'DELETE') AS app_delete,
          has_table_privilege('app', format('public.%I', t.table_name), 'TRUNCATE') AS app_truncate,
          has_table_privilege('app', format('public.%I', t.table_name), 'REFERENCES') AS app_references,
          has_table_privilege('app', format('public.%I', t.table_name), 'TRIGGER') AS app_trigger
        FROM unnest($1::text[]) AS t(table_name)
        `,
        [allTargetTables]
      );

      expect(effectiveRes.rows).toHaveLength(allTargetTables.length);

      for (const row of effectiveRes.rows) {
        const isReadOnly = row.table_name === 'platform_owner' || row.table_name === 'roles';
        const isRateLimit = row.table_name === 'auth_rate_limit_attempts';
        expect(row).toEqual({
          table_name: row.table_name,
          app_select: true,
          app_insert: !isReadOnly,
          app_update: !isReadOnly && !isRateLimit,
          app_delete: isRateLimit,
          app_truncate: false,
          app_references: false,
          app_trigger: false,
        });
      }

      // Supplement effective-privilege checks with explicit pg_class.relacl / aclexplode inspection.
      // A NULL relacl means zero direct ACL entries exist for the relation (zero PUBLIC grants).
      const catalogAclRes = await appPool.query<{
        table_name: string;
        relacl_is_null: boolean;
        app_direct_privs: string[];
        public_direct_privs: string[];
      }>(
        `
        SELECT
          c.relname AS table_name,
          (c.relacl IS NULL) AS relacl_is_null,
          CASE
            WHEN c.relacl IS NULL THEN ARRAY[]::text[]
            ELSE COALESCE(
              (
                SELECT array_agg(a.privilege_type ORDER BY a.privilege_type)
                FROM pg_catalog.aclexplode(c.relacl) AS a
                JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
                WHERE r.rolname = 'app'
              ),
              ARRAY[]::text[]
            )
          END AS app_direct_privs,
          CASE
            WHEN c.relacl IS NULL THEN ARRAY[]::text[]
            ELSE COALESCE(
              (
                SELECT array_agg(a.privilege_type ORDER BY a.privilege_type)
                FROM pg_catalog.aclexplode(c.relacl) AS a
                WHERE a.grantee = 0
              ),
              ARRAY[]::text[]
            )
          END AS public_direct_privs
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = ANY($1::text[])
        ORDER BY c.relname ASC
        `,
        [allTargetTables]
      );

      expect(catalogAclRes.rows).toHaveLength(allTargetTables.length);
      expect(catalogAclRes.rows.map((r) => r.table_name)).toEqual([...allTargetTables].sort());
      for (const row of catalogAclRes.rows) {
        expect(row.public_direct_privs).toEqual([]);
        for (const priv of allTablePrivileges) {
          expect(row.public_direct_privs).not.toContain(priv);
        }

        if (row.table_name === 'platform_owner' || row.table_name === 'roles') {
          expect(row.app_direct_privs).toEqual(['SELECT']);
        } else if (row.table_name === 'auth_rate_limit_attempts') {
          expect(row.app_direct_privs).toEqual(['DELETE', 'INSERT', 'SELECT']);
        } else {
          expect(row.app_direct_privs).toEqual(['INSERT', 'SELECT', 'UPDATE']);
        }
      }

      const inheritedPrivilegeRoles = await appPool.query<{
        role_name: string;
        table_name: string;
      }>(
        `
        WITH RECURSIVE role_tree AS (
          SELECT r.oid AS roleid
          FROM pg_catalog.pg_roles r
          WHERE r.rolname = 'app'
          UNION
          SELECT m.roleid
          FROM pg_catalog.pg_auth_members m
          JOIN role_tree rt ON rt.roleid = m.member
        )
        SELECT r.rolname AS role_name, t.table_name
        FROM role_tree rt
        JOIN pg_catalog.pg_roles r ON r.oid = rt.roleid
        CROSS JOIN unnest($1::text[]) AS t(table_name)
        WHERE r.rolname <> 'app'
          AND (
            r.rolsuper
            OR has_table_privilege(r.oid, format('public.%I', t.table_name), 'TRUNCATE')
            OR (
              t.table_name <> 'auth_rate_limit_attempts'
              AND has_table_privilege(r.oid, format('public.%I', t.table_name), 'DELETE')
            )
            OR (
              t.table_name = 'auth_rate_limit_attempts'
              AND has_table_privilege(r.oid, 'public.auth_rate_limit_attempts', 'UPDATE')
            )
            OR (
              t.table_name IN ('platform_owner', 'roles')
              AND (
                has_table_privilege(r.oid, format('public.%I', t.table_name), 'INSERT')
                OR has_table_privilege(r.oid, format('public.%I', t.table_name), 'UPDATE')
              )
            )
          )
        `,
        [allTargetTables]
      );
      expect(inheritedPrivilegeRoles.rows).toHaveLength(0);

      for (const table of writableTables) {
        await expect(appPool.query(`DELETE FROM public.${table}`)).rejects.toMatchObject({
          code: '42501',
        });
        await expect(appPool.query(`TRUNCATE TABLE public.${table}`)).rejects.toMatchObject({
          code: '42501',
        });
      }

      await expect(
        appPool.query("UPDATE public.auth_rate_limit_attempts SET scope = 'totp'")
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        appPool.query('TRUNCATE TABLE public.auth_rate_limit_attempts')
      ).rejects.toMatchObject({
        code: '42501',
      });

      await expect(
        appPool.query(
          "INSERT INTO public.roles (id, name, description) VALUES ('TEST_ROLE', 'Test Role', 'Blocked')"
        )
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        appPool.query("UPDATE public.roles SET name = 'Mutated' WHERE id = 'READER'")
      ).rejects.toMatchObject({ code: '42501' });
      await expect(appPool.query('DELETE FROM public.roles')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appPool.query('TRUNCATE TABLE public.roles')).rejects.toMatchObject({
        code: '42501',
      });

      await expect(
        appPool.query(
          'INSERT INTO public.platform_owner (id, user_id) VALUES (TRUE, gen_random_uuid())'
        )
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        appPool.query('UPDATE public.platform_owner SET assigned_at = now()')
      ).rejects.toMatchObject({ code: '42501' });
      await expect(appPool.query('DELETE FROM public.platform_owner')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appPool.query('TRUNCATE TABLE public.platform_owner')).rejects.toMatchObject({
        code: '42501',
      });
    });

    it('verifies F3 auth_maintainer ownership, PG 16 memberships, least-privilege grants, and F4 1-hour consumed challenge retention', async () => {
      // 1-6: Function ownership, NOLOGIN role config, app isolation, PUBLIC blocked, app EXECUTE allowed
      const fnOwnerRes = await appPool.query<{
        owner_name: string;
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolbypassrls: boolean;
        prosecdef: boolean;
        provolatile: string;
        proconfig: string[] | null;
        maintainer_schema_create: boolean;
        public_exec: boolean;
        app_exec: boolean;
        migrator_has_set: boolean;
      }>(`
        SELECT
          r.rolname AS owner_name,
          r.rolcanlogin,
          r.rolsuper,
          r.rolcreatedb,
          r.rolcreaterole,
          r.rolbypassrls,
          p.prosecdef,
          p.provolatile::text AS provolatile,
          p.proconfig,
          has_schema_privilege('auth_maintainer', 'public', 'CREATE') AS maintainer_schema_create,
          has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
          has_function_privilege('app', p.oid, 'EXECUTE') AS app_exec,
          pg_has_role('migrator', 'auth_maintainer', 'SET') AS migrator_has_set
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'purge_expired_auth_records'
      `);

      expect(fnOwnerRes.rows).toHaveLength(1);
      expect(fnOwnerRes.rows[0]).toEqual({
        owner_name: 'auth_maintainer',
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
        prosecdef: true,
        provolatile: 'v',
        proconfig: ['search_path=pg_catalog, public'],
        maintainer_schema_create: false,
        public_exec: false,
        app_exec: true,
        migrator_has_set: true,
      });

      // 3 & 4: `app` must never be a direct or indirect member of `auth_maintainer` or `migrator`
      const appMembershipRes = await appPool.query<{ role_name: string }>(`
        WITH RECURSIVE role_tree AS (
          SELECT m.roleid
          FROM pg_catalog.pg_auth_members m
          JOIN pg_catalog.pg_roles member_role ON member_role.oid = m.member
          WHERE member_role.rolname = 'app'
          UNION
          SELECT m.roleid
          FROM pg_catalog.pg_auth_members m
          JOIN role_tree rt ON rt.roleid = m.member
        )
        SELECT r.rolname AS role_name
        FROM role_tree rt
        JOIN pg_catalog.pg_roles r ON r.oid = rt.roleid
        WHERE r.rolname IN ('auth_maintainer', 'migrator', 'audit_writer')
      `);
      expect(appMembershipRes.rows).toHaveLength(0);

      // 8: `auth_maintainer` has ONLY SELECT/DELETE on retention tables, zero TRUNCATE, zero audit_ledger/users/roles/platform_owner access
      const maintainerPrivsRes = await appPool.query<{
        table_name: string;
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
      }>(`
        SELECT
          t.table_name,
          has_table_privilege('auth_maintainer', format('public.%I', t.table_name), 'SELECT') AS can_select,
          has_table_privilege('auth_maintainer', format('public.%I', t.table_name), 'INSERT') AS can_insert,
          has_table_privilege('auth_maintainer', format('public.%I', t.table_name), 'UPDATE') AS can_update,
          has_table_privilege('auth_maintainer', format('public.%I', t.table_name), 'DELETE') AS can_delete,
          has_table_privilege('auth_maintainer', format('public.%I', t.table_name), 'TRUNCATE') AS can_truncate
        FROM unnest(ARRAY[
          'user_sessions',
          'mfa_challenges',
          'auth_rate_limit_attempts',
          'audit_ledger',
          'users',
          'roles',
          'platform_owner'
        ]::text[]) AS t(table_name)
      `);

      const allowedRetentionTables = new Set([
        'user_sessions',
        'mfa_challenges',
        'auth_rate_limit_attempts',
      ]);
      for (const row of maintainerPrivsRes.rows) {
        const isAllowed = allowedRetentionTables.has(row.table_name);
        expect(row).toEqual({
          table_name: row.table_name,
          can_select: isAllowed,
          can_insert: false,
          can_update: false,
          can_delete: isAllowed,
          can_truncate: false,
        });
      }

      const userId = randomUUID();
      await appPool.query(
        `INSERT INTO public.users (id, email, user_type, account_status)
         VALUES ($1, $2, 'READER', 'ACTIVE')`,
        [userId, `purge-${userId}@example.com`]
      );

      // Active session (retained), expired session (purged), old revoked >24h (purged), recent revoked <24h (retained)
      const activeSessionId = randomUUID();
      const expiredSessionId = randomUUID();
      const oldRevokedSessionId = randomUUID();
      const recentRevokedSessionId = randomUUID();
      const zeroHex = '0'.repeat(64);
      await appPool.query(
        `INSERT INTO public.user_sessions (id, user_id, token_hash, csrf_token_hash, authentication_level, idle_expires_at, absolute_expires_at, revoked_at)
         VALUES
           ($1, $5, $6, $6, 'password', now() + interval '1 hour', now() + interval '10 hours', NULL),
           ($2, $5, $7, $6, 'password', now() - interval '5 minutes', now() + interval '10 hours', NULL),
           ($3, $5, $8, $6, 'password', now() + interval '1 hour', now() + interval '10 hours', now() - interval '25 hours'),
           ($4, $5, $9, $6, 'password', now() + interval '1 hour', now() + interval '10 hours', now() - interval '1 hour')`,
        [
          activeSessionId,
          expiredSessionId,
          oldRevokedSessionId,
          recentRevokedSessionId,
          userId,
          zeroHex,
          '1'.repeat(64),
          '2'.repeat(64),
          '3'.repeat(64),
        ]
      );

      // F4 3 required challenge cases + active unconsumed challenge:
      // - activeChallengeId: unconsumed & unexpired -> survives
      // - expiredUnconsumedChallengeId: unconsumed & expired -> deleted immediately
      // - consumed10mAgoExpiredId: consumed 10 minutes ago (even though expires_at passed 5 min ago!) -> survives 1h retention
      // - consumed2hAgoId: consumed 2 hours ago -> deleted
      const activeChallengeId = randomUUID();
      const expiredUnconsumedChallengeId = randomUUID();
      const consumed10mAgoExpiredId = randomUUID();
      const consumed2hAgoId = randomUUID();
      await appPool.query(
        `INSERT INTO public.mfa_challenges (id, user_id, token_hash, expires_at, consumed_at)
         VALUES
           ($1, $5, $6, now() + interval '4 minutes', NULL),
           ($2, $5, $7, now() - interval '1 minute', NULL),
           ($3, $5, $8, now() - interval '5 minutes', now() - interval '10 minutes'),
           ($4, $5, $9, now() - interval '2 hours', now() - interval '2 hours')`,
        [
          activeChallengeId,
          expiredUnconsumedChallengeId,
          consumed10mAgoExpiredId,
          consumed2hAgoId,
          userId,
          '4'.repeat(64),
          '5'.repeat(64),
          '6'.repeat(64),
          '9'.repeat(64),
        ]
      );

      // Active rate limit (retained) + expired rate limit (purged) including totp_ip (F8)
      await appPool.query(
        `INSERT INTO public.auth_rate_limit_attempts (bucket_key, scope, attempt_kind, attempted_at, expires_at)
         VALUES
           ($1, 'login', 'failed', now(), now() + interval '10 minutes'),
           ($2, 'totp_ip', 'pending', now() - interval '2 minutes', now() - interval '1 minute')`,
        ['7'.repeat(64), '8'.repeat(64)]
      );

      const firstPurge = await purgeExpiredAuthRecords(appPool);
      expect(firstPurge.deletedSessions).toBeGreaterThanOrEqual(2);
      expect(firstPurge.deletedMfaChallenges).toBeGreaterThanOrEqual(2);
      expect(firstPurge.deletedRateLimitAttempts).toBeGreaterThanOrEqual(1);

      const secondPurge = await purgeExpiredAuthRecords(appPool);
      expect(secondPurge).toEqual({
        deletedSessions: 0,
        deletedMfaChallenges: 0,
        deletedRateLimitAttempts: 0,
      });

      const remainingSessions = await appPool.query<{ id: string }>(
        'SELECT id FROM public.user_sessions WHERE user_id = $1 ORDER BY id',
        [userId]
      );
      expect(remainingSessions.rows.map((r) => r.id).sort()).toEqual(
        [activeSessionId, recentRevokedSessionId].sort()
      );

      const remainingChallenges = await appPool.query<{ id: string }>(
        'SELECT id FROM public.mfa_challenges WHERE user_id = $1 ORDER BY id',
        [userId]
      );
      expect(remainingChallenges.rows.map((r) => r.id).sort()).toEqual(
        [activeChallengeId, consumed10mAgoExpiredId].sort()
      );

      // 7: Direct DELETE by app on user_sessions and mfa_challenges remains blocked (42501)
      await expect(appPool.query('DELETE FROM public.user_sessions')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appPool.query('DELETE FROM public.mfa_challenges')).rejects.toMatchObject({
        code: '42501',
      });
    });

    it('AIR-09: sanitises denied secret categories via shared appendAuditEvent and preserves hash consistency in PostgreSQL 16', async () => {
      const client = await appPool.connect();
      let insertedSeq: bigint;
      try {
        await client.query('BEGIN');
        const originalPayload = {
          stage: 'air09_pg_check',
          reason: 'sanitisation_verification',
          role: 'ADMIN',
          entityId: 'staff-001',
          sessionId: 'session-public-id',
          tokenType: 'session',
          tokenCount: 1,
          password: 'PG_SECRET_PASSWORD',
          passwordHash: 'PG_SECRET_HASH',
          totp_secret_encrypted: 'PG_SECRET_TOTP',
          'x-csrf-token': 'PG_SECRET_CSRF',
          recoveryCodes: ['PG_SECRET_RECOVERY'],
          encryptionKey: 'PG_SECRET_KEY',
          nested: {
            tokenType: 'nested_safe',
            accessToken: 'PG_SECRET_ACCESS',
            'mfa-code': '987654',
          },
          items: [{ reason: 'safe_item', cookie: 'PG_SECRET_COOKIE', tokenCount: 3 }],
        };

        const appended = await appendAuditEvent(client, {
          actorUserId: null,
          actorType: 'SYSTEM_INTERNAL',
          action: 'AIR09_PG_TEST',
          entityType: 'audit_ledger',
          entityId: 'air09-pg',
          payloadSnapshot: originalPayload,
        });
        insertedSeq = appended.sequenceNumber;
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const persistedRes = await appPool.query<{ payload_snapshot: Record<string, unknown> }>(
        'SELECT payload_snapshot FROM public.audit_ledger WHERE sequence_number = $1',
        [insertedSeq.toString()]
      );
      const persisted = persistedRes.rows[0]!.payload_snapshot;
      const persistedJson = JSON.stringify(persisted);
      expect(persistedJson).not.toContain('PG_SECRET_');
      expect(persistedJson).not.toContain('987654');
      expect(persisted).toEqual({
        stage: 'air09_pg_check',
        reason: 'sanitisation_verification',
        role: 'ADMIN',
        entityId: 'staff-001',
        sessionId: 'session-public-id',
        tokenType: 'session',
        tokenCount: 1,
        nested: { tokenType: 'nested_safe' },
        items: [{ reason: 'safe_item', tokenCount: 3 }],
      });

      const verifyRes = await verifyAuditLedgerInternal(appPool);
      expect(verifyRes.isValid).toBe(true);
    });
  }
);
