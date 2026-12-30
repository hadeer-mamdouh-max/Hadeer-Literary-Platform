# Hadeer Mamdouh — Literary Platform (المنصة الأدبية)

Sovereign digital platform representing contemporary Arabic writer and novelist Hadeer Mamdouh. Built as a high-performance monorepo combining personal author identity, literary reflections, essays, and digital atelier.

---

## Workspace Architecture

This project is organized as an npm workspaces monorepo:

```text
hadeer-literary-platform/
├── apps/
│   ├── web/            # Next.js 15 App Router frontend (Arabic-first, RTL)
│   └── api/            # Express 5 REST API microservice & admin CLIs
├── packages/
│   ├── db/             # PostgreSQL 16+ pool, Drizzle schemas, migrations, maintenance CLI, audit helpers
│   └── types/          # Shared TypeScript type definitions (@hadeer/types)
├── docs/
│   └── architecture/   # Baseline & architecture clarification specifications
├── package.json        # Root workspace orchestration
├── tsconfig.base.json  # Shared strict TypeScript configuration
└── eslint.config.mjs   # Monorepo-wide ESLint 9 flat configuration
```

---

## Prerequisites

- **Node.js**: `v24.7.0` or higher (built-in `crypto.argon2` support required; enforced via `.npmrc`)
- **npm**: `v10.x` or higher (verified on `v11.x`)
- **PostgreSQL**: `16+`

---

## Installation

Install all workspace dependencies from the repository root:

```bash
npm install
```

---

## Environment Configuration

Copy the example environment file and configure local variables (never commit real passwords or keys):

```bash
cp .env.example .env
```

Key environment variables:

- `NODE_ENV`: Runtime mode (`development`, `test`, or `production`; required at API boot)
- `PORT`: API server port (default: `4000`)
- `CORS_ORIGIN`: Exact allowed frontend origin (`http://localhost:3000` locally; **must use `https://` when `NODE_ENV=production`**)
- `TRUST_PROXY`: Express `trust proxy` configuration (`false` by default, non-negative integer hop count `0..32`, or comma-separated IP/CIDR entries; `'true'` is rejected and production deployments must match their actual reverse-proxy topology)
- `DATABASE_URL`: PostgreSQL 16+ connection string using the least-privilege `app` runtime role
- `MIGRATION_DATABASE_URL`: PostgreSQL 16+ connection string using the `migrator` schema-owner role (used exclusively by Drizzle migrations and studio, never at runtime)
- `DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`: Optional runtime connection pool bounds in `@hadeer/db`
- `TOTP_ENCRYPTION_KEY`: Required 32-byte canonical Base64 AES-256-GCM encryption key for TOTP secrets
- `TOTP_ENCRYPTION_KEY_PREVIOUS`: Optional previous 32-byte canonical Base64 key used during zero-downtime key rotation (auto-re-encrypts secrets under `TOTP_ENCRYPTION_KEY` upon successful verification)
- `AUTH_PURGE_INTERVAL_MS`: Authentication retention purge scheduler interval in milliseconds (`21600000` [6 hours] default in development/production; `0` disables; defaults to `0` when `NODE_ENV=test` unless explicitly set)
- `AUDIT_VERIFY_INTERVAL_MS`: Periodic audit ledger hash-chain verification scheduler interval in milliseconds (`3600000` [1 hour] default in development/production; `0` disables; defaults to `0` when `NODE_ENV=test` unless explicitly set)
- `TEST_PG_ADMIN_URL`: Administrative PostgreSQL 16+ URL used **exclusively** by `npm run test:pg` against a dedicated disposable local test cluster (never point at a retained, shared, staging, or production database)
- `NEXT_PUBLIC_API_URL`: Backend API URL consumed by the web application

Generate `TOTP_ENCRYPTION_KEY` (and `TOTP_ENCRYPTION_KEY_PREVIOUS` when rotating) with:

```bash
openssl rand -base64 32
```

---

## Database Roles, Migrations & Runtime Schedulers

### PostgreSQL Role Separation (`D-01`)

- `migrator` (`LOGIN`, `NOINHERIT`): Owns schemas/tables and runs Drizzle migrations (`MIGRATION_DATABASE_URL`).
- `app` (`LOGIN`, `INHERIT`): Runtime role used by `apps/api` and CLIs (`DATABASE_URL`); holds least-privilege DML (`SELECT` on `audit_ledger`; no `DELETE` on `users`, governance tables, `user_sessions`, or `mfa_challenges`).
- `audit_writer` (`NOLOGIN`, `NOINHERIT`): Owns `SECURITY DEFINER` `public.audit_append(...)`.
- `auth_maintainer` (`NOLOGIN`, `NOINHERIT`): Owns `SECURITY DEFINER` `public.purge_expired_auth_records()`, holding minimal `USAGE` on `public` and `SELECT, DELETE` on `user_sessions`, `mfa_challenges`, and `auth_rate_limit_attempts` only (migrated in `0009_auth_retention.sql`).

### Migrations (`packages/db`)

