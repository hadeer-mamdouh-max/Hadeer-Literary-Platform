# CONSOLIDATED ARCHITECTURE BASELINE & DATA SPECIFICATION

## Hadeer Mamdouh — Contemporary Literary Platform & Sovereign Publishing House

### (المنصة الأدبية ودار النشر المستقلة)

> **Document Status**: Official Architecture Baseline — Approved for Phase 3 Implementation  
>
> **Supersedes / Modifies**: `docs/architecture/PHASE_0_BLUEPRINT.md` provisions **ADR-02**, **ADR-03**, **Section 3**, and **Section 4** only. Other Blueprint ADRs and provisions retain their status unless explicitly superseded or modified by this Baseline or by `docs/architecture/ARCHITECTURE_CLARIFICATIONS.md`.
>
> **Phase-Numbering Authority**: Current project roadmap and phase numbering are governed by **Section 9 (Phases 3–15)** of this Baseline. `PHASE_0_BLUEPRINT.md` Section 19's phase numbering and roadmap are historical for current phase assignment and implementation planning; every future implementation task must identify the target phase using this Baseline's exact phase number and exact phase title.
>
> **Engineering Authority**: Lead Software Architect, Systems Architect & Database Modeler  
> **Target Database Engine**: PostgreSQL 16+ with Drizzle ORM (`drizzle-kit` reviewed SQL migrations)  
> **Scope**: Master Architecture Decision Register, Metamodel, Relational Data Specification, State Engines, Security Governance, and Invariants Register

---

## 1. Executive Summary & Evolution of Platform Scope

### 1.1 The Shift from Single-Author Sanctuary to Independent Publishing Atelier

The platform’s architectural scope has expanded from a personal author portfolio into an **independent digital literary publishing press and sovereign cultural atelier**.

- **The Flagship Imprint**: The literary works, long-form essays, and philosophical reflections of author Hadeer Mamdouh remain the foundational anchor and core intellectual signature.
- **The Publishing Expansion**: The platform is architected to publish curated works from guest authors, translators, audio specialists, literary critics, and editorial contributors under structured publication agreements.
- **The Architectural Invariant**: The platform remains an **Editorial Publishing House** (curated, staff-reviewed, high-craft, author-led), strictly rejecting mutation into an open, self-serve blogging network (e.g., Medium/Substack) or an unvetted commercial bazaar (e.g., Amazon KDP).

```
┌────────────────────────────────────────────────────────────────────────┐
│                      HADEER MAMDOUH ATELIER                            │
│                 (Independent Publishing Platform)                      │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
         ┌──────────────────────────┼──────────────────────────┐
         ▼                          ▼                          ▼
┌──────────────────┐       ┌──────────────────┐       ┌──────────────────┐
│  THE SANCTUARY   │       │   THE ARCHIVE    │       │   THE ATELIER    │
│  (Reflections &  │       │ (Curated Essays, │       │ (Multi-Format    │
│   Epigrams)      │       │  Critical Series)│       │  Editions, Audio)│
└──────────────────┘       └──────────────────┘       └──────────────────┘
```

---

## 2. Master Architecture Decision Register (ADR Register)

This register reconciles the original Phase 0 decisions with the consolidated architectural review. Each decision is assigned one of four statuses: **Approved**, **Approved with Modification**, **Deferred**, or **Rejected**.

| ADR ID     | Decision Title                                                                     |             Status             | Summary of Architectural Impact                                                                                                                                                                                                           |
| :--------- | :--------------------------------------------------------------------------------- | :----------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ADR-01** | Decoupled Monolith (`apps/web` + `apps/api`) behind Unified Origin                 |          **Approved**          | Preserved. Next.js 15 for SSR/SEO, Express 5 for backend API, routed under a single domain via reverse proxy.                                                                                                                             |
| **ADR-02** | Defensive MongoDB Architecture                                                     |   **Rejected (Superseded)**    | **Replaced by PostgreSQL 16+ and Drizzle ORM**. Relational integrity, foreign keys, check constraints, and partial indexes are required for multi-edition publishing and governance.                                                      |
| **ADR-03** | Mandatory Redis + BullMQ for Outbox Queue                                          | **Approved with Modification** | **Modified**. Phase 3–10 will utilize a **PostgreSQL-native ACID transactional job queue** (`SELECT ... FOR UPDATE SKIP LOCKED`). Redis/BullMQ is deferred until throughput or dedicated compute nodes demand it.                         |
| **ADR-04** | Two-Track Authentication Decoupling                                                | **Approved with Modification** | **Modified**. Two-track separation is preserved (Staff Auth vs. Reader Auth), but identities are unified under `users` with decoupled `persons` records.                                                                                  |
| **ADR-05** | Bibliographic Quadriad (`Work` $\to$ `Expression` $\to$ `Edition` $\to$ `Product`) |          **Approved**          | Adopts the IFLA-LRM/FRBR standard to decouple abstract works from language expressions, format editions, and commercial products.                                                                                                         |
| **ADR-06** | Person / User Separation with Optional 1:1 Association                             |          **Approved**          | Literary identity (`Person`) is decoupled from system login accounts (`User`). Readers have no `Person` record; external authors have no `User` account.                                                                                  |
| **ADR-07** | Singleton `PlatformOwner` Pattern                                                  |          **Approved**          | Replaces the mutable "Super Admin" role with a database-enforced singleton table (`CHECK (id = TRUE)`), eliminating multi-super-admin vulnerabilities.                                                                                    |
| **ADR-08** | Code-Defined Capabilities & Scoped Workflow Assignments                            |          **Approved**          | Capabilities are static string literals in code. Roles are stored in the DB. Granular access is enforced via explicit editorial workflow assignments, avoiding dynamic ABAC over-engineering.                                             |
| **ADR-09** | Three-Level Contributions & Comprehensive Rights Agreements                        |          **Approved**          | Attribution (`contributions`) supports exactly three levels: Work, Expression, and Edition, with immutable `credited_name` snapshots. `rights_agreements` captures legal licensing across all three levels with explicit XOR constraints. |
| **ADR-10** | Three-Axis State Engine (Publication, Visibility, Service)                         |          **Approved**          | Separates editorial status (`publication_status`), site presentation (`visibility_scope`), and commercial/interactive capabilities (`service_state`).                                                                                     |
| **ADR-11** | Tamper-Evident Cryptographic Audit Ledger                                          |          **Approved**          | Implements an append-only, SHA-256 chained audit table (`audit_ledger`) under a three-role PostgreSQL privilege model (`migrator`, `app`, dedicated `NOLOGIN` function owner): `app` has `SELECT` only and writes exclusively via a `VOLATILE` `SECURITY DEFINER` function with a hardened `search_path`. |
| **ADR-12** | Multi-Translation Primary Designator                                               |          **Approved**          | Supports multiple translations per target language while enforcing a single canonical primary translation via a partial unique index.                                                                                                     |
| **ADR-13** | Normalized Language Registry + JSONB Specialist Portfolios                         |          **Approved**          | Rejects separate profile tables per profession. Queryable languages are normalized (`person_languages`); narrative credentials live in validated JSONB.                                                                                   |
| **ADR-14** | Future Commerce & Deliverable Financial Architecture                               |          **Deferred**          | Commerce, component allocations, contributor compensation models, and dual-mode entitlements are fully architected herein; migrations deferred to Phase 12.                                                                               |
| **ADR-15** | Unified Literary Content Architecture                                              |          **Approved**          | Eliminates parallel tables for articles and reflections. All literary output (Books, Essays, Epigrams) is modeled uniformly under `Work` $\to$ `Expression` $\to$ `Edition`.                                                              |
| **ADR-16** | Incremental Staged Migration Strategy                                              |          **Approved**          | Phase 3 migration establishes Technical Foundation, Identity, Governance, and Operational Infrastructure. The Literary Core is introduced in Phase 5.                                                                                     |

---

## 3. Conceptual Domain Metamodel & Entity-Relationship Architecture

All literary output—from a philosophical aphorism (Sanctuary) and long-form critical essay (Archive) to a multi-volume novel or translated audiobook (Atelier)—is unified within a single coherent domain metamodel:

```mermaid
erDiagram
    %% Identity & Security Subsystem (Phase 3 Foundation)
    USERS ||--o| PERSONS : "associated with (0..1:0..1)"
    USERS ||--o| PLATFORM_OWNER : "sovereign binding (0..1:1)"
    USERS ||--o{ USER_ROLES : "assigned"
    ROLES ||--o{ USER_ROLES : "granted"

    %% People & Organizational Subsystem (Phase 3 Foundation)
    PERSONS ||--o{ ORGANIZATION_MEMBERSHIPS : "holds tenure"
    PERSONS ||--o{ PERSON_LANGUAGES : "certified in"

    %% Unified Literary Publishing Subsystem (The FRBR Quadriad - Phase 5)
    WORKS ||--|{ EXPRESSIONS : "realized as"
    EXPRESSIONS ||--|{ EDITIONS : "manifested as"
    EXPRESSIONS ||--|{ EXPRESSION_REVISIONS : "versioned by"
    EXPRESSIONS ||--o{ PRODUCT_ITEMS : "packaged as written deliverable"
    EDITIONS ||--o{ PRODUCT_ITEMS : "packaged as compiled format"
    PRODUCTS ||--|{ PRODUCT_ITEMS : "contains"

    %% Three-Level Attribution Subsystem (Phase 5)
    WORKS ||--o{ CONTRIBUTIONS : "credited on (Work-level)"
    EXPRESSIONS ||--o{ CONTRIBUTIONS : "credited on (Expression-level)"
    EDITIONS ||--o{ CONTRIBUTIONS : "credited on (Edition-level)"
    PERSONS ||--o{ CONTRIBUTIONS : "credits"

    %% Multi-Scope Rights Subsystem (Phase 5)
    WORKS ||--o{ RIGHTS_AGREEMENTS : "governs Work"
    EXPRESSIONS ||--o{ RIGHTS_AGREEMENTS : "governs Expression"
    EDITIONS ||--o{ RIGHTS_AGREEMENTS : "governs Edition"
    PERSONS ||--o{ RIGHTS_AGREEMENTS : "licensor"

    %% Commercial & Entitlement Subsystem (Phase 12 Deferred)
    USERS ||--o{ ORDERS : "places"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "purchased"
    ORDER_ITEMS ||--|{ ORDER_ITEM_COMPONENTS : "allocated into"
    PRODUCT_ITEMS ||--o{ ORDER_ITEM_COMPONENTS : "instantiated as"
    ORDERS ||--o{ PAYMENTS : "paid via"
    ORDER_ITEM_COMPONENTS ||--o| ENTITLEMENTS : "grants"
    EXPRESSIONS ||--o{ ENTITLEMENTS : "unlocks deliverable"
    EDITIONS ||--o{ ENTITLEMENTS : "unlocks format (optional)"
    ACCESS_GROUPS ||--o{ ENTITLEMENTS : "unlocks access group (optional)"
    ACCESS_GROUPS ||--o{ ACCESS_GROUP_ITEMS : "bundles"
    USERS ||--o{ ENTITLEMENTS : "owns"

    %% Operational Infrastructure Subsystem (Phase 3 Foundation)
    USERS ||--o{ AUDIT_LEDGER : "triggers"
    USERS ||--o{ EDITORIAL_ASSIGNMENTS : "assigned to"
```

