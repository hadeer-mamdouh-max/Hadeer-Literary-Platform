# ARCHITECTURE CLARIFICATIONS — USER RETENTION, PRIVILEGE SEPARATION & AUDIT LEDGER INTEGRITY

> **Document Status**: Approved Architecture Clarifications (Supplements Authoritative Baseline)
> **Authoritative Baseline**: [`docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md`](CONSOLIDATED_ARCHITECTURE_BASELINE.md)
> **Supported Database Engine**: **PostgreSQL 16** (per Baseline §4)
> **Implementation Status: Partially Implemented** — `packages/db/sql/bootstrap_roles.sql` defines the three PostgreSQL roles (`migrator`, `app`, `audit_writer`) and the schema-hardening statements; it is a manual pre-migration script, and its execution has not been verified against any deployed environment. `audit_ledger`, `audit_append`, `audit_build_preimage` and `audit_verify_chain` are defined in migrations `0003_audit_ledger.sql` and `0004_fix_audit_append_privileges.sql` (commit `a83d87a`), and the `MIGRATION_DATABASE_URL` / `DATABASE_URL` split is implemented in `packages/db/drizzle.config.ts` and `packages/db/src/client.ts`. Not implemented: the initial `platform_owner` record, runtime table grants for `app` on the eight non-audit Batch 1 tables, and the periodic verification job. The five PostgreSQL 16 integration tests are recorded as passing on a disposable local instance in commit `a83d87a`; they were not re-run for this documentation change.
>
> **Scope Notice**: Documentation-only clarification record. Does not invent new ADR numbers or silently rewrite the approved Baseline. Explicit conflicts with the Baseline are documented directly below.

---

## 1. Decision Summary & Implementation Status

| Clarification ID | Title                                                    | Related Baseline References                                                | Conflict with Baseline?                                                                                                                                                                                                                                                                                    | Implementation Status                                                                                                                 |
| :--------------- | :------------------------------------------------------- | :------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| **N-01**         | User Retention and Audit Actor Referential Integrity     | §4.1 (`users`, `audit_ledger`), §9 (Migration Batch 1), `AIR-04`, `AIR-07` | **Yes** — Supersedes `ON DELETE SET NULL` on `audit_ledger.actor_user_id` (§4.1) with `ON DELETE RESTRICT` and forbids physical user deletion.                                                                                                                                                             | **Partially implemented** (`a83d87a`) — `audit_ledger.actor_user_id` uses `ON DELETE RESTRICT`, and the integration suite asserts that `migrator` cannot delete a user referenced by the ledger (SQLSTATE 23503; recorded as passing on a disposable local instance, not re-run for this documentation change). Not implemented: any guard against deleting a user that has no audit reference, and the runtime `SELECT` / `INSERT` / `UPDATE`-without-`DELETE` grants on the eight non-audit Batch 1 tables (`app` currently holds no table privilege on them). |
| **D-01**         | Three-Role PostgreSQL Privilege Separation               | `ADR-11`, `AIR-04`, §4.1 (`audit_ledger` `REVOKE` clause), §9              | **Yes (Expansion)** — Replaces single-URL assumption and baseline `PUBLIC`-only revocation with three distinct PostgreSQL roles, `MIGRATION_DATABASE_URL` vs. `DATABASE_URL` separation, and `SECURITY DEFINER` write mediation.                                                                           | **Implemented in the repository** (`a83d87a`) — `bootstrap_roles.sql` defines the three roles and the schema-hardening statements, and is intended to be executed manually before migrations; its execution against any deployed environment has not been verified. `MIGRATION_DATABASE_URL` is enforced for `migrate` / `studio` / `push` / `pull` / `up` in `drizzle.config.ts`, and the runtime client reads only `DATABASE_URL`. Not implemented: runtime table grants for `app` on the eight non-audit Batch 1 tables. |
| **D-03**         | Database-Managed SHA-256 Audit Hash Chain & Verification | `ADR-11`, `AIR-04`, `AIR-05`, `AIR-09`, §4.1 (`audit_ledger`)              | **Yes (Refinement)** — Clarifies `occurred_at` must use `clock_timestamp()` captured once inside the write function rather than column-level `DEFAULT CURRENT_TIMESTAMP` (§4.1), adds actor-integrity `CHECK`, and fixes deterministic serialization, locking, sequence semantics, and verification rules. | Implemented (`a83d87a`) — `audit_ledger` with hex `CHECK` constraints, `clock_timestamp()` captured once inside `audit_append`, advisory lock `4939529883782066788`, and a read-only `audit_verify_chain`. The periodic verification job remains open. |

Verification basis: five PostgreSQL 16 integration tests pass against a dedicated disposable local instance. No retained, staging or production database has been verified.

---

## 2. N-01 — User Retention and Audit Actor Referential Integrity

### 2.1 Finalized Decision

1. **System-Wide Prohibition on Physical User Deletion**:
   User accounts in `users` must never be physically deleted (`DELETE FROM users ...`) through normal application workflows, API endpoints, or administrative tools.
2. **Status-Based Deactivation**:
   Account closure and deactivation must transition `users.account_status` to `'DEACTIVATED'` (enforced by `chk_users_account_status` in `users`).