```bash
# Apply Drizzle migrations (requires MIGRATION_DATABASE_URL)
npm run db:migrate --workspace=@hadeer/db

# Verify Drizzle schema/migration journal consistency (no DB connection required)
npm run db:check --workspace=@hadeer/db

# Generate migrations or open Drizzle Studio
npm run db:generate --workspace=@hadeer/db
npm run db:studio --workspace=@hadeer/db
```

### API Background Schedulers

When `apps/api` boots via `startServer()` (never on module import alone), two single-process unref'd interval schedulers start if their intervals are `> 0`, skip overlapping ticks, and clear their timers during graceful shutdown:

1. **Auth Retention Purge Scheduler** (`AUTH_PURGE_INTERVAL_MS`): Calls `purgeExpiredAuthRecords()` (`public.purge_expired_auth_records()` owned by `auth_maintainer`).
2. **Audit Verification Scheduler** (`AUDIT_VERIFY_INTERVAL_MS`, `AIR-04`): Calls `verifyAuditLedgerInternal()` (`public.audit_verify_chain()`), logging safe metrics on success and emitting `fatal`/`error` alerts on chain failure or error. *(External head-hash anchoring outside PostgreSQL remains **OPEN**; two `BoundedAsyncSemaphore` pre-production tuning items remain **deferred**.)*

---

## Operations & Administrative CLIs

Build workspaces before running production Node CLIs:

```bash
npm run build
```

### Initial Platform Owner Credential Provisioning (Two-Step Flow)

PostgreSQL SQL cannot compute Argon2id hashes directly, so initial Platform Owner / staff credential setup follows two strictly ordered steps:

1. Provision the singleton owner / staff record (`password_hash = NULL`) via `psql`:
   ```powershell
   & "C:\Program Files\PostgreSQL\16\bin\psql.exe" $env:MIGRATION_DATABASE_URL -v owner_email='replace-with-real-owner-email' -f packages/db/sql/bootstrap_platform_owner.sql
   ```
   ```bash
   # bash / POSIX
   psql "$MIGRATION_DATABASE_URL" -v owner_email='replace-with-real-owner-email' -f packages/db/sql/bootstrap_platform_owner.sql
   ```
2. Set the initial Argon2id password via `stdin` (rejects accounts that already have a `password_hash`; requires `--yes` to mutate):
   ```bash
   npm run admin:set-password -- --email replace-with-real-owner-email --yes
   ```
   *(Piped `stdin` and `--user-id <uuid>` are also supported; `--password` CLI flags are rejected.)*

### Emergency Break-Glass MFA & Password Reset (`admin:mfa-reset`)

Server-side host CLI only (zero HTTP route), connecting via `DATABASE_URL` (`app` role). Targets only eligible `ACTIVE` `STAFF` accounts (`READER`, `SUSPENDED`, `DEACTIVATED`, and `PENDING_VERIFICATION` accounts are rejected without altering or reactivating account status). Atomically hashes the new password from `stdin` with Argon2id, updates `users.password_hash`, disables TOTP (`totp_secret_encrypted`, `last_verified_step`, pending enrollment state), revokes all live sessions, and records `auth.breakglass.password_reset`, `auth.breakglass.totp_disabled`, and `auth.breakglass.sessions_revoked` in `audit_ledger`:

```bash
# Preview target and planned actions without writing (no --yes; exits 0 on valid preview)
npm run admin:mfa-reset -- --email staff@example.com

# Execute break-glass reset interactively (TTY echo suppressed) or from piped stdin
npm run admin:mfa-reset -- --email staff@example.com --yes
```

*(Development `tsx` equivalents `admin:set-password:dev` and `admin:mfa-reset:dev` are also available.)*

### Authentication Retention Purge CLI (`maintenance:purge`)

Executes compiled `packages/db/dist/maintenance.js` (no `devDependencies` / `tsx` required in production) using root `.env` (`override: false`) and `DATABASE_URL`:

```bash
npm run maintenance:purge
# Development variant via tsx:
npm run maintenance:purge:dev --workspace=@hadeer/db
```

---

## Development

Run both the web application and the API backend concurrently:

```bash
npm run dev
```

- **Web (Next.js)**: [http://localhost:3000](http://localhost:3000)
- **API (Express)**: [http://localhost:4000](http://localhost:4000)
- **API Health Check**: [http://localhost:4000/api/v1/health](http://localhost:4000/api/v1/health)

---

## Production Build

Build all packages and applications in the required dependency sequence (`@hadeer/types` -> `@hadeer/db` -> `@hadeer/api` -> `@hadeer/web`):

```bash
npm run build
```

---

## Quality & Verification Commands

```bash
# Type check all workspaces without emitting files
npm run typecheck

# Run non-DB unit and API HTTP tests across @hadeer/api and @hadeer/db
npm test

# Run live PostgreSQL 16+ integration tests (REQUIRES dedicated disposable TEST_PG_ADMIN_URL)
npm run test:pg

# Lint all files across workspaces with ESLint 9
npm run lint

# Format code across the repository
npm run format

# Verify formatting without modifying files
npm run format:check
```