---

## API Layering & Request Flow

In accordance with **ADR-01 (`apps/api`)** and **ADR-11 (`audit_ledger`)**, the Express backend follows a strict four-stage runtime request flow without a separate controller layer:

**Route → Validation → Service → Repository → Database**

1. **Layer Responsibilities (`apps/api/src/`)**:
   - **Routes (`routes/`)**: Thin HTTP entry points responsible solely for endpoint registration, invoking boundary validation, reading per-request `RequestContext`, calling services, and sending HTTP responses. Routes contain zero business logic, zero SQL, and no `try/catch` response formatting.
   - **Validation (`validation/`)**: Boundary validation of request `body`, `params`, and/or `query` using Zod (`safeParse`). Validation failures throw a typed `AppError` (HTTP `400`).
   - **Services (`services/`)**: Domain business rules, workflow orchestration, transaction ownership, and same-transaction audit recording. Services contain no raw application SQL.
   - **Repositories (`repositories/`)**: Application SQL and relational data access only. Repositories accept an explicit `TxClient` (or read executor for future non-mutating queries) and never acquire pool connections or open/commit/roll back transactions.
   - **Errors & Middleware (`errors/`, `middleware/`)**: Typed `AppError`, per-request `RequestContext` attachment, and one centralized Express error-handling middleware.

2. **Service-Owned Transactions & Shared `TxClient` (`apps/api/src/transaction.ts`)**:
   - Services own transaction boundaries via `withTransaction<T>(fn: (tx: TxClient) => Promise<T>): Promise<T>`, reusing the existing singleton pool exported by `@hadeer/db` (`getPool()`) with zero duplicate pools or database configuration changes.
   - `TxClient` is derived directly from `getPool().connect()` (`pg.PoolClient`). `withTransaction` checks out one connection, runs `BEGIN`, passes the exact same `TxClient` handle to every repository call and audit append inside `fn`, commits on resolve, rolls back on reject (preserving the original error if rollback throws), and always releases the connection in `finally`.
   - **Future Reusability Rule**: `withTransaction` and `TxClient` remain scoped to `apps/api/src/` for now and will be relocated to `packages/db` only if another workspace package or application later requires shared transaction orchestration.

3. **Explicit Per-Request `RequestContext`**:
   - Per-request middleware attaches a fresh `RequestContext` instance to each incoming Express request (`req.context`), prohibiting global or module-level mutable request state.
   - Aligned with `packages/types/src/auth.ts`, `capabilities` is typed as `readonly Capability[]` (defaulting to `[]`) and `principal` remains strictly `null` until authentication is introduced in Phase 4.

4. **Same-Transaction Audit Integration (Phase 4 Call Pattern)**:
   - Every mutating service operation must invoke `appendAuditEvent(executor: QueryExecutor, input: AuditAppendInput): Promise<AuditLedger>` (`packages/db/src/audit.ts`) inside the same transaction as the data mutation, passing the shared `TxClient` (which structurally satisfies `QueryExecutor` under `pg.PoolClient`).
   - Mutating data without an atomic `public.audit_append(...)` record in the same `READ COMMITTED` transaction is a defect; parallel audit writers or application-side hash computation are prohibited.
   - Standard Phase 4 mutating service pattern:

```typescript
return withTransaction(async (tx) => {
  const result = await targetRepository.mutate(tx, input);
  await appendAuditEvent(tx, { ...auditInput });
  return result;
});
```

5. **Typed `AppError` & Centralized Error Middleware**:
   - Services and validation helpers throw `AppError` (`code`, `statusCode`, safe public `message`, optional safe `details`, with `Object.setPrototypeOf(this, new.target.prototype)`).
   - A single Express error-handling middleware registered last (after all routes and middleware) maps `AppError` instances to `{ error: { code, message, ...(details !== undefined ? { details } : {}) } }` with `err.statusCode`, and logs unexpected errors internally while returning a generic HTTP `500` JSON payload with no stack traces, SQL errors, or secrets exposed.

---

## 4. Comprehensive Data Architecture Specification

All schemas use PostgreSQL 16+ DDL with strict types, referential constraints, check constraints, and partial indexes.

### 4.1 Phase 3 Immediate Scope: Technical Foundation, Identity & Governance

#### Table: `users`

Represents an authenticated principal capable of acquiring sessions.

```sql
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL UNIQUE,
    person_id UUID UNIQUE, -- 1:1 or 1:0 association with Person
    user_type VARCHAR(20) NOT NULL DEFAULT 'READER' CHECK (user_type IN ('STAFF', 'READER')),
    account_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (account_status IN ('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED')),
    password_hash VARCHAR(255), -- Argon2id (NULL for passwordless magic-link readers)
    totp_secret_encrypted TEXT, -- AES-256-GCM encrypted TOTP secret for staff
    failed_login_attempts INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_users_reader_no_person CHECK (user_type <> 'READER' OR person_id IS NULL)
);
CREATE INDEX idx_users_email_status ON users(email, account_status);
```

- **Reader/Person Constraint Behavior (`chk_users_reader_no_person`)**: Permits `('READER', NULL)`, `('STAFF', NULL)`, and `('STAFF', non-NULL)`, while rejecting `('READER', non-NULL)`. It enforces the reader-account side of **AIR-06** without requiring every `STAFF` account to reference a `Person` record and does not prevent standalone records from existing in `persons`.

#### Table: `platform_owner` (Singleton Invariant)

Guarantees at the storage engine level that **no more than one Platform Owner can exist**.

```sql
CREATE TABLE platform_owner (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE), -- Physically prevents >1 row
    user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    assigned_by UUID REFERENCES users(id),
    ownership_transfer_token_hash VARCHAR(255),
    ownership_transfer_expires_at TIMESTAMPTZ
);
```

#### Table: `roles` & `user_roles`

```sql
CREATE TABLE roles (
    id VARCHAR(50) PRIMARY KEY, -- 'ADMIN', 'EDITOR', 'DATA_ANALYST', 'PROOFREADER', 'CONTRIBUTING_AUTHOR', 'READER'
    name VARCHAR(100) NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE user_roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id VARCHAR(50) NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    assigned_by UUID REFERENCES users(id),
    CONSTRAINT uq_user_role UNIQUE (user_id, role_id)
);
CREATE INDEX idx_user_roles_user ON user_roles(user_id);
```

#### Table: `persons`

Represents a human being in the literary or organizational universe, independent of authentication.

```sql
CREATE TABLE persons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug VARCHAR(120) NOT NULL UNIQUE, -- Normalized URL identifier
    display_name VARCHAR(200) NOT NULL,
    legal_name VARCHAR(200), -- Private administrative data
    pen_name VARCHAR(200),
    bio_ast JSONB, -- Tiptap/ProseMirror structured AST
    avatar_r2_key VARCHAR(500),
    website_url VARCHAR(500),
    is_public_author BOOLEAN NOT NULL DEFAULT FALSE,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb, -- Validated professional background
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_persons_slug ON persons(slug);
CREATE INDEX idx_persons_public_author ON persons(is_public_author) WHERE is_public_author = TRUE;

-- Add deferred foreign key binding between users and persons
ALTER TABLE users ADD CONSTRAINT fk_users_person FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE SET NULL;
```

#### Table: `person_languages`

Normalized qualification registry for translators, editors, and bilingual authors.

```sql
CREATE TABLE person_languages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    person_id UUID NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
    language_code VARCHAR(10) NOT NULL, -- BCP-47 / ISO-639-1 ('ar', 'en', 'fr', 'es', etc.)
    proficiency_type VARCHAR(25) NOT NULL CHECK (proficiency_type IN ('NATIVE', 'SOURCE_LANGUAGE', 'TARGET_LANGUAGE')),
    CONSTRAINT uq_person_language_role UNIQUE (person_id, language_code, proficiency_type)
);
CREATE INDEX idx_person_languages_lookup ON person_languages(language_code, proficiency_type);
```

#### Table: `organization_memberships`

Models tenure, internal job titles, and administrative departments without conflating them with application roles.

```sql
CREATE TABLE organization_memberships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    person_id UUID NOT NULL REFERENCES persons(id) ON DELETE RESTRICT,
    job_title VARCHAR(150) NOT NULL,
    department VARCHAR(50) NOT NULL CHECK (department IN ('EXECUTIVE', 'EDITORIAL', 'TRANSLATION', 'AUDIO_PRODUCTION', 'MARKETING', 'OPERATIONS')),
    membership_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (membership_status IN ('ACTIVE', 'ON_LEAVE', 'TERMINATED')),
    joined_at DATE NOT NULL,
    left_at DATE,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_tenure_dates CHECK (left_at IS NULL OR left_at >= joined_at)
);
CREATE INDEX idx_org_memberships_person ON organization_memberships(person_id);
```

#### Table: `audit_ledger` (Tamper-Evident Chained Ledger)

```sql
CREATE TABLE audit_ledger (
    sequence_number BIGSERIAL PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL,
    actor_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    actor_type VARCHAR(30) NOT NULL CHECK (actor_type IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER', 'SYSTEM_INTERNAL', 'PAYMENT_WEBHOOK')),
    action VARCHAR(100) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id VARCHAR(128) NOT NULL,
    payload_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip_address INET,
    user_agent TEXT,
    previous_hash CHAR(64) NOT NULL,
    current_hash CHAR(64) NOT NULL,
    CONSTRAINT chk_audit_ledger_previous_hash_hex CHECK (previous_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_audit_ledger_current_hash_hex CHECK (current_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_audit_ledger_actor_integrity CHECK (
        actor_type NOT IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER')
        OR actor_user_id IS NOT NULL
    )
);
CREATE INDEX idx_audit_ledger_entity ON audit_ledger(entity_type, entity_id);
CREATE INDEX idx_audit_ledger_actor ON audit_ledger(actor_user_id, occurred_at);
```

Status: implemented in migrations 0003_audit_ledger.sql and 0004_fix_audit_append_privileges.sql (commit a83d87a). The two hash-format CHECK constraints above are part of the implemented table. N-01 referential integrity (ON DELETE RESTRICT) and D-03 in-database hashing are implemented for this table, and D-01 role separation is implemented; the wider N-01 runtime grants on the eight non-audit Batch 1 tables are not implemented, and the periodic verification scheduler in Clarifications 5.3 remains open.

