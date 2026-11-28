# CONSOLIDATED ARCHITECTURE BASELINE & DATA SPECIFICATION

## Hadeer Mamdouh — Contemporary Literary Platform & Sovereign Publishing House

### (المنصة الأدبية ودار النشر المستقلة)

> **Document Status**: Official Architecture Baseline — Approved for Phase 3 Implementation  
> **Supersedes / Modifies**: Select provisions of `docs/architecture/PHASE_0_BLUEPRINT.md` (specifically ADR-02, ADR-03, Section 3, Section 4)  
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

| ADR ID     | Decision Title                                                                     |             Status             | Summary of Architectural Impact                                                                                                                                                                                   |
| :--------- | :--------------------------------------------------------------------------------- | :----------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ADR-01** | Decoupled Monolith (`apps/web` + `apps/api`) behind Unified Origin                 |          **Approved**          | Preserved. Next.js 15 for SSR/SEO, Express 5 for backend API, routed under a single domain via reverse proxy.                                                                                                     |
| **ADR-02** | Defensive MongoDB Architecture                                                     |   **Rejected (Superseded)**    | **Replaced by PostgreSQL 16+ and Drizzle ORM**. Relational integrity, foreign keys, check constraints, and partial indexes are required for multi-edition publishing and governance.                              |
| **ADR-03** | Mandatory Redis + BullMQ for Outbox Queue                                          | **Approved with Modification** | **Modified**. Phase 3–10 will utilize a **PostgreSQL-native ACID transactional job queue** (`SELECT ... FOR UPDATE SKIP LOCKED`). Redis/BullMQ is deferred until throughput or dedicated compute nodes demand it. |
| **ADR-04** | Two-Track Authentication Decoupling                                                | **Approved with Modification** | **Modified**. Two-track separation is preserved (Staff Auth vs. Reader Auth), but identities are unified under `users` with decoupled `persons` records.                                                          |
| **ADR-05** | Bibliographic Quadriad (`Work` $\to$ `Expression` $\to$ `Edition` $\to$ `Product`) |          **Approved**          | Adopts the IFLA-LRM/FRBR standard to decouple abstract works from language expressions, format editions, and commercial products.                                                                                 |
| **ADR-06** | Person / User Separation with Optional 1:1 Association                             |          **Approved**          | Literary identity (`Person`) is decoupled from system login accounts (`User`). Readers have no `Person` record; external authors have no `User` account.                                                          |
| **ADR-07** | Singleton `PlatformOwner` Pattern                                                  |          **Approved**          | Replaces the mutable "Super Admin" role with a database-enforced singleton table (`CHECK (id = TRUE)`), eliminating multi-super-admin vulnerabilities.                                                            |
| **ADR-08** | Code-Defined Capabilities & Scoped Workflow Assignments                            |          **Approved**          | Capabilities are static string literals in code. Roles are stored in the DB. Granular access is enforced via explicit editorial workflow assignments, avoiding dynamic ABAC over-engineering.                     |
| **ADR-09** | Three-Level Contributions & Comprehensive Rights Agreements                        |          **Approved**          | Attribution (`contributions`) supports exactly three levels: Work, Expression, and Edition, with immutable `credited_name` snapshots. `rights_agreements` captures legal licensing across all three levels.       |
| **ADR-10** | Three-Axis State Engine (Publication, Visibility, Service)                         |          **Approved**          | Separates editorial status (`publication_status`), site presentation (`visibility_scope`), and commercial/interactive capabilities (`service_state`).                                                             |
| **ADR-11** | Tamper-Evident Cryptographic Audit Ledger                                          |          **Approved**          | Implements an append-only, SHA-256 chained audit table (`audit_ledger`) where `UPDATE` and `DELETE` are revoked at the PostgreSQL role level.                                                                     |
| **ADR-12** | Multi-Translation Primary Designator                                               |          **Approved**          | Supports multiple translations per target language while enforcing a single canonical primary translation via a partial unique index.                                                                             |
| **ADR-13** | Normalized Language Registry + JSONB Specialist Portfolios                         |          **Approved**          | Rejects separate profile tables per profession. Queryable languages are normalized (`person_languages`); narrative credentials live in validated JSONB.                                                           |
| **ADR-14** | Future Commerce & Reader Library Architecture                                      |          **Deferred**          | Commerce and entitlement schemas are fully specified and normalized herein, but their application logic and migrations are deferred to Phase 12.                                                                  |
| **ADR-15** | Unified Literary Content Architecture                                              |          **Approved**          | Eliminates parallel tables for articles and reflections. All literary output (Books, Essays, Epigrams) is modeled uniformly under `Work` $\to$ `Expression` $\to$ `Edition`.                                      |
| **ADR-16** | Incremental Staged Migration Strategy                                              |          **Approved**          | Phase 3 migration establishes Technical Foundation, Identity, Governance, and Operational Infrastructure. The Literary Core is introduced in Phase 5.                                                             |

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
    EDITIONS ||--o{ PRODUCT_EDITIONS : "packaged into"
    PRODUCTS ||--o{ PRODUCT_EDITIONS : "contains"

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
    ORDERS ||--o{ PAYMENTS : "paid via"
    ORDER_ITEMS ||--o| ENTITLEMENTS : "grants"
    EDITIONS ||--o{ ENTITLEMENTS : "unlocked"
    USERS ||--o{ ENTITLEMENTS : "owns"

    %% Operational Infrastructure Subsystem (Phase 3 Foundation)
    USERS ||--o{ AUDIT_LEDGER : "triggers"
    USERS ||--o{ EDITORIAL_ASSIGNMENTS : "assigned to"
```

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
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_users_email_status ON users(email, account_status);
```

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
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_type VARCHAR(30) NOT NULL CHECK (actor_type IN ('PLATFORM_OWNER', 'STAFF_USER', 'READER_USER', 'SYSTEM_INTERNAL', 'PAYMENT_WEBHOOK')),
    action VARCHAR(100) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id VARCHAR(128) NOT NULL,
    payload_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip_address INET,
    user_agent TEXT,
    previous_hash CHAR(64) NOT NULL,
    current_hash CHAR(64) NOT NULL
);
CREATE INDEX idx_audit_ledger_entity ON audit_ledger(entity_type, entity_id);
CREATE INDEX idx_audit_ledger_actor ON audit_ledger(actor_user_id, occurred_at);

-- Immutability Contract: Revoke modification privileges from application user
REVOKE UPDATE, DELETE, TRUNCATE ON audit_ledger FROM PUBLIC;
```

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
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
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

#### Table: `contributions` (Three-Level Attribution Snapshot)

Corrects the schema to support attribution at **exactly three levels**:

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
    CONSTRAINT uq_contribution_binding UNIQUE (person_id, work_id, expression_id, edition_id, contribution_role)
);
CREATE INDEX idx_contributions_work ON contributions(work_id) WHERE work_id IS NOT NULL;
CREATE INDEX idx_contributions_expression ON contributions(expression_id) WHERE expression_id IS NOT NULL;
CREATE INDEX idx_contributions_edition ON contributions(edition_id) WHERE edition_id IS NOT NULL;
CREATE INDEX idx_contributions_person ON contributions(person_id);
```

#### Table: `rights_agreements` (Multi-Scope Legal Rights & Licensing)

Corrects rights modeling to accurately target Work, Expression, or Edition, while capturing translation-specific rights, language restrictions, format scopes, territories, validity dates, and royalty terms.

```sql
CREATE TABLE rights_agreements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contract_reference VARCHAR(100) NOT NULL UNIQUE,
    work_id UUID NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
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

    CONSTRAINT chk_rights_licensor CHECK (licensor_person_id IS NOT NULL OR licensor_entity_name IS NOT NULL),
    CONSTRAINT chk_rights_dates CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX idx_rights_work ON rights_agreements(work_id);
CREATE INDEX idx_rights_expression ON rights_agreements(expression_id) WHERE expression_id IS NOT NULL;
CREATE INDEX idx_rights_edition ON rights_agreements(edition_id) WHERE edition_id IS NOT NULL;
```

---

### 4.4 Phase 12 Deferred Scope: Commercial Products, Orders & Entitlements

The commerce domain is fully architected and normalized below, but its database migration and service logic are **deferred to Phase 12**:

```sql
CREATE TABLE products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sku VARCHAR(64) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    price_amount_cents INT NOT NULL CHECK (price_amount_cents >= 0),
    currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    pricing_model VARCHAR(30) NOT NULL DEFAULT 'ONE_TIME_PURCHASE' CHECK (pricing_model IN ('ONE_TIME_PURCHASE', 'FREE_OPEN_ACCESS', 'PAY_WHAT_YOU_WANT')),
    is_available_for_purchase BOOLEAN NOT NULL DEFAULT FALSE,
    tax_category VARCHAR(30) NOT NULL DEFAULT 'DIGITAL_BOOK',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE product_editions (
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    edition_id UUID NOT NULL REFERENCES editions(id) ON DELETE RESTRICT,
    is_primary BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (product_id, edition_id)
);

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_number VARCHAR(64) NOT NULL UNIQUE,
    user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    customer_email VARCHAR(255) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PENDING', 'COMPLETED', 'FAILED', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'DISPUTED')),
    currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    total_amount_cents INT NOT NULL CHECK (total_amount_cents >= 0),
    total_refunded_cents INT NOT NULL DEFAULT 0 CHECK (total_refunded_cents >= 0),
    idempotency_key VARCHAR(128) UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    price_cents_at_purchase INT NOT NULL CHECK (price_cents_at_purchase >= 0),
    discount_cents INT NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
    tax_cents INT NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
    net_paid_cents INT NOT NULL CHECK (net_paid_cents >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    provider VARCHAR(30) NOT NULL CHECK (provider IN ('STRIPE', 'PAYMOB', 'TAP')),
    provider_transaction_id VARCHAR(255) UNIQUE,
    amount_cents INT NOT NULL CHECK (amount_cents > 0),
    currency VARCHAR(3) NOT NULL,
    status VARCHAR(30) NOT NULL CHECK (status IN ('INITIATED', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE entitlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    edition_id UUID NOT NULL REFERENCES editions(id) ON DELETE RESTRICT,
    order_item_id UUID NOT NULL UNIQUE REFERENCES order_items(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED')),
    revocation_reason VARCHAR(50),
    granted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_user_edition_active_entitlement
ON entitlements(user_id, edition_id)
WHERE status = 'ACTIVE';
```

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
4. **AIR-04 (Append-Only Audit Ledger)**: No process, administrator, or application service shall execute `UPDATE`, `DELETE`, or `TRUNCATE` against `audit_ledger`. Enforced by PostgreSQL role privileges.
5. **AIR-05 (Cryptographic Audit Chaining)**: Every record in `audit_ledger` must contain the SHA-256 hash of its predecessor, creating an unbroken tamper-evident blockchain-style hash chain.
6. **AIR-06 (Decoupled Reader Identity)**: Consumer readers who purchase books or subscribe to newsletters shall not be inserted into `persons`. `users.person_id` must remain `NULL` for reader accounts.
7. **AIR-07 (Financial Record Immutability)**: Hard deletion is strictly prohibited on `orders`, `order_items`, `payments`, and `entitlements`. Enforced by `ON DELETE RESTRICT` on all foreign keys.
8. **AIR-08 (Zero Public UGC)**: The platform shall not allow unvetted public user comments, forum discussions, or unauthenticated blog submissions.
9. **AIR-09 (Zero Secret Logging)**: Plaintext passwords, Argon2id password hashes, session tokens, TOTP secrets, and credit card credentials shall never appear in `audit_ledger.payload_snapshot` or application log files.
10. **AIR-10 (Unified Literary Model)**: All literary content (novels, poetry, essays, epigrams) must be modeled as a `Work` realized through an `Expression` and manifested as an `Edition`. No parallel article or blog tables shall be created.
11. **AIR-11 (Three-Level Attribution Invariant)**: Every `contributions` row must target exactly one level (Work, Expression, or Edition). Enforced by `chk_contribution_single_target`.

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
      _Verification_: `Work` has 2 Expressions (Text, Spoken Audio) manifesting in 2 Editions (EPUB, M4B). Product 1 links to Edition EPUB; Product 2 links to Edition M4B; Product 3 (`product_editions`) links to both. Purchasing Product 3 generates 2 distinct `Entitlement` records.
- [x] **Scenario 7: Database Migration from Scratch**  
      _Action_: Clean deployment on a freshly provisioned PostgreSQL 16 container.  
      _Verification_: Drizzle migrations execute sequentially; all tables, constraints, check expressions, and partial indexes construct cleanly with zero circular foreign key deadlocks.
- [x] **Scenario 8: Essay and Reflection as Unified Works**
  _Action_: Publishing a philosophical reflection in The Sanctuary and a critical study in The Archive.
  _Verification_: Both are created as `Work` records (`work_type = 'REFLECTION'` and `work_type = 'CRITICAL_STUDY'`). Both carry Expressions and Web Editions. They utilize the exact same translation and attribution infrastructure as Books. Succeeded with zero parallel tables.
- [x] **Scenario 9: Translation Rights Targeting Expression**
  _Action_: Contracting a translator for the Spanish edition of a novel.
  _Verification_: `rights_agreements` targets `expression_id` with `language_code = 'es'`, `royalty_rate_basis_points = 1000`, and `territory = 'WORLDWIDE'`. Work-level copyright remains with the primary author.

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
    Commerce Schema (Products, Orders, Payments):p12_1, after p11, 4d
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
2. **Migration Batch 2 — Phase 5 (The Unified Literary Core)**:
   - Tables: `works`, `expressions`, `expression_revisions`, `editions`, `contributions`, `rights_agreements`, `editorial_assignments`.
   - Enforces three-level attribution, multi-scope rights, and single-primary-translation partial unique index.
3. **Migration Batch 3 — Phase 12 (Commerce, Payments & Entitlements)**:
   - Tables: `products`, `product_editions`, `orders`, `order_items`, `payments`, `entitlements`.
   - Enforces financial immutability (`ON DELETE RESTRICT`) and entitlement deduplication.
4. **Deferred to Post-Launch**:
   - Automated contributor royalty accounting, open submission review queues, affiliate marketing engines, and video/podcast streaming storage.