3. **Preservation of Historical Relationships**:
   User records and their historical foreign-key relationships across governance, editorial, financial, and audit entities must remain intact.
4. **Runtime Privilege Enforcement (`app` Role)**:
   The runtime `app` PostgreSQL role must have **no `DELETE` privileges** on `users` or on governance tables (`platform_owner`, `roles`, `user_roles`, `persons`, `person_languages`, `organization_memberships`).
5. **Strict Audit Actor Referential Integrity (`ON DELETE RESTRICT`)**:
   `audit_ledger.actor_user_id` must reference `users(id)` with `ON DELETE RESTRICT` rather than `ON DELETE SET NULL`. Any attempt to physically delete a `users` row referenced by historical audit events fails at the database constraint layer.
6. **Defense-in-Depth Scope (`ON DELETE RESTRICT` Alone Is Insufficient)**:
   `ON DELETE RESTRICT` on `audit_ledger.actor_user_id` **alone** does not prevent deletion of a user who has **zero** `audit_ledger` references (for example, a newly registered user prior to any audited action). Consequently, N-01 is a **system-level retention policy** enforced jointly by:
   - Database role privileges (revoking/omitting `DELETE` on `users` and governance tables from `app`),
   - Application/domain service contracts (prohibiting physical deletion workflows and enforcing `account_status = 'DEACTIVATED'`), and
   - `ON DELETE RESTRICT` on `audit_ledger.actor_user_id` to protect referenced actor histories against even privileged manual maintenance mistakes.

### 2.2 Baseline Discrepancy

- **Baseline Specification** ([`CONSOLIDATED_ARCHITECTURE_BASELINE.md`](CONSOLIDATED_ARCHITECTURE_BASELINE.md), §4.1, `audit_ledger`):
  ```sql
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ```
- **Clarification N-01 Requirement**:
  ```sql
  actor_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  ```
- **Rationale**: Using `ON DELETE SET NULL` would erase the actor identity on historical audit records if a user row were ever deleted. `ON DELETE RESTRICT` preserves actor attribution and provides tamper-evident audit history alongside financial immutability patterns (`AIR-07`).

### 2.3 Implementation Details Still Requiring Specification

- **GDPR / Privacy Anonymization Interplay**: While physical deletion of `users` rows is prohibited under N-01, handling of PII fields (such as `email`, `password_hash`, `totp_secret_encrypted`) during formal statutory erasure workflows (cf. `PHASE_0_BLUEPRINT.md` §18.2 vs. `CONSOLIDATED_ARCHITECTURE_BASELINE.md`) requires an explicit operational specification prior to Phase 11/12 user erasure endpoints.
- **Secondary User FK Alignment**: Whether `assigned_by` on `platform_owner` and `user_roles` (currently defaulting to PostgreSQL `NO ACTION`) or `editor_user_id` in Phase 5 `expression_revisions` (listed as `ON DELETE SET NULL` in Baseline §4.2) should likewise standardize on `ON DELETE RESTRICT` remains to be confirmed before Phase 5.

---

## 3. D-01 — Three-Role PostgreSQL Privilege Separation

### 3.1 Finalized Decision

To enforce **ADR-11** (_Tamper-Evident Cryptographic Audit Ledger_) and **AIR-04** (_Append-Only Audit Ledger_) at the database engine boundary, PostgreSQL access must be partitioned across **three distinct roles** with non-overlapping responsibilities.

#### Role 1: `migrator` (Schema & Migration Role)

- **Responsibilities**: Owns database schemas, tables (including `audit_ledger`), constraints, indexes, and sequence objects required by the migration lifecycle; executes DDL migrations (`drizzle-kit migrate`).
- **Connection Configuration**: Uses dedicated `MIGRATION_DATABASE_URL`.
- **Prohibition**: Must **never** be used by the running Express API (`apps/api`), background workers, or application runtime pools.

#### Role 2: `app` (Runtime Application Role)

- **Responsibilities**: Used exclusively by the running application and worker services via `DATABASE_URL`.
- **Audit Ledger Permissions**:
  - Granted `SELECT` privilege on `audit_ledger` (for audit inspection and read-only integrity verification).
  - Must **not** own `audit_ledger` or the audit-writing function.
  - Must **not** hold direct `INSERT`, `UPDATE`, `DELETE`, or `TRUNCATE` privileges on `audit_ledger` (whether granted directly, via `PUBLIC`, or inherited through role membership).
  - Must append audit events **exclusively** by invoking the dedicated PostgreSQL `SECURITY DEFINER` audit-writing function.
- **User & Governance Retention Boundary**: Must hold **no `DELETE` privileges** on `users` or governance tables (`N-01`).
- **Least Privilege**: Must not hold table ownership, DDL permissions, role-management permissions, or unnecessary elevated privileges.

#### Role 3: Dedicated Function Owner Role (Non-Login Audit Definer)