- **Actor Referential Integrity (`N-01`)**: `actor_user_id` uses `ON DELETE RESTRICT` (never `ON DELETE SET NULL`) to preserve audit history and prevent deletion of any referenced actor account. Allowing `SET NULL` would mutate historical audit rows and invalidate their SHA-256 hash chain.
- **Database-Managed `occurred_at` (`D-03`)**: `occurred_at` is `TIMESTAMPTZ NOT NULL` with **no column-level default** (no `DEFAULT CURRENT_TIMESTAMP`). The approved `VOLATILE` `SECURITY DEFINER` append function captures `clock_timestamp()` exactly once per audit event and uses that same captured value for both SHA-256 hash serialization and row insertion, preventing a column default from substituting `transaction_timestamp()` or diverging from the hashed timestamp.
- **Three-Role Privilege Model & `SECURITY DEFINER` Hardening (`D-01`)**:
  - **`migrator` (Migration Role)**: Performs schema and migration operations via `MIGRATION_DATABASE_URL` and owns `audit_ledger`; never used by runtime services.
  - **`app` (Runtime Role)**: Used by the Express application via `DATABASE_URL`; receives `SELECT` on `audit_ledger`, receives **no** direct `INSERT`, `UPDATE`, `DELETE`, or `TRUNCATE` privileges on `audit_ledger`, must not own `audit_ledger` or the append function, and must not inherit membership in privileged roles.
  - **Dedicated `NOLOGIN` Function-Owner Role**: Owns the `VOLATILE` `SECURITY DEFINER` audit-append function and receives only the minimum privileges required by that function (`INSERT` and necessary `SELECT` on `audit_ledger`, plus required sequence privileges).
  - **Function Execution & Mandatory `search_path` Hardening**: `EXECUTE` on the append function is revoked from `PUBLIC` and granted solely to `app`. Every `SECURITY DEFINER` function **must** explicitly set a trusted, fixed `search_path` with `pg_catalog` first, schema-qualify all database object references inside the body, and never resolve objects from schemas writable by untrusted roles. Because `SECURITY DEFINER` executes with its owner's privileges, omitting a fixed trusted `search_path` or schema qualification would allow object-resolution hijacking via untrusted writable schemas, enabling privilege escalation under elevated function-owner rights. (See `docs/architecture/ARCHITECTURE_CLARIFICATIONS.md` for full D-01/D-03 serialization and isolation rules.)

#### Table: `job_queue` (PostgreSQL Native ACID Task Dispatcher)

```sql
CREATE TABLE job_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    queue_name VARCHAR(50) NOT NULL, -- 'EMAIL_DISPATCH', 'WATERMARK_GENERATION', 'OUTBOX_DISPATCH'
    payload JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER')),
    attempts INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    run_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    locked_at TIMESTAMPTZ,
    locked_by VARCHAR(100),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMPTZ
);
CREATE INDEX idx_job_queue_poll ON job_queue(queue_name, status, run_at) WHERE status = 'PENDING';
```

---

### 4.2 Phase 5 Scope: Unified Literary Core & Publishing Domain

In accordance with **ADR-15 (Unified Literary Content Architecture)**, the platform eliminates parallel, redundant tables (`articles`, `article_revisions`, `reflections`). All creative output is unified into the FRBR Quadriad:

```
┌────────────────────────────────────────────────────────────────────────┐
│                                 WORKS                                  │
│   work_type: NOVEL | SHORT_STORY | POETRY_DIVAN | POEM | ESSAY |       │
│              CRITICAL_STUDY | REFLECTION | MEMOIR                      │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ 1..N
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                              EXPRESSIONS                               │
│   language_code: ar | en | fr ...                                      │
│   expression_type: ORIGINAL_TEXT | TRANSLATED_TEXT | SPOKEN_AUDIO      │
│   content_ast: Full Tiptap rich-text AST or reflection verse           │
│   word_count, reading_time_minutes                                     │
└──────────────────┬─────────────────────────────────┬───────────────────┘
                   │ 1..N                            │ 1..N
                   ▼                                 ▼
┌──────────────────────────────────┐ ┌───────────────────────────────────┐
│             EDITIONS             │ │       EXPRESSION_REVISIONS        │
│ format: WEB_ARTICLE |            │ │ revision_number, title,           │
│         WEB_REFLECTION |         │ │ content_ast, change_summary,      │
│         EBOOK_EPUB | EBOOK_PDF | │ │ editor_user_id                    │
│         AUDIOBOOK_M4B | PRINT    │ │ (Full versioning for all content) │
│ asset_manifest (R2 keys)         │ └───────────────────────────────────┘
└──────────────────────────────────┘
```

#### Table: `works` (The Intellectual Creation)

```sql
CREATE TABLE works (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug VARCHAR(150) NOT NULL UNIQUE,
    canonical_title VARCHAR(300) NOT NULL,
    original_language VARCHAR(10) NOT NULL DEFAULT 'ar',
    work_type VARCHAR(50) NOT NULL CHECK (work_type IN (
        'NOVEL', 'SHORT_STORY_COLLECTION', 'SHORT_STORY',
        'POETRY_DIVAN', 'POEM', 'ESSAY', 'CRITICAL_STUDY',
        'REFLECTION', 'MEMOIR'
    )),
    abstract_synopsis TEXT NOT NULL,
    cover_art_r2_key VARCHAR(500),
    publication_status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (publication_status IN ('DRAFT', 'IN_REVIEW', 'SCHEDULED', 'PUBLISHED', 'ARCHIVED', 'WITHDRAWN')),
    visibility_scope VARCHAR(25) NOT NULL DEFAULT 'CATALOG_LISTED' CHECK (visibility_scope IN ('FEATURED_SHOWCASE', 'CATALOG_LISTED', 'UNLISTED_DIRECT_LINK', 'PRIVATE_STAFF_ONLY')),
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_works_type_status ON works(work_type, publication_status, visibility_scope);
CREATE INDEX idx_works_slug ON works(slug);
```

#### Table: `expressions` (The Realized Text or Spoken Audio)

Carries the intellectual body of the work (including full rich-text ASTs for essays and reflections, or textual bases for translated editions).

```sql
CREATE TABLE expressions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    work_id UUID NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
    language_code VARCHAR(10) NOT NULL, -- 'ar', 'en', 'fr', etc.
    expression_type VARCHAR(30) NOT NULL CHECK (expression_type IN (
        'ORIGINAL_TEXT', 'TRANSLATED_TEXT', 'SPOKEN_WORD_AUDIO', 'ANNOTATED_CRITICAL_EDITION'
    )),
    title VARCHAR(300) NOT NULL,
    description TEXT,
    content_ast JSONB, -- Tiptap AST for web essays, articles, reflection verses
    word_count INT CHECK (word_count IS NULL OR word_count >= 0),
    reading_time_minutes INT CHECK (reading_time_minutes IS NULL OR reading_time_minutes >= 1),
    translation_scope VARCHAR(20) DEFAULT 'FULL' CHECK (translation_scope IN ('FULL', 'ABRIDGED', 'ANNOTATED', 'EXCERPT')),
    is_primary_for_language BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Invariant AIR-03: Exactly one primary expression per work per language
CREATE UNIQUE INDEX uq_primary_expression_per_work_lang
ON expressions(work_id, language_code)
WHERE is_primary_for_language = TRUE;

CREATE INDEX idx_expressions_work ON expressions(work_id);
```

#### Table: `expression_revisions` (Unified Versioning)

Provides draft, audit, and historical tracking across all literary types.

```sql
CREATE TABLE expression_revisions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    expression_id UUID NOT NULL REFERENCES expressions(id) ON DELETE CASCADE,
    revision_number INT NOT NULL,
    editor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    title VARCHAR(300) NOT NULL,
    content_ast JSONB NOT NULL,
    change_summary TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_expression_revision UNIQUE (expression_id, revision_number)
);
CREATE INDEX idx_expression_revisions_lookup ON expression_revisions(expression_id, revision_number DESC);
```

#### Table: `editions` (The Format Manifestation)

Represents how the Expression is packaged and delivered: digital web publication, e-reader file, audio stream, or physical book.

```sql
CREATE TABLE editions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    expression_id UUID NOT NULL REFERENCES expressions(id) ON DELETE RESTRICT,
    format VARCHAR(30) NOT NULL CHECK (format IN (
        'WEB_ARTICLE', 'WEB_REFLECTION',
        'EBOOK_EPUB', 'EBOOK_PDF',
        'AUDIOBOOK_M4B', 'AUDIOBOOK_MP3_BUNDLE',
        'PRINT_PAPERBACK', 'PRINT_HARDCOVER'
    )),
    edition_number INT NOT NULL DEFAULT 1 CHECK (edition_number >= 1),
    isbn VARCHAR(20),
    publication_date DATE,
    page_count INT CHECK (page_count IS NULL OR page_count > 0),
    duration_seconds INT CHECK (duration_seconds IS NULL OR duration_seconds > 0),
    asset_manifest JSONB NOT NULL DEFAULT '{}'::jsonb, -- R2 keys, file sizes, sha256
    watermark_profile VARCHAR(30) NOT NULL DEFAULT 'FULL_CUSTOMER_WATERMARK' CHECK (watermark_profile IN (
        'FULL_CUSTOMER_WATERMARK', 'LIGHT_METADATA_ONLY', 'AUDIO_WATERMARK', 'NONE'
    )),
    publication_status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (publication_status IN ('DRAFT', 'IN_REVIEW', 'SCHEDULED', 'PUBLISHED', 'ARCHIVED', 'WITHDRAWN')),
    service_state JSONB NOT NULL DEFAULT '{"preview_active": false, "purchase_active": false, "download_active": false, "audio_streaming_active": false}'::jsonb,
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Referenced UNIQUE constraint for composite foreign keys from product_items, components, and entitlements
    CONSTRAINT uq_editions_id_expression UNIQUE (id, expression_id)
);
CREATE UNIQUE INDEX uq_editions_isbn ON editions(isbn) WHERE isbn IS NOT NULL;
CREATE INDEX idx_editions_expression_format ON editions(expression_id, format);
```

#### Table: `editorial_assignments` (Scoped Workflow Permissions)

```sql
CREATE TABLE editorial_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity_type VARCHAR(20) NOT NULL CHECK (entity_type IN ('WORK', 'EXPRESSION', 'EDITION')),
    entity_id UUID NOT NULL,
    assignment_role VARCHAR(30) NOT NULL CHECK (assignment_role IN ('LEAD_EDITOR', 'PROOFREADER', 'TRANSLATOR', 'SENSITIVITY_READER')),
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMPTZ,
    CONSTRAINT uq_editorial_assignment UNIQUE (user_id, entity_type, entity_id, assignment_role)
);
CREATE INDEX idx_editorial_assignments_lookup ON editorial_assignments(user_id, entity_type, entity_id);
```

---

### 4.3 Phase 5 Scope: Three-Level Attribution & Multi-Scope Rights

#### Table: `contributions` (Three-Level Attribution Snapshot & Duplicate Prevention)

Supports attribution at **exactly three levels** with strict single-target XOR and duplicate prevention:

1. **Work Level**: Primary Author, Co-Author, Conceptualizer, Series Creator.
2. **Expression Level**: Translator, Critical Annotator, Spoken Word Performer / Narrator.
3. **Edition Level**: Cover Artist, Book Designer, Audio Mastering Engineer, Foreword Author for a specific edition.

