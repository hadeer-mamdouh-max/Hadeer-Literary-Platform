/**
 * @file packages/types/src/auth.ts
 * Static authorization capability registry and role-to-capability mappings.
 * Strictly aligned with docs/architecture/CONSOLIDATED_ARCHITECTURE_BASELINE.md (§6.1, §6.2, ADR-07, ADR-08).
 */

/**
 * Finite static capability registry defined in Baseline §6.1.
 */
export const CAPABILITIES = [
  'works:create',
  'works:edit',
  'works:publish',
  'expressions:manage',
  'editions:manage',
  'rights:manage',
  'persons:create',
  'persons:edit',
  'staff:view_directory',
  'staff:manage_memberships',
  'users:view',
  'users:assign_roles',
  'audit:view_ledger',
  'analytics:view_aggregated',
  'owner:transfer_ownership',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/*
 * PlatformRole vs. PlatformOwner:
 * `PlatformRole` represents strictly the six static role IDs stored in the `roles` table.
 * `PlatformOwner` is NOT a `PlatformRole` member; it is a sovereign ownership attribute
 * represented by the singleton `platform_owner` row (`CHECK (id = TRUE)`).
 * Evidence: Baseline §6.2 (line 997) lists `PlatformOwner` in the role-to-capability matrix,
 * ADR-07 (line 58) establishes the singleton table replacing the mutable Super Admin role,
 * and `user_roles.role_id` has a foreign key referencing `roles(id)`, preventing `PlatformOwner`
 * from being stored as a `user_roles` role without an entry in `roles`.
 */
export type PlatformRole =
  'ADMIN' | 'EDITOR' | 'DATA_ANALYST' | 'PROOFREADER' | 'CONTRIBUTING_AUTHOR' | 'READER';

/*
 * Wildcard expansion:
 * Baseline §6.2 uses `works:*` and `persons:*` shorthand in the EDITOR mapping, whereas §6.1
 * defines a finite capability registry containing no wildcard strings. Evaluated against §6.1:
 * - `works:*` expands exhaustively to `works:create`, `works:edit`, and `works:publish`.
 * - `persons:*` expands exhaustively to `persons:create` and `persons:edit`.
 */

/*
 * Editorial scope note:
 * The Baseline §6.2 qualifiers `scoped to assigned expressions` (PROOFREADER) and
 * `scoped to own expressions` (CONTRIBUTING_AUTHOR) are resource-scope restrictions, not
 * capability identifiers, and are intentionally omitted from `ROLE_CAPABILITIES`. Editorial
 * scope is enforced in the execution layer; this comment is documentation only, not a
 * security mechanism.
 */
export const ROLE_CAPABILITIES: Record<PlatformRole, readonly Capability[]> = {
  ADMIN: [
    'works:create',
    'works:edit',
    'works:publish',
    'expressions:manage',
    'editions:manage',
    'rights:manage',
    'persons:create',
    'persons:edit',
    'staff:view_directory',
    'staff:manage_memberships',
    'users:view',
    'users:assign_roles',
    'audit:view_ledger',
    'analytics:view_aggregated',
  ] as const,
  EDITOR: [
    'works:create',
    'works:edit',
    'works:publish',
    'expressions:manage',
    'editions:manage',
    'persons:create',
    'persons:edit',
    'staff:view_directory',
  ] as const,
  DATA_ANALYST: ['analytics:view_aggregated', 'audit:view_ledger', 'staff:view_directory'] as const,
  PROOFREADER: ['expressions:manage', 'staff:view_directory'] as const,
  CONTRIBUTING_AUTHOR: ['works:create', 'expressions:manage'] as const,
  READER: [] as const,
};

/**
 * Unconditional sovereign capabilities granted to the singleton Platform Owner (Baseline §6.2, ADR-07).
 */
export const PLATFORM_OWNER_CAPABILITIES: readonly Capability[] = CAPABILITIES;

/**
 * Authoritative Authentication audit event registry (Batch C D1 + Phase 4 p4_3).
 */
export const AUTH_AUDIT_EVENTS = {
  LOGIN_SUCCEEDED: 'auth.login.succeeded',
  LOGIN_FAILED: 'auth.login.failed',
  TOTP_ENABLED: 'auth.totp.enabled',
  TOTP_DISABLED: 'auth.totp.disabled',
  SESSION_REVOKED: 'auth.session.revoked',
  BREAKGLASS_PASSWORD_RESET: 'auth.breakglass.password_reset',
  BREAKGLASS_TOTP_DISABLED: 'auth.breakglass.totp_disabled',
  BREAKGLASS_SESSIONS_REVOKED: 'auth.breakglass.sessions_revoked',
} as const;

export type AuthAuditEvent = (typeof AUTH_AUDIT_EVENTS)[keyof typeof AUTH_AUDIT_EVENTS];

export type AuthenticationLevel = 'password' | 'mfa';

export interface AuthenticatedPrincipal {
  readonly userId: string;
  readonly sessionId: string;
  readonly roles: readonly PlatformRole[];
  readonly personId: string | null;
  readonly authenticatedAt: string;
  readonly authenticationLevel: AuthenticationLevel;
}

const ZOD_PRACTICAL_EMAIL_RE =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

/**
 * Pure email normalization helper (Batch C D6):
 * trims outer whitespace, lowercases, validates format without provider-specific transforms.
 */
export function normalizeEmail(input: string): string {
  const normalized = input.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > 255 ||
    !ZOD_PRACTICAL_EMAIL_RE.test(normalized)
  ) {
    throw new Error('Invalid email address.');
  }
  return normalized;
}

export interface AuthSessionResponse {
  authenticated: true;
  principal: AuthenticatedPrincipal;
  capabilities: readonly Capability[];
  csrfToken: string;
  totpEnabled: boolean;
}

export type AuthLoginResponse =
  | {
      status: 'AUTHENTICATED';
      principal: AuthenticatedPrincipal;
      capabilities: readonly Capability[];
      csrfToken: string;
      totpEnabled: boolean;
    }
  | {
      status: 'MFA_REQUIRED';
      expiresAt: string;
      csrfToken: string;
    };

export interface AuthTotpEnrollResponse {
  status: 'PENDING_VERIFICATION';
  expiresAt: string;
  provisioningUri: string;
  manualEntryKey: string;
}

export interface AuthTotpStatusResponse {
  totpEnabled: boolean;
}

export interface AuthStatusResponse {
  status: 'ok';
}