- **Responsibilities**: A separate, non-login PostgreSQL role (`NOLOGIN`) that owns the `SECURITY DEFINER` audit-writing function.
- **Connection Prohibition**: Must **never** be used as an application connection role (`DATABASE_URL`) or migration connection role (`MIGRATION_DATABASE_URL`).
- **Least Privilege**:
  - Granted **only** the minimal privileges required for the audit-writing function to append events (specifically `INSERT` and `SELECT` on `audit_ledger` to read the latest `current_hash` and insert the next row, plus `USAGE, SELECT` on the `audit_ledger_sequence_number_seq` sequence).
  - Must **never** receive `UPDATE`, `DELETE`, or `TRUNCATE` privileges on `audit_ledger`, schema-wide administrative privileges (`CREATE`, `SUPERUSER`, `BYPASSRLS`), or access to unrelated tables.

### 3.2 `SECURITY DEFINER` Audit-Writing Function Requirements

The PostgreSQL audit-writing function must satisfy all of the following hardening requirements:

1. **Ownership**: Owned by the dedicated `NOLOGIN` function-owner role (not `migrator` and not `app`).
2. **Execution Context**: Declared `SECURITY DEFINER` so appends execute strictly with the minimal privileges of the dedicated function-owner role.
3. **Trusted Explicit `search_path`**: Configured explicitly on the function definition with `pg_catalog` first and **no untrusted writable schemas** (for example, `SET search_path = pg_catalog, public` only if `CREATE` on `public` is revoked from `PUBLIC` and non-admin roles as enforced by PostgreSQL 15+, or `SET search_path = pg_catalog` with full schema qualification throughout).
4. **Schema-Qualified Object References**: Every table, sequence, type, and function reference inside the function body must be explicitly schema-qualified (e.g., `public.audit_ledger`, `pg_catalog.pg_advisory_xact_lock(...)`, `pg_catalog.clock_timestamp()`).
5. **Restricted `EXECUTE` Privileges**:
   - `REVOKE ALL ON FUNCTION ... FROM PUBLIC;`
   - `GRANT EXECUTE ON FUNCTION ... TO app;` (granted strictly to the intended runtime `app` role).
6. **No Unnecessary Privilege Escalation**: The function must perform no dynamic SQL over untrusted identifiers, must not alter session roles (`SET ROLE`), and must not execute privileged administrative actions.
7. **No Inherited Write Privileges**: Role membership grants must ensure `app` has no inherited membership in `migrator` or the dedicated function-owner role.

### 3.3 `DATABASE_URL` vs. `MIGRATION_DATABASE_URL` Separation

- **`DATABASE_URL`**: Configures the runtime connection pool (`packages/db/src/client.ts`) using `app` role credentials.
- **`MIGRATION_DATABASE_URL`**: Must configure Drizzle Kit migrations (`packages/db/drizzle.config.ts`) using `migrator` role credentials so DDL ownership and migration execution remain strictly isolated from runtime application privileges.

### 3.4 Baseline Discrepancy

- **Baseline Specification** ([`CONSOLIDATED_ARCHITECTURE_BASELINE.md`](CONSOLIDATED_ARCHITECTURE_BASELINE.md), §4.1, line 271 & `ADR-11`):
  - Baseline §4.1 only specifies `REVOKE UPDATE, DELETE, TRUNCATE ON audit_ledger FROM PUBLIC;` and does not define the three-role separation, `INSERT` revocation from `app`, `DELETE` restriction on `users`/governance tables, `SECURITY DEFINER` mediation, or `MIGRATION_DATABASE_URL`.
- **Clarification D-01 Requirement**:
  - Revoking `UPDATE, DELETE, TRUNCATE` from `PUBLIC` alone is insufficient if the application connects as table owner or holds direct `INSERT` privileges (allowing arbitrary hash fabrication or bypassing advisory-lock serialization). D-01 establishes strict three-role privilege separation and `SECURITY DEFINER` mediation.

### 3.5 Implementation Details — Resolved

- **Exact PostgreSQL Role Identifiers & Provisioning**: Decided. The roles are `migrator` (`LOGIN`, `NOINHERIT`), `app` (`LOGIN`, `INHERIT`) and `audit_writer` (`NOLOGIN`, `NOINHERIT`), created idempotently inside a `DO` block in `packages/db/sql/bootstrap_roles.sql`. That script is intended to be run manually as a superuser before any Drizzle migration; the repository records no verification that it has been executed against a deployed environment. `app` is never granted membership in `migrator` or `audit_writer`; `audit_writer` is granted to `migrator` only so a migration can transfer function ownership. Passwords are `CHANGE_ME_*` placeholders that must be replaced per environment.