```sql
CREATE TABLE contributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    person_id UUID NOT NULL REFERENCES persons(id) ON DELETE RESTRICT,
    work_id UUID REFERENCES works(id) ON DELETE CASCADE,
    expression_id UUID REFERENCES expressions(id) ON DELETE CASCADE,
    edition_id UUID REFERENCES editions(id) ON DELETE CASCADE,
    contribution_role VARCHAR(40) NOT NULL CHECK (contribution_role IN (
        'AUTHOR', 'CO_AUTHOR', 'TRANSLATOR', 'NARRATOR',
        'COVER_ARTIST', 'INTERIOR_ILLUSTRATOR', 'MANAGING_EDITOR',
        'PROOFREADER', 'PREFACE_AUTHOR', 'AUDIO_PRODUCER'
    )),
    credited_name VARCHAR(200) NOT NULL, -- Historical snapshot of name as credited
    display_order INT NOT NULL DEFAULT 1 CHECK (display_order >= 1),
    is_featured BOOLEAN NOT NULL DEFAULT FALSE, -- Highlighted on card / cover
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- Invariant: Exactly one target level must be populated (XOR constraint)
    CONSTRAINT chk_contribution_single_target CHECK (
        (work_id IS NOT NULL AND expression_id IS NULL AND edition_id IS NULL) OR
        (work_id IS NULL AND expression_id IS NOT NULL AND edition_id IS NULL) OR
        (work_id IS NULL AND expression_id IS NULL AND edition_id IS NOT NULL)
    ),
    -- PostgreSQL 15+ syntax treats NULLs as not distinct, preventing duplicate role bindings
    CONSTRAINT uq_contribution_binding UNIQUE NULLS NOT DISTINCT (person_id, work_id, expression_id, edition_id, contribution_role)
);

-- Separate partial unique indexes ensure optimal query planning and strict uniqueness per scope
CREATE UNIQUE INDEX uq_contributions_work ON contributions(person_id, work_id, contribution_role) WHERE work_id IS NOT NULL;
CREATE UNIQUE INDEX uq_contributions_expression ON contributions(person_id, expression_id, contribution_role) WHERE expression_id IS NOT NULL;
CREATE UNIQUE INDEX uq_contributions_edition ON contributions(person_id, edition_id, contribution_role) WHERE edition_id IS NOT NULL;

CREATE INDEX idx_contributions_work ON contributions(work_id) WHERE work_id IS NOT NULL;
CREATE INDEX idx_contributions_expression ON contributions(expression_id) WHERE expression_id IS NOT NULL;
CREATE INDEX idx_contributions_edition ON contributions(edition_id) WHERE edition_id IS NOT NULL;
CREATE INDEX idx_contributions_person ON contributions(person_id);
```

#### Table: `rights_agreements` (Multi-Scope Legal Rights & Licensing)

Targets Work, Expression, or Edition with an explicit exactly-one-target XOR constraint, capturing translation-specific rights, language restrictions, format scopes, territories, validity dates, and royalty terms.

```sql
CREATE TABLE rights_agreements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contract_reference VARCHAR(100) NOT NULL UNIQUE,
    work_id UUID REFERENCES works(id) ON DELETE RESTRICT,
    expression_id UUID REFERENCES expressions(id) ON DELETE RESTRICT,
    edition_id UUID REFERENCES editions(id) ON DELETE RESTRICT,
    licensor_person_id UUID REFERENCES persons(id) ON DELETE RESTRICT,
    licensor_entity_name VARCHAR(200), -- When rights are owned by an agency, publisher, or estate

    -- Scope Parameters
    language_code VARCHAR(10), -- e.g., 'en' for English translation rights
    format_scope VARCHAR(30) NOT NULL DEFAULT 'ALL_FORMATS' CHECK (format_scope IN (
        'ALL_FORMATS', 'DIGITAL_ONLY', 'AUDIO_ONLY', 'PRINT_ONLY', 'SPECIFIC_EDITION'
    )),
    territory VARCHAR(50) NOT NULL DEFAULT 'WORLDWIDE' CHECK (territory IN (
        'WORLDWIDE', 'MENA', 'NORTH_AMERICA', 'EUROPE', 'SPECIFIC_JURISDICTIONS'
    )),
    license_type VARCHAR(40) NOT NULL CHECK (license_type IN (
        'EXCLUSIVE_LICENSE', 'NON_EXCLUSIVE_LICENSE', 'PUBLIC_DOMAIN', 'WORK_FOR_HIRE', 'FIRST_SERIAL_RIGHTS'
    )),
    royalty_rate_basis_points INT NOT NULL DEFAULT 0 CHECK (royalty_rate_basis_points BETWEEN 0 AND 10000), -- 1500 = 15.00%
    start_date DATE NOT NULL,
    end_date DATE, -- NULL indicates perpetual agreement
    governing_terms JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- Invariant: Exactly one target level must be populated (XOR constraint)
    CONSTRAINT chk_rights_single_target CHECK (
        (work_id IS NOT NULL AND expression_id IS NULL AND edition_id IS NULL) OR
        (work_id IS NULL AND expression_id IS NOT NULL AND edition_id IS NULL) OR
        (work_id IS NULL AND expression_id IS NULL AND edition_id IS NOT NULL)
    ),
    CONSTRAINT chk_rights_licensor CHECK (licensor_person_id IS NOT NULL OR licensor_entity_name IS NOT NULL),
    CONSTRAINT chk_rights_dates CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX idx_rights_work ON rights_agreements(work_id) WHERE work_id IS NOT NULL;
CREATE INDEX idx_rights_expression ON rights_agreements(expression_id) WHERE expression_id IS NOT NULL;
CREATE INDEX idx_rights_edition ON rights_agreements(edition_id) WHERE edition_id IS NOT NULL;
```

#### Hierarchical Rights Resolution Engine

The rights resolution engine operates across the WEMI hierarchy to determine whether the platform has the legal authority to publish, distribute, or monetize a deliverable in a given jurisdiction, format, and language.

1. **Resolution Hierarchy & Scope Interaction**:
   - **Narrowest Target Governs (Specificity Principle)**:
     - When evaluating rights for an `Edition`, the engine checks for an active agreement directly targeting `edition_id`.
     - If absent, it inherits from the parent `expression_id`.
     - If absent, it inherits from the grandparent `work_id`.
   - **Narrower Grants (Sub-licensing & Carve-Outs)**:
     - A child agreement (e.g., Expression-level French translation or Edition-level audio release) can specialize and narrow terms (e.g., territory restricted to Europe, specific 5-year duration) within the bounds authorized by the parent license.
     - A child agreement **cannot expand rights** beyond what the licensor legally possesses (e.g., a translator cannot grant worldwide print publication rights to the underlying Work).
   - **Explicit Restrictions & Negative Covenants**:
     - If an overarching Work-level agreement expressly reserves or prohibits a format (e.g., `format_scope = 'DIGITAL_ONLY'` with an explicit covenant prohibiting audio adaptation), no subordinate Expression or Edition may activate audio streaming or production unless executed directly by the sovereign copyright holder as a primary grant amendment.
   - **Rights Independence vs. Dependent Sub-License Lapsing**:
     - **Dependent Sub-Licenses**: Agreements that legally derive their authority from an upstream parent grant (e.g., an author licensing a novel to the platform, and the platform contracting an audio narrator). If the upstream parent agreement expires (`end_date < CURRENT_DATE`) or is terminated, all legally dependent child grants immediately lapse and become unpublishable for distribution/sale as a matter of law.
     - **Direct Sovereign Rights & Platform-Owned IP (Non-Derivative Grants)**: A child artifact (such as a translation Expression, editorial critical study, or audio mastering Edition) does *not* automatically lapse upon parent license expiration if the platform holds direct, independent sovereign rights to that specific artifact (e.g., statutory `WORK_FOR_HIRE`, direct absolute copyright assignment, or public domain status).
     - **Strict Evidence Requirement for Independent Chain of Title**: Independent rights status cannot be assumed, claimed informally, or treated as a casual loophole to parent-lapse logic. It must be explicitly verified and backed by an independent, active `rights_agreements` record targeting that specific entity level, with validated chain-of-title metadata (`license_type IN ('WORK_FOR_HIRE', 'FULL_ASSIGNMENT', 'PUBLIC_DOMAIN')`).
   - **Exclusive Grants & Conflicting Agreements**:
     - If an active agreement grants an `EXCLUSIVE_LICENSE` for a given scope, territory, and time window, no competing agreement may be granted for an overlapping target scope.
     - Attempting to register an overlapping exclusive grant triggers a validation exception.
2. **Technical Automated Enforcement vs. Legal Policy Distinction**:
   - **Technical Automated Enforcement**:
     - Hard database check constraints: single target XOR (`chk_rights_single_target`), valid date intervals (`end_date >= start_date`), and licensor identification.
     - Automated publication gates (AIR-16): zero ambient rights enforcement halting publish transitions if rights are missing or expired.
     - Composite referential integrity ensuring editions link to correct expressions.
   - **Legal Policy Requiring PlatformOwner / Legal Counsel Approval**:
     - The database and domain engine **do not attempt to interpret subjective contractual clauses** or automatically arbitrate contested licensing disputes.
     - Any contractual ambiguity, contested chain of title, overlapping non-exclusive licenses with divergent royalty rates, or early contract rescission triggers an immediate transition to a `RIGHTS_REVIEW_REQUIRED` hold.
     - **Fail-Closed Default**: In any case of rights ambiguity, the system defaults to blocking publication, distribution, and monetization until explicitly reviewed and cleared by the `PlatformOwner` or legal counsel.

---

### 4.4 Phase 12 Deferred Scope: Commercial Deliverables, Orders & Entitlements

> **Implementation Note**: The financial schemas and mechanisms specified in this section and in AIR-12 through AIR-14 are **planned application-level domain specifications for Phase 12**. They do not represent existing code or test suites in the current repository. Phase 3 implementation remains strictly bounded to Foundation, Identity, Governance, and Operational Infrastructure.

Preserves all decisions of the agreed financial and deliverable architecture:

- **Deliverable Identity**: `(expression_id, edition_id nullable)`. Written expressions can be sold directly without compiling an Edition.
- **`product_items` Table**: Connects products to deliverables with composite referential integrity.
- **`access_groups` Table**: Supports bundled access passes (e.g., "Full Archive Pass").
- **`order_item_components` Table**: Decomposes bundles into discrete deliverable snapshots with exact cash allocations (`allocated_cash_net_cents`) and contractual royalty bases (`royalty_basis_cents`).
- **Cash Allocation Balance Invariant (AIR-12)**: Component cash allocations sum exactly to `order_item.net_paid_cents`.
- **Contributor Royalties Priority (AIR-13)**: Contributor royalties are calculated based on `royalty_basis_cents` _before_ affiliate commissions are calculated.
- **Affiliate Commission Calculation**: Calculated **once per `order_item`** (not per component), and strictly capped by the platform residual margin (AIR-14).
- **Payment Gateway Fee Accounting**: Apportioned across order items using pure integer rational arithmetic (no floating point) to determine true platform residual.

