/**
 * @file apps/api/src/cli/admin-credential-cli.ts
 * Shared server-side CLI logic for:
 *   - `admin:mfa-reset` (Phase 4 p4_3 emergency break-glass recovery)
 *   - `admin:set-password` (two-step initial credential provisioning after SQL bootstrap)
 *
 * Security invariants:
 *   - Connects strictly as runtime `app` role via `DATABASE_URL` (no HTTP surface, no superuser).
 *   - Requires explicit `--email` or `--user-id` target (rejects missing/conflicting/ambiguous flags).
 *   - Reads plaintext passwords strictly from `stdin` (TTY echo suppressed or piped `stdin`);
 *     rejects `--password` CLI flags and never logs or persists plaintext secrets.
 *   - Requires `--yes` before executing any database mutation.
 */

import * as os from 'node:os';
import { appendAuditEvent, closeDb, getPool } from '@hadeer/db';
import { AUTH_AUDIT_EVENTS, normalizeEmail } from '@hadeer/types';
import { assertArgon2Supported, loadEnv, validateDatabaseUrl } from '../config/env.js';
import {
  consumePendingMfaChallengesForUser,
  disableTotpForUser,
  findAuthUserByEmail,
  findAuthUserById,
  lockAuthUserById,
  revokeAllActiveUserSessions,
  updateUserPasswordHash,
  type AuthUserRow,
} from '../repositories/auth.repository.js';
import { hashPassword, validatePasswordPolicy } from '../security/password.js';
import { withTransaction } from '../transaction.js';

export type AdminCredentialCliMode = 'mfa-reset' | 'set-password';

export type AdminTargetSelector =
  | { readonly by: 'email'; readonly email: string }
  | { readonly by: 'userId'; readonly userId: string };

export interface ParsedAdminCliArgs {
  readonly target: AdminTargetSelector;
  readonly yes: boolean;
}

export interface AdminCliIo {
  readonly stdin: NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
  };
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseAdminCliArgs(argv: readonly string[]): ParsedAdminCliArgs {
  let emailRaw: string | undefined;
  let userIdRaw: string | undefined;
  let yes = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;

    if (token === '--') {
      throw new Error('Unexpected "--" separator; pass only supported flags.');
    }

    if (token === '--yes') {
      yes = true;
      continue;
    }

    if (token === '--password' || token.startsWith('--password=')) {
      throw new Error(
        'Passing plaintext passwords via "--password" flag is forbidden; pipe or enter via stdin.'
      );
    }

    if (token === '--email' || token.startsWith('--email=')) {
      if (emailRaw !== undefined) {
        throw new Error('Ambiguous target: duplicate "--email" flag.');
      }
      if (token === '--email') {
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
          throw new Error('Flag "--email" requires an email address value.');
        }
        emailRaw = next;
        i += 1;
      } else {
        emailRaw = token.slice('--email='.length);
      }
      continue;
    }

    if (token === '--user-id' || token.startsWith('--user-id=')) {
      if (userIdRaw !== undefined) {
        throw new Error('Ambiguous target: duplicate "--user-id" flag.');
      }
      if (token === '--user-id') {
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
          throw new Error('Flag "--user-id" requires a UUID value.');
        }
        userIdRaw = next;
        i += 1;
      } else {
        userIdRaw = token.slice('--user-id='.length);
      }
      continue;
    }

    throw new Error(`Unsupported CLI argument or flag: "${token}".`);
  }

  if (emailRaw !== undefined && userIdRaw !== undefined) {
    throw new Error('Conflicting target flags: specify either "--email" or "--user-id", not both.');
  }

  if (emailRaw !== undefined) {
    let normalized: string;
    try {
      normalized = normalizeEmail(emailRaw);
    } catch {
      throw new Error('Invalid "--email" target value.');
    }
    return {
      target: { by: 'email', email: normalized },
      yes,
    };
  }

  if (userIdRaw !== undefined) {
    const trimmedId = userIdRaw.trim().toLowerCase();
    if (!UUID_RE.test(trimmedId)) {
      throw new Error('Invalid "--user-id" target: expected a canonical UUID.');
    }
    return {
      target: { by: 'userId', userId: trimmedId },
      yes,
    };
  }

  throw new Error('Missing target flag: specify "--email <email>" or "--user-id <uuid>".');
}

/**
 * Reads a password from `stdin`, suppressing echo when attached to an interactive TTY
 * and accepting piped input when non-interactive.
 */