- **Target Schema Hardening Verification**: Decided and defined in `bootstrap_roles.sql`: `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, `REVOKE CREATE ON SCHEMA public FROM app`, `ALTER SCHEMA public OWNER TO migrator`, then `USAGE, CREATE` to `migrator` and `USAGE` to `app` and `audit_writer`. Verification against a deployed database has not been performed. Every audit function sets `search_path = pg_catalog` and schema-qualifies each object reference.

- **`drizzle.config.ts` Command Mapping**: Decided and implemented. `drizzle.config.ts` throws unless `MIGRATION_DATABASE_URL` is set for `migrate`, `studio`, `push`, `pull` and `up`; `db:generate` and `db:check` need no database URL. `db:studio` therefore uses `MIGRATION_DATABASE_URL`, not `DATABASE_URL`. The runtime pool in `packages/db/src/client.ts` reads `DATABASE_URL` only.

- **Drizzle Kit Compatibility with Ownership & `SECURITY DEFINER` SQL**: Decided and implemented, and it exposed a real defect. `migrator` can run `ALTER FUNCTION ... OWNER TO audit_writer` only while holding `CREATE` on schema `public`; migration `0003` grants that privilege and revokes it in the same migration. But `0003` transferred ownership before revoking `PUBLIC` `EXECUTE`, so its `REVOKE` and `GRANT` were silently ignored with warnings. `0004_fix_audit_append_privileges.sql` repairs the ACL by assuming the owner role explicitly, re-running the `REVOKE` / `GRANT`, and asserting the resulting ACL is exactly two entries.

---

## 4. D-03 — Database-Managed SHA-256 Audit Hash Chain & Actor Integrity

### 4.1 Actor Integrity Constraint

The `audit_ledger` table must enforce actor identity consistency alongside Baseline §4.1:

- `actor_type` must be `NOT NULL` (`VARCHAR(30) NOT NULL CHECK (actor_type IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER', 'SYSTEM_INTERNAL', 'PAYMENT_WEBHOOK'))`).
- Approved system actor types (`'SYSTEM_INTERNAL'`, `'PAYMENT_WEBHOOK'`) may have `actor_user_id IS NULL`.
- Human/user-backed actor types (`'PLATFORM_OWNER'`, `'STAFF_USER'`, `'READER_USER'`) require a non-NULL `actor_user_id`, enforced at the storage level by:

```sql
CHECK (
  actor_type NOT IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER')
  OR actor_user_id IS NOT NULL
)
```

### 4.2 Database-Managed Hash Chain Execution Sequence & Isolation Enforcement

Cryptographic hash generation and row insertion for `audit_ledger` must execute **atomically inside the same PostgreSQL `SECURITY DEFINER` audit-writing function**. Application code must never compute `previous_hash` or `current_hash` externally or pass hashes as trusted inputs.

#### Transaction Isolation & Volatility Requirements (`READ COMMITTED` + Explicit `VOLATILE`)

- Every transaction invoking the audit-writing function must run under PostgreSQL `READ COMMITTED` transaction isolation.
- As a mandatory runtime requirement, the future audit-append function itself **must** enforce this isolation level before reading the chain tip or appending an entry:

```sql
IF current_setting('transaction_isolation') <> 'read committed' THEN
  RAISE EXCEPTION 'audit_append requires READ COMMITTED';
END IF;
```

- **Explicit `VOLATILE` Declaration**: The future `SECURITY DEFINER` audit-append function **must** be explicitly declared `VOLATILE` in its DDL definition (do not rely implicitly on PostgreSQL's default volatility classification). The function **must not** be declared `STABLE` or `IMMUTABLE`.
- **Concurrency Rationale**: Under `REPEATABLE READ` (or stricter snapshot isolation), a transaction's snapshot is frozen prior to acquiring or waiting on `pg_advisory_xact_lock(...)`. Acquiring a transaction-scoped advisory lock does **not** refresh an existing snapshot; therefore, a waiting transaction could read a stale `current_hash` from before a concurrent commit and produce a hash-chain fork. Furthermore, even within a `READ COMMITTED` transaction, PostgreSQL `STABLE` and `IMMUTABLE` functions reuse the calling query's snapshot, whereas `VOLATILE` functions obtain a fresh snapshot for each SQL query they execute—ensuring the chain-tip read after `pg_advisory_xact_lock(...)` sees all prior committed chain entries.

#### Required Execution Steps

The audit-writing function must execute these steps in order:

1. **Enforce `READ COMMITTED` Isolation**:
   Execute the mandatory isolation guard (`IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'audit_append requires READ COMMITTED'; END IF;`) prior to any chain read or append.
2. **Acquire Transaction-Scoped Advisory Lock**:
   Call `pg_advisory_xact_lock(...)` with a dedicated, stable 64-bit integer (or two-32-bit-integer) lock key reserved exclusively for `audit_ledger` serialization. This serializes concurrent audit appends across transactions, prevents hash-chain forks, and releases automatically on `COMMIT` or `ROLLBACK`.
3. **Capture `occurred_at` Exactly Once**:
   Evaluate `clock_timestamp()` **exactly once** into a local variable (for example, `v_occurred_at := pg_catalog.clock_timestamp();`). This exact timestamp value must be used for **both** hash serialization and `INSERT`.
4. **Read Latest Chain Tip**:
   Query the latest committed `current_hash` from `audit_ledger` (ordered by `sequence_number DESC LIMIT 1`) **only after** verifying isolation and acquiring the advisory lock.
5. **Genesis Fallback**:
   When `audit_ledger` is empty (no prior rows), set `previous_hash` to 64 ASCII zero characters (`repeat('0', 64)`).
6. **Construct Deterministic Framed Hash Input**:
   Serialize the 10 specified fields in exact order using explicit UTF-8 conversion and the binary field-framing contract in Section 4.3.
7. **Calculate SHA-256 Inside PostgreSQL**:
   Hash the exact concatenated `bytea` preimage using built-in PostgreSQL SHA-256 (`encode(pg_catalog.sha256(preimage), 'hex')`) with zero `pgcrypto` dependency, yielding a 64-character lowercase hexadecimal digest for `current_hash`.
8. **Insert Audit Row**:
   Insert the new `audit_ledger` record with `occurred_at = v_occurred_at`, `previous_hash`, `current_hash`, and all actor/entity/payload columns.

### 4.3 Exact Audit Hash Serialization Contract

#### Ordered Hash Input Fields

The SHA-256 preimage consists of **exactly these 10 fields in this exact order**:

1. `previous_hash`
2. `actor_user_id`
3. `actor_type`
4. `action`
5. `entity_type`
6. `entity_id`
7. `payload_snapshot`
8. `ip_address`
9. `user_agent`
10. `occurred_at`

`sequence_number` is **excluded** from the hash input and is used solely for deterministic traversal order during verification.

#### Binary Field Framing & UTF-8 Byte Conversion

Before calculating length or applying framing, every non-`NULL` textual field representation `value` must be explicitly converted to UTF-8 `bytea` bytes using `convert_to(value, 'UTF8')` (schema-qualified as `pg_catalog.convert_to(value, 'UTF8')`).

Every field `1..10` is encoded sequentially into a byte sequence (`bytea`) using this exact framing:

- **1-byte NULL/presence marker**:
  - `0x00` indicates SQL `NULL`.
  - `0x01` indicates a non-`NULL` value.
- **4-byte unsigned length prefix in big-endian byte order** (`uint32be`):
  - For SQL `NULL` (`0x00`): length = `0` (`0x00000000`), followed by **0 value bytes** (5 bytes total).
  - For non-`NULL` (`0x01`): length = actual **UTF-8 byte count** of `convert_to(value, 'UTF8')` (never the character count), followed immediately by those exact UTF-8 bytes.
- **Empty String vs. SQL `NULL` Distinction**:
  - SQL `NULL` encodes as `0x00 || 0x00000000`.
  - An empty string (`''`) encodes as `0x01 || 0x00000000`.

#### SHA-256 Computation

The digest is computed directly on the concatenated `bytea` `preimage` using PostgreSQL's built-in SHA-256 function (no `pgcrypto` dependency):

```sql
encode(pg_catalog.sha256(preimage), 'hex')
```

#### Deterministic Textual Representations (Before UTF-8 Encoding & Framing)

Every field type defined in Baseline §4.1 (`CONSOLIDATED_ARCHITECTURE_BASELINE.md`, lines 253–266) maps deterministically to UTF-8 text independent of session locale, `DateStyle`, `TimeZone`, or implicit runtime casts:

| Order | Column             | Baseline DDL Type       | Deterministic Textual Representation                                                                                                                                                     |
| :---: | :----------------- | :---------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1   | `previous_hash`    | `CHAR(64) NOT NULL`     | Exact 64 lowercase hexadecimal ASCII characters (`[0-9a-f]{64}`, or `0` × 64 for genesis), cast via `previous_hash::text` (no blank-padding artifacts when constrained to 64 hex chars). |
|   2   | `actor_user_id`    | `UUID` (nullable)       | Lowercase canonical hyphenated UUID text (`actor_user_id::text`) when non-`NULL`; SQL `NULL` framing when `NULL`.                                                                        |
|   3   | `actor_type`       | `VARCHAR(30) NOT NULL`  | Exact stored string (`actor_type::text`), restricted to the `CHECK`-validated ASCII enum literals.                                                                                       |
|   4   | `action`           | `VARCHAR(100) NOT NULL` | Exact stored string (`action::text`) as UTF-8.                                                                                                                                           |
|   5   | `entity_type`      | `VARCHAR(50) NOT NULL`  | Exact stored string (`entity_type::text`) as UTF-8.                                                                                                                                      |
|   6   | `entity_id`        | `VARCHAR(128) NOT NULL` | Exact stored string (`entity_id::text`) as UTF-8.                                                                                                                                        |
|   7   | `payload_snapshot` | `JSONB NOT NULL`        | PostgreSQL `payload_snapshot::text` encoded as UTF-8 (see PostgreSQL-version caveat below).                                                                                              |
|   8   | `ip_address`       | `INET` (nullable)       | PostgreSQL's textual output representation for the stored `INET` value (`ip_address::text`, locale-independent) when non-`NULL`; SQL `NULL` framing when `NULL`.                         |
|   9   | `user_agent`       | `TEXT` (nullable)       | Exact stored string (`user_agent`) as UTF-8 when non-`NULL`; SQL `NULL` framing when `NULL`.                                                                                             |
|  10   | `occurred_at`      | `TIMESTAMPTZ NOT NULL`  | Formatted explicitly in UTC with exactly six fractional microsecond digits via:<br>`to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`                            |

#### PostgreSQL `JSONB` Serialization Scope & Major-Version Upgrade Rule

- PostgreSQL `jsonb` does **not** preserve input key order, insignificant whitespace, or duplicate object keys, and produces PostgreSQL's internal `jsonb::text` textual representation.
- **This is explicitly a PostgreSQL-environment-specific serialization contract** tied to the supported database version (**PostgreSQL 16**), **not** a universal canonical JSON serialization standard.
- Both audit insertion and integrity verification must execute using this identical PostgreSQL `jsonb::text` serialization contract (converted to UTF-8 via `convert_to(..., 'UTF8')`).
- **Upgrade Gate**: Any upgrade to a newer PostgreSQL major version (e.g., PostgreSQL 17+) requires an explicit compatibility verification test against existing `audit_ledger` chains before upgrading production instances.

#### `sequence_number` Semantics & Chain Ordering

- **Gaps Are Valid and Expected**: Gaps in `audit_ledger.sequence_number` (`BIGSERIAL`) are normal PostgreSQL sequence behavior and do **not** constitute evidence that an audit record was deleted.
- **Rollback Behavior**: PostgreSQL sequences advance outside transaction rollback; failed, aborted, or rolled-back transactions consume `sequence_number` values without inserting a row into `audit_ledger`.
- **Authoritative Ordering**: Cryptographic hash-chain linkage (`row[i].previous_hash = row[i - 1].current_hash`, starting from the 64-zero genesis anchor), **not numerical continuity (`n + 1`)**, establishes event ordering and tamper-evident audit history.
- **Verifier Contract**: Integrity verification must traverse rows ordered by `sequence_number ASC` and validate actual `previous_hash` → `current_hash` links rather than assuming consecutive sequence numbers.

### 4.4 Baseline Discrepancy

- **Baseline Specification** ([`CONSOLIDATED_ARCHITECTURE_BASELINE.md`](CONSOLIDATED_ARCHITECTURE_BASELINE.md), §4.1, lines 254–266):
  - Defines `occurred_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,` and omits server-side advisory locking, the actor-integrity `CHECK`, `clock_timestamp()` capture, and the binary framing/serialization contract.
- **Clarification D-03 Requirement**:
  - `occurred_at` must be captured once via `clock_timestamp()` inside the audit-writing function and used identically for serialization and insertion, preventing concurrent-transaction timestamp inversions against `sequence_number`.
  - Adds explicit actor-integrity `CHECK` and pins the 10-field binary framing + SHA-256 contract.

### 4.5 Implementation Details Still Requiring Specification

1. Advisory lock key: decided and implemented. The key is the first 8 bytes of SHA-256('audit_ledger') (448cbc423041b264) read as a big-endian signed 64-bit integer, giving 4939529883782066788. audit_append takes pg_advisory_xact_lock on that key inside the transaction.
2. Hash format constraints: decided and implemented. previous_hash and current_hash are constrained to ^[0-9a-f]{64}$; the genesis value of 64 zeros passes, uppercase hex and short values are rejected.
3. **Sensitive Data Exclusion (`AIR-09`)**: Runtime/domain validation rules ensuring secrets (`password_hash`, `totp_secret_encrypted`, tokens) are stripped before passing `payload_snapshot` to the audit function. **Status: Proposed by implementation on `fix/phase4-batch2` (PR #1, baseline HEAD `713b54b`) — awaiting owner approval** (see Section 6 `P4-04` below; verified on local PG 16.16 at `713b54b` [`15/15` tests passed, `PG_EXIT=0`]; post-review-fix PG re-verification pending before merge).

---

## 5. Periodic Integrity Verification

### 5.1 Finalized Decision

A scheduled integrity-verification job must periodically audit the cryptographic integrity of `audit_ledger`:

1. **Traversal from Genesis**:
   Traverse `audit_ledger` rows ordered by `sequence_number ASC` (treating sequence gaps as valid), starting from the expected genesis anchor (`previous_hash = repeat('0', 64)`).
2. **Per-Event Digest Verification**:
   Recompute the expected SHA-256 digest using the **exact same 10-field binary framing and serialization contract** (Section 4.3) and verify it matches `current_hash`.
3. **Predecessor Link Verification**:
   Verify that the first row's `previous_hash` equals 64 `'0'` characters and every subsequent row's `previous_hash` equals the immediately preceding committed row's `current_hash`.
4. **Tamper / Anomaly Reporting**:
   Emit high-priority operational alerts and structured verification reports identifying any broken `previous_hash` links, unexpected genesis records, or modified column values (`computed_hash <> current_hash`).
5. **Strictly Non-Mutating**:
   The verification job must **never** modify, delete, re-hash, or silently "repair" any record in `audit_ledger`.
6. **Read-Only Access Boundary**:
   Verification operates using **read-only (`SELECT`) access** to `audit_ledger` (e.g., via the `app` role, which holds `SELECT` on `audit_ledger`, or an equivalent read-only credential). It must **not** require direct write privileges to `audit_ledger`, while all audit writes remain strictly confined to the dedicated `SECURITY DEFINER` function.

### 5.2 Mandatory Repository Test Vector Requirement

Future `audit_ledger` implementation must include at least one deterministic audit hash test vector committed in the repository and verified against PostgreSQL 16. The test vector must specify:

- Exact input field values across all 10 fields in their canonical order (Section 4.3).
- Coverage of SQL `NULL` framing (`0x00 || 0x00000000`) versus empty-string framing (`0x01 || 0x00000000`).
- Coverage of multi-byte UTF-8 byte-length framing (`convert_to(value, 'UTF8')`, verifying byte count rather than character count).
- Exact concatenated preimage bytes (or their exact hexadecimal representation).
- Expected SHA-256 digest (`encode(pg_catalog.sha256(preimage), 'hex')`), generated and independently verified during implementation rather than estimated in advance.

### 5.3 Implementation Details Still Requiring Specification

- **Status — Periodic Audit Verification Scheduler & External Head-Hash Anchoring (`AIR-04`)**: The periodic read-only verification scheduler (`apps/api/src/security/audit-verify-scheduler.ts`, calling `verifyAuditLedgerInternal` on configurable `AUDIT_VERIFY_INTERVAL_MS`) is **committed on branch `fix/phase4-batch2` (PR #1, baseline HEAD `713b54b`)** and unit-tested with fake timers. **External head-hash anchoring (`P4-03`) remains `OPEN`** and unimplemented.
- **Execution Cadence & Trigger**: Whether verification runs via an internal scheduler / `job_queue` recurring task or an external cron/systemd timer, and exact verification frequency (e.g., hourly, daily).
- **Scale & Incremental Checkpointing Strategy**: At large ledger volumes, whether a full scan from genesis runs daily while an incremental check runs more frequently against a signed checkpoint (without relaxing periodic full-chain verification).
- **Alert Sink & Runbook**: Target notification channel (operational alert webhook, admin dashboard status, incident escalation) and lock-down response procedure if verification detects a mismatch.
- Verification function boundary: decided. audit_verify_chain stays SECURITY INVOKER, owned by migrator, with EXECUTE revoked from PUBLIC and granted to app; it reads the ledger with app's SELECT privilege. app also keeps EXECUTE on audit_build_preimage, which is IMMUTABLE, touches no data and only serialises its arguments. Converting the verifier to SECURITY DEFINER was rejected because it would widen the privilege surface for a read-only check.

---

## 6. Phase 4 Security, Recovery & Audit Hardening Clarifications

The following entries record Phase 4 architectural clarifications and open operational boundaries derived directly from the repository state (committed `master` at `e654da9`, branch `fix/phase4-batch2` PR #1 at baseline HEAD `713b54b`, plus PR #1 review fixes in the working tree).

### `P4-01` — Exclusion of Static Emergency Backup Codes

- **Decision**: Static single-use emergency backup codes are not implemented in Phase 4.
- **Reasoning**:
  - TOTP MFA (`apps/api/src/services/auth.service.ts`) covers normal multi-factor authentication.
  - Persisting an additional bank of static recovery digests widens the authentication storage and misuse attack surface.
  - Host-level offline recovery via `admin:mfa-reset` (`p4_3`) serves as the authoritative break-glass mechanism of last resort without creating HTTP or stored-code exposure.
- **Source Reference**: [`docs/architecture/PHASE_0_BLUEPRINT.md`](PHASE_0_BLUEPRINT.md), §8.2, Layer 1.
- **Review Date**: `2026-12-28`
- **Owner Approval Date**: `PENDING`
- **Status**: Proposed by implementation — awaiting owner approval *(emergency backup codes omitted by design on `master` at `e654da9` and `fix/phase4-batch2` at `713b54b`)*.

### `P4-02` — Break-Glass Recovery Authority & Key Material (`admin:mfa-reset`)

- **Decision**: The Phase 4 `p4_3` break-glass CLI (`npm run admin:mfa-reset`, compiled from `apps/api/src/cli/admin-mfa-reset.ts`) executes exclusively as a server-side CLI without HTTP routes or browser surface, connects through PostgreSQL `DATABASE_URL` (`app` role), requires explicit `--email` or `--user-id` targeting plus `--yes` confirmation, reads passwords solely from `stdin`, and reuses the existing `TOTP_ENCRYPTION_KEY` mechanism rather than introducing `APP_MASTER_KEY` or any secondary encryption key. Initial credential provisioning for newly SQL-bootstrapped accounts uses a separate two-step CLI (`npm run admin:set-password`, compiled from `apps/api/src/cli/admin-set-password.ts`) that rejects accounts already having a non-NULL `password_hash`.
- **Reasoning**: Reusing the established `TOTP_ENCRYPTION_KEY` configuration avoids dual key-custody systems (`APP_MASTER_KEY`), while separating initial provisioning (`admin:set-password`) from emergency reset (`admin:mfa-reset`) preserves clear audit attribution (`auth.breakglass.*` events vs. initial provisioning).
- **Source Reference**: [`docs/architecture/PHASE_0_BLUEPRINT.md`](PHASE_0_BLUEPRINT.md), §8.2, Layer 2 (lines 528–533).
- **Review Date**: `2026-12-28`
- **Owner Approval Date**: `PENDING`
- **Status**: Proposed by implementation — awaiting owner approval *(committed on `fix/phase4-batch2` PR #1 at baseline HEAD `713b54b`, where local PostgreSQL 16.16 verification passed `15/15` tests via `npm run test:pg`, `PG_EXIT=0`; post-review-fix PostgreSQL re-verification is still required before merge if `TEST_PG_ADMIN_URL` is available on the dedicated local test cluster)*.

### `P4-03` — AIR-04 External Head-Hash Anchor Options

- **Decision**: **UNRESOLVED (`OPEN`)**. The internal read-only ledger verification scheduler (`apps/api/src/security/audit-verify-scheduler.ts` calling `verifyAuditLedgerInternal`) is committed on branch `fix/phase4-batch2` (PR #1, baseline HEAD `713b54b`), while anchoring `audit_ledger.headHash` outside PostgreSQL remains open and is intentionally neither selected nor implemented in code yet.
- **Options Comparison**:

| Option | Tamper Resistance | Operational Complexity | Cost & Availability | Trust Assumptions | Recovery & Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. WORM / Immutable Object Storage (e.g., S3 / R2 Object Lock)** | High once written in compliance/governance retention mode; resilient against database superuser ledger rewrites | Low–moderate (signed scheduled upload per verified checkpoint + retention bucket lifecycle policy) | Very low marginal storage cost; inherits cloud object store multi-AZ availability | Trusts cloud IAM separation preventing the DB/app host from deleting/overwriting locked objects | Compare latest immutable checkpoint `last_sequence` + `head_hash` against `audit_verify_chain()` output |
| **2. External Timestamping / Anchoring Service (RFC 3161 TSA or Append-Only Log)** | Very high cryptographic non-repudiation of hash existence at time $t$ | Moderate (outbound TSA HTTP client, retry queue, certificate/receipt archiving & verification tooling) | Depends on external TSA SLA / rate quotas; requires resilient queuing during TSA outages | Trusts TSA signing hierarchy or third-party log operator neutrality | Verify signed timestamp receipt over periodic `head_hash` digests offline alongside `audit_verify_chain()` |
| **3. Separately Administered Security / Monitoring Sink (Write-Only SIEM / Log Archive)** | High if log sink enforces append-only ingestion under separate administrative credentials | Low if integrated with existing JSON log shipper; moderate if dedicated ingest endpoint & retention rules are added | Low–moderate depending on log retention volume and managed SIEM pricing | Trusts separation of duties between app DB admins and security log custodians | Query external log sink for last recorded `{ lastSequence, headHash }` prior to incident and cross-check DB chain |

- **Reasoning**: Comparing immutable object locks, external cryptographic timestamping, and segregated security log sinks preserves vendor flexibility prior to production deployment while making the residual PostgreSQL table-owner/superuser threat boundary explicit per AIR-04.
- **Source Reference**: [`docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md`](CONSOLIDATED_ARCHITECTURE_BASELINE.md), §7 (`AIR-04`), and `ARCHITECTURE_CLARIFICATIONS.md` §5.3.
- **Review Date**: `2026-12-28`
- **Status**: **`OPEN`** — external head-hash anchor not selected or implemented.

### `P4-04` — AIR-09 Centralized Audit Payload Sanitisation

- **Decision**: Unconditional audit payload sanitisation (`sanitizeAuditPayload` in `packages/db/src/audit.ts`) runs inside `appendAuditEvent` before serialising `$6::jsonb` to PostgreSQL `public.audit_append(...)`.
- **Implemented Enforcement & Guarantees**:
  - Recursively walks nested objects and arrays without mutating the caller's input `payloadSnapshot` object.
  - Normalizes each key once (`normalizeAuditPayloadKey`: removing non-alphanumeric characters via `/[^a-zA-Z0-9]/g` and converting to lowercase, covering `camelCase`, `snake_case`, and `kebab-case`) before applying the three ordered checks in `isDeniedAuditPayloadKey`:
    1. Exact denied-key matching against `AUDIT_DENIED_PAYLOAD_KEYS` (covering password fields/hashes, TOTP secrets/codes/URIs, session/challenge/auth/cookie credentials, CSRF tokens, recovery/backup codes, encryption/signing keys, payment card fields, and exact standalone `secret` / `token` identifiers).
    2. Explicit safe metadata allowlist check against `AUDIT_SAFE_METADATA_ALLOWLIST`, preserving benign keys (`tokenType`, `tokenCount`, `sessionId`, `stage`, `reason`, `role`, `entityId`, and `msg`) as well as existing D-03 deterministic test vectors.
    3. Normalized sensitive-suffix matching against `AUDIT_DENIED_PAYLOAD_SUFFIXES`, catching prefixed variants such as `userPassword`, `oldPassword`, `confirmPassword`, `secretKey`, `apiSecret`, and `accessKey` even when not enumerated verbatim in `AUDIT_DENIED_PAYLOAD_KEYS`.
  - Sanitisation runs prior to JSONB serialisation passed to `public.audit_append(...)`, guaranteeing `payload_snapshot` and its SHA-256 preimage hash are computed from the identical sanitised payload.
- **Reasoning**: Normalizing keys once inside the single shared `appendAuditEvent` boundary and evaluating exact denied keys, the explicit safe metadata allowlist, and sensitive credential suffixes in fixed order catches dynamic prefixed credential variants while protecting legitimate metadata and preserving full hash-chain consistency.
- **Source Reference**: [`docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md`](CONSOLIDATED_ARCHITECTURE_BASELINE.md), §7 (`AIR-09`).
- **Review Date**: `2026-12-28`
- **Owner Approval Date**: `PENDING`
- **Status**: Proposed by implementation — awaiting owner approval *(exact-key sanitisation committed on `fix/phase4-batch2` PR #1 at baseline HEAD `713b54b` and verified on local PostgreSQL 16.16 via `npm run test:pg` [`15/15` tests passed, `PG_EXIT=0`]; suffix-hardening fix added in working tree requires post-review-fix PostgreSQL re-verification before merge if `TEST_PG_ADMIN_URL` is available on the dedicated local test cluster)*.