```sql
CREATE TABLE products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sku VARCHAR(64) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    price_amount_cents BIGINT NOT NULL CHECK (price_amount_cents >= 0),
    currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    pricing_model VARCHAR(30) NOT NULL DEFAULT 'ONE_TIME_PURCHASE' CHECK (pricing_model IN ('ONE_TIME_PURCHASE', 'FREE_OPEN_ACCESS', 'PAY_WHAT_YOU_WANT')),
    is_available_for_purchase BOOLEAN NOT NULL DEFAULT FALSE,
    tax_category VARCHAR(30) NOT NULL DEFAULT 'DIGITAL_BOOK',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Deliverable item packaging (Expression required; Edition optional for format-specific carrier)
CREATE TABLE product_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    expression_id UUID NOT NULL REFERENCES expressions(id) ON DELETE RESTRICT,
    edition_id UUID, -- NULL indicates written digital expression
    is_primary BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_product_item UNIQUE NULLS NOT DISTINCT (product_id, expression_id, edition_id),
    -- Composite FK guarantees edition_id (when present) strictly belongs to expression_id
    CONSTRAINT fk_product_items_edition_expression
        FOREIGN KEY (edition_id, expression_id)
        REFERENCES editions(id, expression_id)
        ON DELETE RESTRICT
);
CREATE INDEX idx_product_items_lookup ON product_items(product_id, expression_id);

CREATE TABLE access_groups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug VARCHAR(100) NOT NULL UNIQUE,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE access_group_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    access_group_id UUID NOT NULL REFERENCES access_groups(id) ON DELETE CASCADE,
    expression_id UUID NOT NULL REFERENCES expressions(id) ON DELETE RESTRICT,
    edition_id UUID, -- NULL indicates written digital expression
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_access_group_item UNIQUE NULLS NOT DISTINCT (access_group_id, expression_id, edition_id),
    -- Composite FK guarantees edition_id (when present) strictly belongs to expression_id
    CONSTRAINT fk_access_group_items_edition_expression
        FOREIGN KEY (edition_id, expression_id)
        REFERENCES editions(id, expression_id)
        ON DELETE RESTRICT
);
CREATE INDEX idx_access_group_items_lookup ON access_group_items(access_group_id, expression_id);

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_number VARCHAR(64) NOT NULL UNIQUE,
    user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    customer_email VARCHAR(255) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PENDING', 'COMPLETED', 'FAILED', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'DISPUTED')),
    currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    total_amount_cents BIGINT NOT NULL CHECK (total_amount_cents >= 0),
    total_refunded_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_refunded_cents >= 0),
    idempotency_key VARCHAR(128) UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    price_cents_at_purchase BIGINT NOT NULL CHECK (price_cents_at_purchase >= 0),
    discount_cents BIGINT NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
    tax_cents BIGINT NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
    net_paid_cents BIGINT NOT NULL CHECK (net_paid_cents >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Component revenue allocation snapshot for bundled deliverables and royalty calculations
CREATE TABLE order_item_components (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_item_id UUID NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
    product_item_id UUID REFERENCES product_items(id) ON DELETE RESTRICT,
    expression_id UUID NOT NULL REFERENCES expressions(id) ON DELETE RESTRICT,
    edition_id UUID,
    allocated_cash_net_cents BIGINT NOT NULL CHECK (allocated_cash_net_cents >= 0),
    royalty_basis_cents BIGINT NOT NULL CHECK (royalty_basis_cents >= 0),
    gross_promotional_discount_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_promotional_discount_cents >= 0),
    incremental_royalty_subsidy_cents BIGINT NOT NULL DEFAULT 0 CHECK (incremental_royalty_subsidy_cents >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Composite FK guarantees edition_id (when present) strictly belongs to expression_id
    CONSTRAINT fk_order_item_components_edition_expression
        FOREIGN KEY (edition_id, expression_id)
        REFERENCES editions(id, expression_id)
        ON DELETE RESTRICT
);
CREATE INDEX idx_order_item_components_parent ON order_item_components(order_item_id);

CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    provider VARCHAR(30) NOT NULL CHECK (provider IN ('STRIPE', 'PAYMOB', 'TAP')),
    provider_transaction_id VARCHAR(255) UNIQUE,
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency VARCHAR(3) NOT NULL,
    status VARCHAR(30) NOT NULL CHECK (status IN ('INITIATED', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Dual deliverable and access group entitlement granting
CREATE TABLE entitlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    order_item_component_id UUID REFERENCES order_item_components(id) ON DELETE RESTRICT,
    -- Deliverable Identity
    expression_id UUID REFERENCES expressions(id) ON DELETE RESTRICT,
    edition_id UUID,
    -- AccessGroup Identity
    access_group_id UUID REFERENCES access_groups(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED')),
    revocation_reason VARCHAR(50),
    granted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ, -- Optional expiration timestamp for time-limited access passes
    revoked_at TIMESTAMPTZ,

    -- Dual Target Constraint: Must be Deliverable OR AccessGroup, strictly mutually exclusive
    CONSTRAINT chk_entitlement_target CHECK (
        (expression_id IS NOT NULL AND access_group_id IS NULL) OR
        (expression_id IS NULL AND edition_id IS NULL AND access_group_id IS NOT NULL)
    ),
    -- Composite FK guarantees edition_id (when present) strictly belongs to expression_id
    CONSTRAINT fk_entitlements_edition_expression
        FOREIGN KEY (edition_id, expression_id)
        REFERENCES editions(id, expression_id)
        ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_user_deliverable_entitlement
ON entitlements(user_id, expression_id, edition_id)
WHERE status = 'ACTIVE' AND expression_id IS NOT NULL;

CREATE UNIQUE INDEX uq_user_access_group_entitlement
ON entitlements(user_id, access_group_id)
WHERE status = 'ACTIVE' AND access_group_id IS NOT NULL;
```

#### Entitlement Access-Resolution Engine & Exact Target Matching

The entitlement engine enforces strict target identity. Deliverables exist either as a written Expression deliverable `(expression_id, NULL)` or as a format-specific Edition deliverable `(expression_id, edition_id)`.

1. **Exact Target-Pair Matching Rule (Zero Cross-Tier Inheritance)**:
   - `(Expression, NULL)` grants access to the digital text Expression deliverable only (e.g., online reading). It grants **no access** to standalone Editions (EPUB, PDF, Audiobook).
   - `(Expression, Edition)` grants access to that specific Edition only (e.g., EPUB download). It grants **no access** to un-manifested text expressions or other sibling Editions.
   - AccessGroups contain explicit items and do not infer ambient rights. An AccessGroup may include `(Expression, NULL)`, `(Expression, Edition)`, or both as discrete explicit items.

2. **Access Resolution Evaluation Truth Table**:
   Evaluating requested target deliverable `(:req_expression_id, :req_edition_id)` against granted entitlement `(e.expression_id, e.edition_id)` using SQL:2003 / PostgreSQL `IS NOT DISTINCT FROM` semantics:

   | Requested Target Deliverable | User Entitlement Target | Predicate (`e.edition_id IS NOT DISTINCT FROM :req_edition_id`) | Access Result | Architectural Explanation |
   | :--- | :--- | :---: | :---: | :--- |
   | `(Exp_A, NULL)` (Web Reader) | `(Exp_A, NULL)` | `NULL IS NOT DISTINCT FROM NULL` $\rightarrow$ **TRUE** | **GRANTED** | Exact match on Expression-only web deliverable. |
   | `(Exp_A, NULL)` (Web Reader) | `(Exp_A, Ed_1)` (e.g. EPUB) | `Ed_1 IS NOT DISTINCT FROM NULL` $\rightarrow$ **FALSE** | **DENIED** | Edition entitlement does not grant unbundled web reading. |
   | `(Exp_A, Ed_1)` (EPUB File) | `(Exp_A, NULL)` (Web Reader) | `NULL IS NOT DISTINCT FROM Ed_1` $\rightarrow$ **FALSE** | **DENIED** | Expression entitlement does not grant access to compiled files. |
   | `(Exp_A, Ed_1)` (EPUB File) | `(Exp_A, Ed_1)` (EPUB File) | `Ed_1 IS NOT DISTINCT FROM Ed_1` $\rightarrow$ **TRUE** | **GRANTED** | Exact match on Edition carrier file. |
   | `(Exp_A, Ed_1)` (EPUB File) | `(Exp_A, Ed_2)` (Audiobook) | `Ed_2 IS NOT DISTINCT FROM Ed_1` $\rightarrow$ **FALSE** | **DENIED** | Audio entitlement does not grant e-book download. |

3. **Access Resolution Database Queries**:

   ```sql
   -- 1. Direct Deliverable Entitlement Check
   SELECT 1 FROM entitlements e
   WHERE e.user_id = :user_id
     AND e.status = 'ACTIVE'
     AND (e.expires_at IS NULL OR e.expires_at > CURRENT_TIMESTAMP)
     AND e.expression_id = :req_expression_id
     AND e.edition_id IS NOT DISTINCT FROM :req_edition_id;

   -- 2. AccessGroup Membership Entitlement Check
   SELECT 1 FROM entitlements e
   JOIN access_group_items agi ON agi.access_group_id = e.access_group_id
   WHERE e.user_id = :user_id
     AND e.status = 'ACTIVE'
     AND (e.expires_at IS NULL OR e.expires_at > CURRENT_TIMESTAMP)
     AND agi.expression_id = :req_expression_id
     AND agi.edition_id IS NOT DISTINCT FROM :req_edition_id;
   ```

#### Financial Allocation, Fee Apportionment & Royalty Settlement Specification

1. **Separation of Cash Allocation, Gross Promotional Discount, and Incremental Royalty Cost**:
   To prevent semantic conflicts between cash reconciliation, top-line retail discounting, and author compensation, the architecture strictly separates these quantities in `order_item_components`:
   - **`allocated_cash_net_cents` (Cash Reconciliation)**:
     - Represents the component's discrete portion of actual collected item net revenue (`order_item.net_paid_cents`).
     - **Strict Cash Balance Invariant (AIR-12)**:
       $$\sum_{c} \text{allocated\_cash\_net\_cents}_c \equiv \text{order\_item.net\_paid\_cents}$$
     - Used exclusively for bank settlement, gateway reconciliation, tax accounting, and platform net cash retention.
   - **`royalty_basis_cents` (Contractual Compensation Base)**:
     - Represents the monetary valuation upon which contributor royalties are contractually calculated.
     - **Standard Commercial Discounts**: Under general coupons, seasonal sales, and cart discounts, `royalty_basis_cents` equals `allocated_cash_net_cents` (proportional reduction of the royalty base).
     - **Platform-Funded Promotional Subsidies**: Under an approved platform-funded campaign (`is_platform_subsidized = TRUE`), `royalty_basis_cents` preserves the component's full undiscounted contractual list value.
   - **`gross_promotional_discount_cents` (Top-Line Discount Gap)**:
     - Formally records the reduction in top-line retail price:
       $$\text{gross\_promotional\_discount\_cents}_c = \max(0, \text{royalty\_basis\_cents}_c - \text{allocated\_cash\_net\_cents}_c)$$
     - Represents forgone gross consumer revenue; it is an accounting price concession, not an out-of-pocket royalty expense.
   - **`incremental_royalty_subsidy_cents` (Actual Incremental Contributor Expense)**:
     - Evaluated at the discrete **`(payee, contribution_role, revenue_source)` agreement level** across all active agreements governing the component.
     - Agreements are not assumed to be simple uniform percentages; each agreement $k$ specifies contractual terms evaluated via a standardized agreement evaluation function:
       - **Proportional Basis Points**: $R = \lfloor (\text{basis} \times \text{royalty\_rate\_basis\_points}_k) / 10000 \rfloor$.
       - **Minimum Floor Guarantees**: $R = \max(\text{minimum\_guarantee\_cents}, \lfloor (\text{basis} \times \text{rate}) / 10000 \rfloor)$.
       - **Fixed Unit Fees / Work-for-Hire Fees**: Flat fee independent of basis ($R = \text{fixed\_fee\_cents}$, where $R_{\text{guaranteed}} = R_{\text{cash}}$, yielding $\Delta R = 0$).
       - **Contractual Royalty Caps**: $R = \min(\text{cap\_per\_unit\_cents}, \dots)$.
     - For each agreement $k$:
       $$R_{\text{guaranteed}, k} = \text{EvaluateAgreementTerms}(k, \text{royalty\_basis\_cents}_c)$$
       $$R_{\text{cash}, k} = \text{EvaluateAgreementTerms}(k, \text{allocated\_cash\_net\_cents}_c)$$
       $$\Delta R_k = \max(0, R_{\text{guaranteed}, k} - R_{\text{cash}, k})$$
       $$\text{incremental\_royalty\_subsidy\_cents}_c = \sum_{k} \Delta R_k$$
     - *Concrete Illustration*: If an undiscounted component value is 10,000 cents ($100.00), actual collected cash is 7,000 cents ($70.00), and the author's contractual royalty rate is 20% (2,000 bps):
       - Gross promotional discount is $10,000 - 7,000 = 3,000$ cents ($30.00).
       - Guaranteed royalty is 2,000 cents ($20.00); cash-basis royalty is 1,400 cents ($14.00).
       - Incremental royalty subsidy obligation is $\max(0, 2000 - 1400) = 600$ cents ($6.00), *not* 3,000 cents.
   - **Obligor & Cash Integrity Invariant**: The platform publishing entity (sovereign corporate operational reserve account) is the sole funding obligor for `incremental_royalty_subsidy_cents`. This subsidy **cannot silently create cash revenue**, cannot alter `order_item.net_paid_cents`, cannot change the gateway captured amount, and cannot alter customer billing.