export async function readPasswordFromStdin(
  stdin: AdminCliIo['stdin'],
  stderr: AdminCliIo['stderr'],
  promptLabel: string = 'Enter password: '
): Promise<string> {
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw.replace(/\r?\n$/, '');
  }

  return await new Promise<string>((resolve, reject) => {
    const chars: string[] = [];
    const hadRawMode = typeof stdin.setRawMode === 'function';
    if (hadRawMode) {
      stdin.setRawMode!(true);
    }
    stdin.resume?.();
    stderr.write(promptLabel);

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onError);
      if (hadRawMode) {
        stdin.setRawMode!(false);
      }
      stdin.pause?.();
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onEnd = () => {
      cleanup();
      stderr.write('\n');
      resolve(chars.join(''));
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          stderr.write('\n');
          reject(new Error('Password input cancelled by operator.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(chars.join(''));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          chars.pop();
          continue;
        }
        chars.push(ch);
      }
    };

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
  });
}

function validateTargetEligibility(user: AuthUserRow | null, mode: AdminCredentialCliMode): AuthUserRow {
  if (!user) {
    throw new Error('Target user does not exist.');
  }

  if (user.userType !== 'STAFF') {
    throw new Error('Target user must have user_type = "STAFF" (READER accounts are not eligible).');
  }

  if (user.accountStatus !== 'ACTIVE') {
    throw new Error(
      `Target staff account is not ACTIVE (current account_status = "${user.accountStatus}").`
    );
  }

  if (mode === 'set-password' && user.passwordHash !== null) {
    throw new Error(
      'Target staff account already has an initialized password_hash. Use "admin:mfa-reset" for emergency credential recovery.'
    );
  }

  return user;
}

function formatPlannedActions(mode: AdminCredentialCliMode, user: AuthUserRow): string {
  const header = [
    `[admin:${mode}] Target user:`,
    `  user_id: ${user.id}`,
    `  email: ${user.email}`,
    `  user_type: ${user.userType}`,
    `  account_status: ${user.accountStatus}`,
    `  is_platform_owner: ${String(user.isPlatformOwner)}`,
    `  roles: ${user.roles.length > 0 ? user.roles.join(', ') : '(none)'}`,
    `[admin:${mode}] Planned actions:`,
  ];

  if (mode === 'mfa-reset') {
    return [
      ...header,
      '  1. Hash new password via Argon2id and update users.password_hash',
      '  2. Disable TOTP and clear totp_secret_encrypted, last_verified_step, and pending enrollment state',
      '  3. Revoke all active sessions (and consume unconsumed MFA challenges)',
      '  4. Append auth.breakglass.password_reset, auth.breakglass.totp_disabled, and auth.breakglass.sessions_revoked audit events atomically',
    ].join('\n');
  }

  return [
    ...header,
    '  1. Hash initial password via Argon2id and set users.password_hash (requires unset password_hash)',
    '  2. Append initial credential audit event atomically',
  ].join('\n');
}

export interface AdminCredentialCliResult {
  readonly executed: boolean;
  readonly userId: string;
  readonly email: string;
  readonly revokedSessionCount: number;
}

export interface BreakglassOperatorMetadata {
  readonly operatorUsername: string;
  readonly operatorHostname: string;
  readonly executedAt: string;
}

const MAX_OPERATOR_METADATA_LENGTH = 128;

function sanitizeOperatorMetadataValue(raw: string | undefined | null): string {
  if (typeof raw !== 'string') {
    return 'unknown';
  }
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      cleaned += raw[i];
    }
  }
  const trimmed = cleaned.trim().slice(0, MAX_OPERATOR_METADATA_LENGTH);
  return trimmed.length > 0 ? trimmed : 'unknown';
}