2. **Deterministic Royalty Rounding and Snapshot Immutability**:
   - **Rounding Standard & Order of Operations**:
     1. Fractions of a cent are floored using integer floor division $\lfloor \dots / 10000 \rfloor$ at the individual agreement boundary (standard publishing contract convention).
     2. Both $R_{\text{guaranteed}, k}$ and $R_{\text{cash}, k}$ are computed using the **identical contractual rounding policy** before subtraction.
     3. The incremental obligation $\Delta R_k = \max(0, R_{\text{guaranteed}, k} - R_{\text{cash}, k})$ is established per agreement.
     4. Aggregation across agreements and components executes strictly by summing evaluated integer cents:
        $$\text{incremental\_royalty\_subsidy\_cents}_c = \sum_{k \in \text{Agreements}(c)} \Delta R_k$$
        $$R_c = \sum_{k \in \text{Agreements}(c)} R_{\text{guaranteed}, k}$$
        $$R_{\text{item}} = \sum_{c \in \text{Components}} R_c$$
        This strictly eliminates double-rounding, rounding drift, or inconsistent aggregation.
   - **Snapshot Immutability**:
     Evaluated agreement amounts ($R_{\text{guaranteed}, k}$, $R_{\text{cash}, k}$, $\Delta R_k$) are permanently preserved in immutable snapshots associated with `order_item_components` upon order settlement, never recomputed dynamically or ambiently.

3. **Prevention of Negative Cash Residual from Being Treated as Available Money**:
   When contractual contributor royalties on a subsidized or heavily discounted item exceed collected net cash after payment processing fees ($R_{\text{item}} > \text{order\_item.net\_paid\_cents} - F_{\text{item}}$):
   - **Shortfall is an Operating Funding Obligation**: The resulting difference:
     $$\text{Shortfall} = R_{\text{item}} - (\text{order\_item.net\_paid\_cents} - F_{\text{item}})$$
     is an operational funding liability borne 100% by the platform operational reserve budget. It is an internal corporate subsidy expense, **never negative available cash**.
   - **Platform Available Cash Residual ($M_{\text{cash\_residual}}$)**:
     Actual unencumbered cash remaining from the customer transaction after deducting payment processing fees and total contributor royalties is strictly bounded at zero:
     $$M_{\text{cash\_residual}} = \max\left(0, \text{order\_item.net\_paid\_cents} - F_{\text{item}} - R_{\text{item}}\right)$$
   - **Affiliate Commission Eligibility and Cap (AIR-14)**:
     Affiliate commissions must **never** be funded from an assumed promotional subsidy, debt, or negative residual:
     $$\text{commission}_{\text{item}} \le M_{\text{cash\_residual}}$$
     If $M_{\text{cash\_residual}} = 0$, the payable affiliate commission is **strictly 0 cents**. Affiliate commissions are paid only from positive, realized cash remaining after all processing fees and contributor royalties are fully satisfied.

4. **Integer-Only Financial Arithmetic and Storage Safety**:
   IEEE 754 floating-point arithmetic (`float`, `double`) is strictly prohibited across all financial code, database schemas, and calculation engines to prevent precision loss, cent drift, and non-deterministic rounding.

   - **Storage Precision (`BIGINT`)**: All monetary columns, bases, cumulative aggregates, and intermediate products in `products`, `orders`, `order_items`, `order_item_components`, and `payments` use signed 64-bit integers (`BIGINT` / `INT8`).
   - **Explicit Operational Transactional Bounds**:
     To guarantee complete mathematical safety against signed 64-bit integer overflow:
     - **Maximum Order Item Count ($N_{\max}$)**: $\le 100$ items per order (`CHECK (item_count <= 100)`).
     - **Maximum Single Item Amount ($P_{\max}$)**: $\le 100,000,000$ cents ($1,000,000.00 USD) (`CHECK (net_paid_cents <= 100000000)`).
     - **Maximum Total Order Amount ($S_{\max}$)**: $\le 1,000,000,000$ cents ($10,000,000.00 USD) (`CHECK (total_amount_cents <= 1000000000)`).
     - **Maximum Aggregate Allocation Amount**: Cumulative item allocation is bounded by $S_{\max} \le 10^9$ cents.
   - **Overflow Verification & Headroom**:
     In rational arithmetic multiplications (e.g. $P_i = S \times w_i$), the maximum intermediate numerator product under these verified bounds is:
     $$P_i \le S_{\max} \times P_{\max} = 10^9 \times 10^8 = 10^{17} \text{ cents}^2$$
     Because signed 64-bit `BIGINT` accommodates up to $2^{63}-1 \approx 9.22 \times 10^{18}$, intermediate products remain safely within limits with an order-of-magnitude safety factor ($\approx 92.2\times$ headroom). Summation of items is bounded by $10^{10}$ cents, eight orders of magnitude below overflow.
   - **Checked Arithmetic & Application Boundary Validation**:
     Phase 12 application code is required to execute checked arithmetic (throwing `FINANCIAL_OVERFLOW_ERROR` on any unexpected bounds violation) and enforce explicit validation at API request and domain service boundaries. Any corporate or foreign territorial deal exceeding these parameters is classified as an open implementation constraint and routed through institutional billing workflows (OD-FIN-03).

   - **Deterministic Largest-Remainder (Hamilton) Integer Allocation**:
     To allocate an integer source amount $S$ (such as order gateway fee $F_{\text{order}}$ in cents) across $N$ order items with integer weights $w_1, \dots, w_N$ (such as `net_paid_cents`) and common integer denominator $D = \sum_{i=1}^N w_i$:
     1. **Input and Denominator Validation**:
        - Every weight $w_i$ must be a validated non-negative integer ($w_i \ge 0$). Any negative weight throws `NEGATIVE_ALLOCATION_WEIGHT_ERROR`.
        - If item set is empty ($N = 0$): returns empty map if $S = 0$; throws `EMPTY_ALLOCATION_TARGET_ERROR` if $S > 0$.
        - If source amount is negative ($S < 0$): throws `INVALID_SOURCE_AMOUNT_ERROR`.
        - Denominator $D = \sum_{i=1}^N w_i$:
          - If $D = 0$ and $S = 0$: returns 0 cents for all items (clean zero allocation for free orders).
          - If $D = 0$ and $S > 0$: calculation aborts with `ZERO_DENOMINATOR_POSITIVE_SOURCE_ERROR`.
          - If $D > 0$: proceed with rational integer division.
     2. **Integer Division and Remainder**:
        For each item $i \in \{1, \dots, N\}$:
        - Scaled integer product: $P_i = S \times w_i$.
        - Base integer quotient:
          $$Q_i = P_i \mathbin{\text{div}} D = \lfloor P_i / D \rfloor$$
        - Integer remainder:
          $$r_i = P_i \mathbin{\text{mod}} D = P_i - (Q_i \times D) \quad (0 \le r_i < D)$$
     3. **Deterministic Residual Cent Distribution**:
        - Compute unallocated residual cents: $\Delta = S - \sum_{i=1}^N Q_i$ (where $0 \le \Delta < N$).
        - Sort items by integer remainder $r_i$ descending.
        - **Deterministic Tie-Breaking**: For items with equal remainders ($r_a = r_b$), break ties deterministically using `order_item.id ASC` (canonical UUID string comparison).
        - Distribute exactly $+1$ cent to each item for $\text{rank}(i) \le \Delta$, and $+0$ cents for $\text{rank}(i) > \Delta$:
          $$F_i = Q_i + 1 \quad (\text{if } \text{rank}(i) \le \Delta)$$
          $$F_i = Q_i \quad (\text{if } \text{rank}(i) > \Delta)$$
     4. **Exact Sum Invariant**:
        $$\sum_{i=1}^N F_i \equiv S \quad \text{identically in integer cents with zero residual leakage}$$
     5. **Refunds and Reversals**:
        - Refund calculations must refer strictly to the **original immutable snapshots** recorded in `order_items` and `order_item_components`.
        - Partial refunds calculate cash returns and royalty clawbacks using the exact same integer largest-remainder algorithm against original snapshot weights, ensuring historical records are never mutated or ambiently recalculated.

5. **Payment Gateway Processing Fee Allocation Basis**:
   - Total payment processing fee incurred on transaction: $F_{\text{order}}$ in integer cents (from `payments`).
   - Order net items subtotal: $S_{\text{items}} = \sum_{i} \text{order\_items}_i\text{.net\_paid\_cents}$.
   - Total captured order amount: $T_{\text{captured}} = \text{order.total\_amount\_cents}$ (including items, taxes, and shipping).
   - **Allocation Denominator Rule**:
     - **Baseline Policy (Item Net Subtotal Basis)**: In evaluating item profitability and platform residual, the fee allocation denominator $D$ is $S_{\text{items}}$ (the sum of `order_items.net_paid_cents`). This ensures processing fees are allocated purely across revenue-generating content items.
     - **Open Decision (OD-FIN-01)**: If an order includes pass-through sales tax or physical shipping, whether the processing fee on tax/shipping is absorbed by general platform operational overhead or apportioned pro-rata against the captured total $T_{\text{captured}}$ remains an open policy decision to be ratified by the finance team prior to Phase 12 deployment.

6. **Contributor Royalty Calculation at Agreement Level**:
   - Evaluated in integer cents against `royalty_basis_cents` for each active agreement $k$:
     $$R_{c, k} = \text{EvaluateAgreementTerms}(k, \text{royalty\_basis\_cents}_c)$$
   - Component total: $R_c = \sum_k R_{c, k}$.
   - Item total: $R_{\text{item}} = \sum_c R_c$.

7. **Single Affiliate Commission per Order Item**:
   - Calculated **once per `order_item`** based on `order_item.net_paid_cents`.
   - Calculated strictly **after** contributor royalties ($R_{\text{item}}$) and apportioned gateway fees ($F_i$).
   - Capped at non-negative platform available cash residual ($M_{\text{cash\_residual}}$).
   - Evaluated using pure integer arithmetic.

---

## 5. State Machines & Multi-Axis Lifecycle Engine

Content operates on **three independent axes**:

```
                              ┌────────────────────────────────────────┐
                              │           EDITORIAL STATUS             │
                              │ (Draft → In_Review → Scheduled         │
                              │  → Published → Archived → Withdrawn)   │
                              └──────────────────┬─────────────────────┘
                                                 │
                                                 ▼
             ┌───────────────────────────────────┴───────────────────────────────────┐
             │                                                                       │
             ▼                                                                       ▼
┌─────────────────────────┐                                             ┌─────────────────────────┐
│     VISIBILITY SCOPE    │                                             │      SERVICE STATE      │
│  Where is it displayed? │                                             │  What actions can occur?│
│ - Featured Showcase     │                                             │ - Preview Active (Ch. 1)│
│ - Catalog Listed        │                                             │ - Purchase Active       │
│ - Unlisted Direct Link  │                                             │ - Watermarked Download  │
│ - Private Staff Only    │                                             │ - Audio Streaming Active│
└─────────────────────────┘                                             └─────────────────────────┘
```

---

## 6. Authorization Architecture & Capabilities Registry

Authorization is implemented as **Static Capability RBAC with Scoped Editorial Assignments**.

### 6.1 Static Capabilities (`packages/types/src/auth.ts`)

```typescript
export const CAPABILITIES = [
  // Editorial & Publishing Content
  'works:create',
  'works:edit',
  'works:publish',
  'expressions:manage',
  'editions:manage',
  'rights:manage',
  // Staff & People Management
  'persons:create',
  'persons:edit',
  'staff:view_directory',
  'staff:manage_memberships',
  // System Governance
  'users:view',
  'users:assign_roles',
  'audit:view_ledger',
  'analytics:view_aggregated',
  'owner:transfer_ownership',
] as const;

export type Capability = (typeof CAPABILITIES)[number];
```

### 6.2 Roles to Capabilities Mapping Matrix

| Role                      | Allowed Capabilities                                                                                                    |
| :------------------------ | :---------------------------------------------------------------------------------------------------------------------- |
| **`PlatformOwner`**       | **ALL CAPABILITIES** unconditionally. Sovereign authority.                                                              |
| **`ADMIN`**               | All capabilities **except** `owner:transfer_ownership`.                                                                 |
| **`EDITOR`**              | `works:*`, `expressions:manage`, `editions:manage`, `persons:*`, `staff:view_directory`.                                |
| **`PROOFREADER`**         | `expressions:manage` (scoped to assigned expressions), `staff:view_directory`.                                          |
| **`CONTRIBUTING_AUTHOR`** | `works:create`, `expressions:manage` (scoped to own expressions). Cannot publish directly.                              |
| **`DATA_ANALYST`**        | `analytics:view_aggregated`, `audit:view_ledger`, `staff:view_directory`. Strictly read-only; all sensitive PII masked. |
| **`READER`**              | Zero administrative capabilities. Authorized solely for purchased library entitlements and account profile.             |

---

## 7. Architecture Invariants Register (AIR)

1. **AIR-01 (Singleton Platform Owner)**: The platform shall contain strictly zero or one Platform Owner account at all times. Enforced via `CHECK (id = TRUE)` on table `platform_owner`.
2. **AIR-02 (Immutable Published Attribution)**: When a `Person` updates their display name or bio, existing `contributions.credited_name` records on published Works, Expressions, and Editions must remain unchanged.
3. **AIR-03 (Single Primary Translation per Language)**: For any `Work`, there can exist at most one `Expression` per language with `is_primary_for_language = TRUE`. Enforced by partial unique index `uq_primary_expression_per_work_lang`.
4. **AIR-04 (Append-Only Audit Ledger)**: No process, administrator, or application service shall execute `UPDATE`, `DELETE`, or `TRUNCATE` against `audit_ledger`; records are append-only. New records are inserted exclusively through the `VOLATILE` `SECURITY DEFINER` append function. Enforcement is layered: the runtime `app` role holds `SELECT` only and no direct write privileges; the function-owner role holds only the minimum privileges the function requires; the `migrator` role is separate from runtime operation. PostgreSQL table owners and superusers retain the technical capability to bypass these privileges; such a bypass violates this invariant rather than constituting a permitted administrative exception, and is detectable by the hash-chain verification job, whose detection guarantee depends on anchoring the expected head hash outside the audited database.
5. **AIR-05 (Cryptographic Audit Chaining)**: Every record in `audit_ledger` must contain the SHA-256 hash of its predecessor, computed atomically inside PostgreSQL via the `VOLATILE` `SECURITY DEFINER` append function using a single captured `clock_timestamp()` value and executed under `READ COMMITTED` isolation, creating an unbroken tamper-evident hash chain.
6. **AIR-06 (Decoupled Reader Identity)**: Consumer readers who purchase books or subscribe to newsletters shall not be inserted into `persons`. `users.person_id` must remain `NULL` for reader accounts, enforced on `users` by `chk_users_reader_no_person` (`CHECK (user_type <> 'READER' OR person_id IS NULL)`), which permits `(READER, NULL)`, `(STAFF, NULL)`, and `(STAFF, non-NULL)` while rejecting `(READER, non-NULL)`. This constraint enforces the reader-account side of the rule without requiring every `STAFF` account to have a `Person` record and does not itself prevent standalone consumer-reader records from existing in `persons`.
7. **AIR-07 (Financial Record Immutability)**: Hard deletion is strictly prohibited on `orders`, `order_items`, `payments`, and `entitlements`. Enforced by `ON DELETE RESTRICT` on all foreign keys.
8. **AIR-08 (Zero Public UGC)**: The platform shall not allow unvetted public user comments, forum discussions, or unauthenticated blog submissions.
9. **AIR-09 (Zero Secret Logging)**: Plaintext passwords, Argon2id password hashes, session tokens, TOTP secrets, and credit card credentials shall never appear in `audit_ledger.payload_snapshot` or application log files.
10. **AIR-10 (Unified Literary Model)**: All literary content (novels, poetry, essays, epigrams) must be modeled as a `Work` realized through an `Expression` and manifested as an `Edition`. No parallel article or blog tables shall be created.
11. **AIR-11 (Three-Level Attribution Invariant)**: Every `contributions` row must target exactly one level (Work, Expression, or Edition). Enforced by `chk_contribution_single_target` and duplicate-protected via `UNIQUE NULLS NOT DISTINCT` and partial unique indexes.
12. **AIR-12 (Component Cash Allocation Balance Invariant)**: For every `order_item`, the sum of all associated `order_item_components.allocated_cash_net_cents` must equal `order_item.net_paid_cents` exactly. Contributor royalties are calculated separately against `royalty_basis_cents`.
13. **AIR-13 (Contributor Royalty Priority & Multi-Agreement Royalty Basis Policy)**: Contributor royalties are calculated per (payee, role, revenue source) agreement against `royalty_basis_cents` before affiliate commissions are calculated. Under standard discounts, `royalty_basis_cents` equals `allocated_cash_net_cents`. Under platform-subsidized promotions (`is_platform_subsidized = TRUE`), `royalty_basis_cents` reflects undiscounted contractual list value. The gross discount gap is recorded as `gross_promotional_discount_cents`, and the incremental royalty obligation is calculated as `max(0, guaranteed_royalty - ordinary_cash_basis_royalty)` per agreement and recorded as `incremental_royalty_subsidy_cents`, funded 100% by the platform operational reserve. Any cash shortfall is a platform funding obligation, not negative available cash.
14. **AIR-14 (Single Affiliate Commission per Order Item & Available Cash Residual Cap)**: Affiliate commissions are calculated once per `order_item` based on `order_item.net_paid_cents` (not per individual component). The affiliate commission is strictly capped by the platform available cash residual: `affiliate_commission_cents <= max(0, order_item.net_paid_cents - apportioned_gateway_fees - sum(contributor_royalties_cents))` calculated using pure integer rational arithmetic within verified 64-bit bounds. Affiliate commissions shall never be funded from an assumed promotional subsidy, debt, or negative residual; if the cash residual is zero or negative, the payable commission is strictly zero.
15. **AIR-15 (Rights Precedence, Dependent Lapse & Sovereign Rights Independence)**: If a parent agreement expires, all legally dependent child sub-licenses immediately lapse. Independent sovereign platform rights (work-for-hire, full assignment, public domain) remain active only when supported by their own validated chain of title. Any contractual ambiguity triggers a Fail-Closed hold requiring PlatformOwner or legal counsel review.
16. **AIR-16 (Zero Ambient Rights Publication Gate)**: No `Edition` or `Expression` may have `service_state.purchase_active = true` without an active, non-expired `rights_agreement` covering that entity and sales territory.
17. **AIR-17 (Exact Entitlement Target Matching Invariant)**: Deliverable access requires an exact pair match (`expression_id = req_expression_id AND edition_id IS NOT DISTINCT FROM req_edition_id`). An Expression entitlement does not grant access to Editions, and an Edition entitlement does not grant access to unbundled Expressions or sibling Editions. Zero cross-tier inheritance.

---

## 8. Scenario-Based Validation Checklist

The following scenarios must be verified against this architecture:

- [x] **Scenario 1: External Historical Author Attribution**  
      _Action_: Publishing a classical public-domain Arabic text (e.g., Al-Mutanabbi).  
      _Verification_: Create `Person` (`is_public_author = TRUE`). Link to `Work` via `contributions` (`work_id`, `role = 'AUTHOR'`). No `User` account or login credentials exist. Succeeded without constraints failure.
- [x] **Scenario 2: Employee Offboarding and Literary Preservation**  
      _Action_: An in-house editor who authored essays and translated a novel leaves the organization.  
      _Verification_: `organization_memberships.status` is set to `TERMINATED` (`left_at = now()`). User account status is set to `DEACTIVATED`. All published `contributions` (at Work, Expression, and Edition levels) remain 100% visible and correctly attributed.
- [x] **Scenario 3: Concurrent Attempt to Create a Second Owner**  
      _Action_: An admin attempts to promote a user to Platform Owner.  
      _Verification_: SQL insert against `platform_owner` fails with `duplicate key value violates unique constraint "platform_owner_pkey"`.