export function resolveBreakglassOperatorMetadata(options?: {
  userInfo?: () => { username: string };
  hostname?: () => string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): BreakglassOperatorMetadata {
  const env = options?.env ?? process.env;
  let rawUsername: string | undefined;
  try {
    rawUsername = (options?.userInfo ?? os.userInfo)().username;
  } catch {
    rawUsername = undefined;
  }
  if (!rawUsername || sanitizeOperatorMetadataValue(rawUsername) === 'unknown') {
    rawUsername = env.USER ?? env.USERNAME ?? 'unknown';
  }

  let rawHostname: string | undefined;
  try {
    rawHostname = (options?.hostname ?? os.hostname)();
  } catch {
    rawHostname = undefined;
  }

  return {
    operatorUsername: sanitizeOperatorMetadataValue(rawUsername),
    operatorHostname: sanitizeOperatorMetadataValue(rawHostname),
    executedAt: (options?.now ?? (() => new Date()))().toISOString(),
  };
}

export async function runAdminCredentialCli(
  mode: AdminCredentialCliMode,
  argv: readonly string[],
  io: AdminCliIo = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  }
): Promise<AdminCredentialCliResult> {
  loadEnv();
  assertArgon2Supported();
  validateDatabaseUrl(process.env.DATABASE_URL);

  const parsed = parseAdminCliArgs(argv);
  const pool = getPool();

  const initialUser =
    parsed.target.by === 'email'
      ? await findAuthUserByEmail(pool, parsed.target.email)
      : await findAuthUserById(pool, parsed.target.userId);

  const eligibleUser = validateTargetEligibility(initialUser, mode);
  io.stdout.write(`${formatPlannedActions(mode, eligibleUser)}\n`);

  if (!parsed.yes) {
    io.stderr.write(
      `[admin:${mode}] Confirmation required: pass --yes to apply these changes. Zero database writes were performed.\n`
    );
    return {
      executed: false,
      userId: eligibleUser.id,
      email: eligibleUser.email,
      revokedSessionCount: 0,
    };
  }

  const plaintextPassword = await readPasswordFromStdin(
    io.stdin,
    io.stderr,
    `Enter new password for ${eligibleUser.email}: `
  );
  validatePasswordPolicy(plaintextPassword);

  // Compute Argon2id outside DB transaction/locks (consistent with runtime authentication engine).
  const passwordHash = await hashPassword(plaintextPassword);

  let revokedSessionCount = 0;

  await withTransaction(async (tx) => {
    const lockedUser = validateTargetEligibility(await lockAuthUserById(tx, eligibleUser.id), mode);

    if (mode === 'mfa-reset') {
      const operatorMetadata = resolveBreakglassOperatorMetadata();
      await updateUserPasswordHash(tx, lockedUser.id, passwordHash);
      await disableTotpForUser(tx, lockedUser.id);
      const revokedSessionIds = await revokeAllActiveUserSessions(tx, lockedUser.id);
      revokedSessionCount = revokedSessionIds.length;
      await consumePendingMfaChallengesForUser(tx, lockedUser.id);

      await appendAuditEvent(tx, {
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: AUTH_AUDIT_EVENTS.BREAKGLASS_PASSWORD_RESET,
        entityType: 'user',
        entityId: lockedUser.id,
        payloadSnapshot: {
          reason: 'breakglass_cli',
          isPlatformOwner: lockedUser.isPlatformOwner,
          ...operatorMetadata,
        },
      });

      await appendAuditEvent(tx, {
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: AUTH_AUDIT_EVENTS.BREAKGLASS_TOTP_DISABLED,
        entityType: 'user',
        entityId: lockedUser.id,
        payloadSnapshot: {
          reason: 'breakglass_cli',
          method: 'totp',
          ...operatorMetadata,
        },
      });

      await appendAuditEvent(tx, {
        actorUserId: null,
        actorType: 'SYSTEM_INTERNAL',
        action: AUTH_AUDIT_EVENTS.BREAKGLASS_SESSIONS_REVOKED,
        entityType: 'user',
        entityId: lockedUser.id,
        payloadSnapshot: {
          reason: 'breakglass_cli',
          revokedSessionCount,
          ...operatorMetadata,
        },
      });
      return;
    }

    await updateUserPasswordHash(tx, lockedUser.id, passwordHash);
    await appendAuditEvent(tx, {
      actorUserId: null,
      actorType: 'SYSTEM_INTERNAL',
      action: 'auth.admin.initial_password_set',
      entityType: 'user',
      entityId: lockedUser.id,
      payloadSnapshot: {
        reason: 'bootstrap_initial_password',
        isPlatformOwner: lockedUser.isPlatformOwner,
      },
    });
  });

  io.stdout.write(
    `[admin:${mode}] Completed cleanly for user_id=${eligibleUser.id} (revokedSessions=${revokedSessionCount}).\n`
  );

  return {
    executed: true,
    userId: eligibleUser.id,
    email: eligibleUser.email,
    revokedSessionCount,
  };
}

export async function runAdminCredentialCliMain(mode: AdminCredentialCliMode): Promise<void> {
  try {
    await runAdminCredentialCli(mode, process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected failure';
    const sanitized = message
      .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
      .replace(/\b(password|secret|token)=([^\s,;]+)/gi, '$1=[REDACTED]');
    process.stderr.write(`[admin:${mode}] failed: ${sanitized}\n`);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}