- [x] **Scenario 4: Author Changes Name 5 Years Post-Publication**  
      _Action_: An author updates their display name from "هدير ممدوح" to a new pen name.  
      _Verification_: `persons.display_name` updates. Historical books published in 2024 retain `contributions.credited_name = 'هدير ممدوح'`. Succeeded without bibliographic corruption.
- [x] **Scenario 5: Multiple English Translations for One Novel**  
      _Action_: Adding a second, experimental poetic English translation of an existing novel.  
      _Verification_: Novel `Work` links to Expression 1 (`en`, `is_primary = TRUE`) and Expression 2 (`en`, `is_primary = FALSE`). Attempting to set Expression 2 to `is_primary = TRUE` without demoting Expression 1 fails with unique constraint violation.
- [x] **Scenario 6: Standalone Audiobook + Bundled E-Book Product**  
      _Action_: Offering an Audiobook for $12, an E-Book for $8, and a combined bundle for $15.  
      _Verification_: `Work` has 2 Expressions (Text, Spoken Audio) manifesting in 2 Editions (EPUB, M4B). Product 1 links to Edition EPUB; Product 2 links to Edition M4B; Product 3 (`product_items`) links to both. Purchasing Product 3 decomposes into 2 `order_item_components` summing exactly to $15, generating 2 distinct `Entitlement` records.
- [x] **Scenario 7: Database Migration from Scratch**  
      _Action_: Clean deployment on a freshly provisioned PostgreSQL 16 container.  
      _Verification_: Drizzle migrations execute sequentially; all tables, constraints, check expressions, and partial indexes construct cleanly with zero circular foreign key deadlocks.
- [x] **Scenario 8: Essay and Reflection as Unified Works**
      _Action_: Publishing a philosophical reflection in The Sanctuary and a critical study in The Archive.
      _Verification_: Both are created as `Work` records (`work_type = 'REFLECTION'` and `work_type = 'CRITICAL_STUDY'`). Both carry Expressions and Web Editions. They utilize the exact same translation and attribution infrastructure as Books. Succeeded with zero parallel tables.
- [x] **Scenario 9: Translation Rights Targeting Expression**
      _Action_: Contracting a translator for the Spanish edition of a novel.
      _Verification_: `rights_agreements` targets `expression_id` with `language_code = 'es'`, `royalty_rate_basis_points = 1000`, and `territory = 'WORLDWIDE'`. Work-level copyright remains with the primary author.
- [x] **Scenario 10: Selling Written Expression Directly Without an Edition**
      _Action_: Publishing an exclusive digital essay accessible via the web reader for $3.
      _Verification_: `product_items` specifies `(product_id, expression_id, edition_id = NULL)`. Purchasing generates an `order_item_component` with `edition_id = NULL` and an active `entitlement` for `(expression_id, edition_id = NULL)`. Web reader unlocks content cleanly.

---

## 9. Phased Implementation Roadmap & Incremental Migration Strategy

```mermaid
gantt
    title Phased Architecture Delivery Roadmap
    dateFormat  YYYY-MM-DD
    section Phase 3 (Immediate Baseline)
    PostgreSQL + Drizzle Monorepo Tooling       :p3_1, 2026-11-29, 2d
    Identity, Governance & PlatformOwner Schema :p3_2, after p3_1, 2d
    People & Language Registry Schema           :p3_3, after p3_2, 2d
    Audit Ledger & Job Queue Schema             :p3_4, after p3_3, 2d
    section Phase 4 (Security & Authentication)
    Argon2id + TOTP MFA Staff Auth Engine      :p4_1, after p3_4, 4d
    Static Capabilities Guard Middleware        :p4_2, after p4_1, 3d
    Break-Glass Owner Recovery CLI Utility      :p4_3, after p4_2, 2d
    section Phase 5 (Unified Literary Core)
    FRBR Works, Expressions & Editions Schema   :p5_1, after p4_3, 3d
    Three-Level Contributions & Rights Schema   :p5_2, after p5_1, 3d
    Editorial Assignments & Revisions Schema    :p5_3, after p5_2, 2d
    section Phase 6-10 (Content & Showcase MVP)
    Multilingual Routing Engine (/ar, /en)      :p6, after p5_3, 4d
    Sanctuary & Archive Public Web Pages        :p7, after p6, 5d
    Author Editorial CMS Studio (Tiptap AST)    :p8, after p7, 6d
    Catalog Showcase & Chapter 1 Previewer      :p9, after p8, 4d
    Audience Engine (Newsletter Double Opt-In)  :p10, after p9, 3d
    section Phase 11-13 (Commerce & Library Activation)
    Reader Passwordless Magic Link Auth         :p11, after p10, 4d
    Commerce Schema (Products, Deliverables)    :p12_1, after p11, 4d
    Payment Gateways & Order Fulfillment Engine :p12_2, after p12_1, 5d
    Customer Library & Watermarking Pipeline    :p13, after p12_2, 5d
    section Phase 14-15 (Hardening & Launch)
    Privacy Analytics & Production Hardening    :p14, after p13, 5d
    Final Security Audits & Public Launch       :p15, after p14, 4d
```

### Explicit Incremental Migration Boundaries

To prevent the anti-pattern of creating 25 unpopulated, unmaintained tables in the initial migration, database migrations are introduced strictly in lockstep with their consuming domain services:

1. **Migration Batch 1 — Phase 3 (Foundation, Identity & Operational Infrastructure)**:
   - Tables: `users`, `platform_owner`, `roles`, `user_roles`, `persons`, `person_languages`, `organization_memberships`, `audit_ledger`, `job_queue`.
   - Seed: Default roles (`ADMIN`, `EDITOR`, `DATA_ANALYST`, `PROOFREADER`, `CONTRIBUTING_AUTHOR`, `READER`) and the initial `platform_owner` record.
   - Status (commit `a83d87a`): the six default roles are seeded idempotently by `0002_seed_default_roles.sql`; `audit_ledger`, `audit_append`, `audit_build_preimage` and `audit_verify_chain` and the three-role separation are implemented by `0003` and `0004`; the PostgreSQL 16 integration suite passes 5/5 against a disposable local instance. Not implemented: the initial `platform_owner` record (blocked on D-02), and runtime table grants for `app` on the eight non-audit Batch 1 tables.
   - **Phase 4 Status Note (Baseline commit `e654da9` + uncommitted Batch 2 working tree)**:
     - *Committed on `master` (`e654da9`)*: Phase 4 Batch 1 (`p4_1` Argon2id + TOTP MFA + server-side sessions + CSRF protection + PostgreSQL dual-bucket rate limiting, `p4_2` `requireAuth` / `requireMfa` / `requireRecentReauth` / `requireCapability` middleware, runtime table grants & `auth_maintainer` role separation in migrations `0005`–`0009`, Batch C Fixes 1–12, and retention/hardening items F1–F8).
     - *Uncommitted working-tree additions (post-`e654da9`, not yet committed or merged)*: `p4_3` server-side break-glass CLI (`admin:mfa-reset`) and initial two-step provisioning CLI (`admin:set-password`) with `auth.breakglass.*` events in `AUTH_AUDIT_EVENTS`; centralized `AIR-09` recursive payload sanitisation in `packages/db/src/audit.ts` (`appendAuditEvent`); and `AIR-04` periodic read-only audit ledger verification scheduler (`apps/api/src/security/audit-verify-scheduler.ts`, `AUDIT_VERIFY_INTERVAL_MS`).
     - *Verification state on current working tree*: Non-PostgreSQL checks PASS (`npm run typecheck` exit `0`, `npm run build` exit `0`, `npm run lint` exit `0`, `npm test` exit `0` — `@hadeer/api` 53 passed / 0 failed, `@hadeer/db` 31 unit passed / 8 PG integration skipped, `git diff --check` exit `0`). Live PostgreSQL 16 checks (`npm run test:pg`, break-glass E2E, bootstrap persisted Argon2id login verification, and live `AIR-09` persisted payload check) are **`NOT VERIFIED (awaiting local TEST_PG_ADMIN_URL run)`** because `TEST_PG_ADMIN_URL` is unset in the execution shell.
     - *Open & deferred items*: `AIR-04` external head-hash anchor decision remains **OPEN** (see [`ARCHITECTURE_CLARIFICATIONS.md`](ARCHITECTURE_CLARIFICATIONS.md) `P4-03`); the two `BoundedAsyncSemaphore` pre-launch scaling items remain **deferred** until pre-production sizing.
2. **Migration Batch 2 — Phase 5 (The Unified Literary Core)**:
   - Tables: `works`, `expressions`, `expression_revisions`, `editions`, `contributions`, `rights_agreements`, `editorial_assignments`.
   - Enforces three-level attribution, multi-scope rights, and single-primary-translation partial unique index.
3. **Migration Batch 3 — Phase 12 (Commerce, Payments & Entitlements)**:
   - Tables: `products`, `product_items`, `access_groups`, `access_group_items`, `orders`, `order_items`, `order_item_components`, `payments`, `entitlements`.
   - Enforces financial immutability (`ON DELETE RESTRICT`), deliverable integrity, component balance invariant, and entitlement deduplication.
4. **Deferred to Post-Launch**:
   - Automated contributor royalty accounting, open submission review queues, affiliate marketing engines, and video/podcast streaming storage.

---

## 10. Open Decisions Register (Deferred to Phase 12 Activation)

The following financial policy decisions are explicitly classified as **Open Decisions** to be ratified prior to Phase 12 deployment:

| Decision ID | Area | Context & Options | Target Phase | Status |
| :--- | :--- | :--- | :---: | :---: |
| **OD-FIN-01** | Payment Gateway Fee Apportionment on Taxes & Shipping | **Context**: Gateway fees are charged against total captured payments ($T_{\text{captured}}$).<br>**Option A**: Denominator $D = S_{\text{items}}$ (Item Net Subtotal). Gateway fees are absorbed strictly by revenue-generating products; tax collection fees are absorbed by platform overhead.<br>**Option B**: Denominator $D = T_{\text{captured}}$. Products bear only their pro-rata portion of total transaction fees; residual fee on taxes is tracked as tax collection expense. | Phase 12 | **Open** (Finance Team Review) |
| **OD-FIN-02** | Platform-Funded Subsidy Approval Workflow | **Context**: Platform-subsidized promotions (`is_platform_subsidized = TRUE`) establish `royalty_basis_cents` at full list price while recording `incremental_royalty_subsidy_cents` and `gross_promotional_discount_cents` without altering cash collection.<br>**Option A**: Require explicit dual authorization (`PlatformOwner` + Marketing Director) prior to campaign activation.<br>**Option B**: Enforce an automated campaign spend cap tied to the platform operational reserve budget. | Phase 12 | **Open** (Operations Review) |
| **OD-FIN-03** | Institutional and High-Volume B2B Checkout Bounds | **Context**: Operational bounds constrain consumer checkout to $N_{\max} \le 100$ items and $S_{\max} \le \$10,000,000.00$ to ensure 64-bit overflow safety in integer multiplication.<br>**Option A**: Orders exceeding these bounds are rejected at checkout and routed to a dedicated institutional invoicing workflow.<br>**Option B**: Implement arbitrary-precision integer arithmetic (`numeric` / `BigInt`) for high-volume enterprise transactions. | Phase 12 | **Open** (Implementation Constraint) |
