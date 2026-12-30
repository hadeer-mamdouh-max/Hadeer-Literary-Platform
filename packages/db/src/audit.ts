/**
 * @file packages/db/src/audit.ts
 * Database helpers, approved constants, AIR-09 payload sanitisation, and D-03 binary serialization utilities
 * for `public.audit_ledger`.
 *
 * Security boundaries (D-01 / D-03 / N-01 / AIR-04 / AIR-05 / AIR-09):
 *   - Runtime `app` role holds SELECT only on `audit_ledger` and appends
 *     exclusively via `public.audit_append(...)` (`VOLATILE SECURITY DEFINER`).
 *   - AIR-09 secret exclusion runs unconditionally inside `appendAuditEvent` before
 *     JSONB persistence and in-database SHA-256 hashing.
 */

import { createHash } from 'node:crypto';
import type { AuditLedger } from './schema/operations.js';

/**
 * Approved signed 64-bit integer advisory lock key for `audit_ledger`.
 *
 * Derivation (D-03):
 *   1. Compute SHA-256 over the exact UTF-8 bytes of `"audit_ledger"`.
 *   2. Take the first 8 digest bytes: `448cbc423041b264`.
 *   3. Interpret those 8 bytes as a big-endian signed 64-bit integer: `4939529883782066788`.
 */
export const AUDIT_LEDGER_ADVISORY_LOCK_KEY = 4939529883782066788n;

/**
 * First 8 bytes (hex) of `SHA-256('audit_ledger')` used to derive `AUDIT_LEDGER_ADVISORY_LOCK_KEY`.
 */
export const AUDIT_LEDGER_ADVISORY_LOCK_KEY_HEX = '448cbc423041b264';

/**
 * 64-zero hexadecimal anchor used as `previous_hash` for the first genesis ledger row.
 */
export const AUDIT_GENESIS_PREVIOUS_HASH = '0'.repeat(64);

export type AuditActorType =
  'PLATFORM_OWNER' | 'STAFF_USER' | 'READER_USER' | 'SYSTEM_INTERNAL' | 'PAYMENT_WEBHOOK';

export interface QueryExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    values?: unknown[]
  ): Promise<{ rows: TRow[] }>;
}

export interface AuditAppendInput {
  actorUserId: string | null;
  actorType: AuditActorType;
  action: string;
  entityType: string;
  entityId: string;
  /**
   * Caller-supplied JSONB payload snapshot.
   * Sanitised unconditionally for AIR-09 before PostgreSQL JSONB persistence and SHA-256 hashing.
   */
  payloadSnapshot?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Case-insensitive normalized sensitive field deny list for AIR-09.
 * Matching strips non-alphanumeric separators (supporting camelCase, snake_case, kebab-case)
 * and compares whole normalized field names so legitimate metadata like `tokenType` or `tokenCount`
 * is preserved untouched.
 */
export const AUDIT_DENIED_PAYLOAD_KEYS = new Set<string>([
  // Password fields and hashes
  'password',
  'newpassword',
  'currentpassword',
  'passwordhash',
  'passwd',
  'passphrase',
  // TOTP secrets and verification codes / enrollment secrets
  'totpsecret',
  'totpsecretencrypted',
  'pendingsecretencrypted',
  'secretbase32',
  'otpsecret',
  'totpcode',
  'otpcode',
  'mfacode',
  'provisioninguri',
  'manualentrykey',
  // Session, MFA challenge, auth, and cookie credentials
  'sessiontoken',
  'rawsessiontoken',
  'sessiontokenhash',
  'challengetoken',
  'mfachallengetoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'authorization',
  'cookie',
  'setcookie',
  // CSRF tokens
  'csrftoken',
  'csrftokenhash',
  'xcsrftoken',
  // Recovery and backup codes
  'recoverycode',
  'recoverycodes',
  'backupcode',
  'backupcodes',
  // Encryption and signing key material
  'encryptionkey',
  'totpencryptionkey',
  'totpencryptionkeyprevious',
  'privatekey',
  'signingkey',
  'apikey',
  'xapikey',
  'clientsecret',
  'jwtsecret',
  'masterkey',
  'appmasterkey',
  // Credit card credentials (Baseline AIR-09)
  'cardnumber',
  'creditcard',
  'creditcardnumber',
  'cvv',
  'cvc',
  'cardcvv',
  'cardcvc',
  // Exact standalone sensitive field identifiers (never used as substring patterns)
  'secret',
  'token',
]);

/**
 * Exact normalized keys that are legitimate non-secret audit metadata and must remain
 * intact even if their names end with a denied credential suffix (e.g., `tokenType`, `tokenCount`).
 */
export const AUDIT_SAFE_METADATA_ALLOWLIST = new Set<string>([
  'tokentype',
  'tokencount',
  'sessionid',
  'stage',
  'reason',
  'role',
  'entityid',
  'msg',
]);

/**
 * Normalized credential/secret suffixes caught dynamically across camelCase, snake_case, and
 * kebab-case when not explicitly allowlisted above (e.g., `userPassword`, `secretKey`, `apiSecret`).
 */
export const AUDIT_DENIED_PAYLOAD_SUFFIXES: readonly string[] = [
  'password',
  'passwordhash',
  'passwd',
  'passphrase',
  'secret',
  'secretkey',
  'token',
  'tokenhash',
  'apikey',
  'accesskey',
  'privatekey',
  'signingkey',
  'encryptionkey',
  'masterkey',
  'cookie',
  'credential',
  'credentials',
  'recoverycode',
  'recoverycodes',
  'backupcode',
  'backupcodes',
];

function normalizeAuditPayloadKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

export function isDeniedAuditPayloadKey(key: string): boolean {
  const normalized = normalizeAuditPayloadKey(key);
  if (AUDIT_DENIED_PAYLOAD_KEYS.has(normalized)) {
    return true;
  }
  if (AUDIT_SAFE_METADATA_ALLOWLIST.has(normalized)) {
    return false;
  }
  return AUDIT_DENIED_PAYLOAD_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function sanitizeAuditValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (seen.has(value)) {
    throw new TypeError('Circular reference detected in audit payloadSnapshot');
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const sanitizedItem = sanitizeAuditValue(item, seen);
        return sanitizedItem === undefined ? null : sanitizedItem;
      });
    }

    const source = value as Record<string, unknown>;
    const sanitizedObject: Record<string, unknown> = {};

    for (const [key, entryValue] of Object.entries(source)) {
      if (isDeniedAuditPayloadKey(key)) {
        continue;
      }

      if (entryValue === undefined || typeof entryValue === 'function' || typeof entryValue === 'symbol') {
        continue;
      }

      const sanitizedChild = sanitizeAuditValue(entryValue, seen);
      if (sanitizedChild !== undefined) {
        sanitizedObject[key] = sanitizedChild;
      }
    }

    return sanitizedObject;
  } finally {
    seen.delete(value);
  }
}

/**
 * Recursively creates a non-mutating copy of `payloadSnapshot` with all AIR-09 denied keys stripped
 * prior to JSON serialisation, PostgreSQL SHA-256 preimage hashing, and storage.
 */
export function sanitizeAuditPayload(
  payload: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }

  return sanitizeAuditValue(payload, new WeakSet<object>()) as Record<string, unknown>;
}

export interface AuditPreimageTextFields {
  previousHash: string;
  actorUserId: string | null;
  actorType: AuditActorType | string;
  action: string;
  entityType: string;
  entityId: string;
  /** Must be exact PostgreSQL `jsonb::text` textual representation. */
  payloadSnapshotText: string;
  /** Must be exact PostgreSQL `inet::text` textual representation or `null`. */
  ipAddressText: string | null;
  userAgent: string | null;
  /** Must match `to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`. */
  occurredAtUtcIsoMicros: string;
}

export interface AuditVerifyResult {
  isValid: boolean;
  checkedCount: bigint;
  firstSequence: bigint | null;
  lastSequence: bigint | null;
  headHash: string | null;
  brokenSequence: bigint | null;
  failureReason: string | null;
}

/**
 * Derives the signed 64-bit big-endian advisory lock key from UTF-8 `"audit_ledger"`.
 * Provided so tests can verify `AUDIT_LEDGER_ADVISORY_LOCK_KEY` matches the documented derivation.
 */
export function deriveAuditAdvisoryLockKey(): {
  firstEightBytesHex: string;
  signedInt64: bigint;
} {
  const digest = createHash('sha256').update(Buffer.from('audit_ledger', 'utf8')).digest();
  const firstEightBytes = digest.subarray(0, 8);
  return {
    firstEightBytesHex: firstEightBytes.toString('hex'),
    signedInt64: firstEightBytes.readBigInt64BE(0),
  };
}

/**
 * Encodes a single field according to the D-03 binary framing contract:
 *   - SQL NULL (`value === null`): `0x00 || 0x00000000`
 *   - Non-NULL string (`value !== null`): `0x01 || uint32be(utf8ByteLength) || utf8Bytes`
 */
export function encodeAuditField(value: string | null): Buffer {
  if (value === null) {
    return Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00]);
  }

  const utf8Bytes = Buffer.from(value, 'utf8');
  if (utf8Bytes.length > 0xffffffff) {
    throw new RangeError(`Audit field UTF-8 length exceeds uint32 max: ${utf8Bytes.length}`);
  }

  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(0x01, 0);
  header.writeUInt32BE(utf8Bytes.length, 1);
  return Buffer.concat([header, utf8Bytes]);
}

/**
 * Formats a JavaScript `Date` into `YYYY-MM-DD"T"HH24:MI:SS.US"Z"` (UTC with 6 microsecond digits).
 * Note: JS `Date` has millisecond resolution, so the trailing 3 microsecond digits are `'000'`.
 */
export function formatOccurredAtUtcMicros(date: Date): string {
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError('Invalid Date passed to formatOccurredAtUtcMicros');
  }
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  const seconds = String(date.getUTCSeconds()).padStart(2, '0');
  const millis = String(date.getUTCMilliseconds()).padStart(3, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${millis}000Z`;
}

/**
 * Constructs the exact D-03 10-field binary preimage from PostgreSQL-compatible textual representations.
 *
 * Field order (`sequence_number` excluded):
 *   1. previous_hash
 *   2. actor_user_id
 *   3. actor_type
 *   4. action
 *   5. entity_type
 *   6. entity_id
 *   7. payload_snapshot (`jsonb::text`)
 *   8. ip_address (`inet::text`)
 *   9. user_agent
 *  10. occurred_at (UTC microseconds)
 */
const HEX_64_LOWER_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC_MICROS_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function buildAuditPreimageBuffer(fields: AuditPreimageTextFields): Buffer {
  if (!HEX_64_LOWER_RE.test(fields.previousHash)) {
    throw new RangeError(
      'previousHash must be a 64-character lowercase hexadecimal string (including genesis zeros)'
    );
  }

  let canonicalActorUserId: string | null = null;
  if (fields.actorUserId !== null) {
    if (!UUID_RE.test(fields.actorUserId)) {
      throw new RangeError(`actorUserId must be a valid canonical UUID: ${fields.actorUserId}`);
    }
    // Match PostgreSQL `uuid::text` lowercase canonical textual output
    canonicalActorUserId = fields.actorUserId.toLowerCase();
  }

  if (!UTC_MICROS_ISO_RE.test(fields.occurredAtUtcIsoMicros)) {
    throw new RangeError(
      `occurredAtUtcIsoMicros must match YYYY-MM-DDTHH:mm:ss.SSSSSSZ: ${fields.occurredAtUtcIsoMicros}`
    );
  }

  // Free-text fields (actorType, action, entityType, entityId, userAgent) are passed verbatim
  // without trimming or normalization to preserve exact preimage fidelity with PostgreSQL.
  const ordered: Array<string | null> = [
    fields.previousHash,
    canonicalActorUserId,
    fields.actorType,
    fields.action,
    fields.entityType,
    fields.entityId,
    fields.payloadSnapshotText,
    fields.ipAddressText,
    fields.userAgent,
    fields.occurredAtUtcIsoMicros,
  ];

  return Buffer.concat(ordered.map((value) => encodeAuditField(value)));
}

/**
 * Computes lowercase 64-hex SHA-256 digest over the exact D-03 preimage buffer.
 */
export function computeAuditSha256Hex(preimage: Buffer): string {
  return createHash('sha256').update(preimage).digest('hex');
}

interface RawAuditRow extends Record<string, unknown> {
  sequence_number: string | number | bigint;
  occurred_at: Date;
  actor_user_id: string | null;
  actor_type: string;
  action: string;
  entity_type: string;
  entity_id: string;
  payload_snapshot: Record<string, unknown>;
  ip_address: string | null;
  user_agent: string | null;
  previous_hash: string;
  current_hash: string;
}

/**
 * Appends an immutable audit entry using PostgreSQL `public.audit_append(...)` (`VOLATILE SECURITY DEFINER`).
 * Must be executed inside a `READ COMMITTED` transaction (enforced at runtime by PostgreSQL).
 */
export async function appendAuditEvent(
  executor: QueryExecutor,
  input: AuditAppendInput
): Promise<AuditLedger> {
  const sanitizedPayload = sanitizeAuditPayload(input.payloadSnapshot);
  const serializedSanitizedPayload = JSON.stringify(sanitizedPayload);

  const result = await executor.query<RawAuditRow>(
    `SELECT * FROM public.audit_append(
      $1::uuid,
      $2::varchar(30),
      $3::varchar(100),
      $4::varchar(50),
      $5::varchar(128),
      $6::jsonb,
      $7::inet,
      $8::text
    )`,
    [
      input.actorUserId,
      input.actorType,
      input.action,
      input.entityType,
      input.entityId,
      serializedSanitizedPayload,
      input.ipAddress ?? null,
      input.userAgent ?? null,
    ]
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error('public.audit_append returned no row');
  }

  return {
    sequenceNumber: BigInt(row.sequence_number),
    occurredAt: row.occurred_at,
    actorUserId: row.actor_user_id,
    actorType: row.actor_type,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    payloadSnapshot: row.payload_snapshot,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    previousHash: row.previous_hash,
    currentHash: row.current_hash,
  };
}

interface RawVerifyRow extends Record<string, unknown> {
  is_valid: boolean;
  checked_count: string | number | bigint;
  first_sequence: string | number | bigint | null;
  last_sequence: string | number | bigint | null;
  head_hash: string | null;
  broken_sequence: string | number | bigint | null;
  failure_reason: string | null;
}

/**
 * Runs read-only internal hash-chain verification via `public.audit_verify_chain()`.
 *
 * Security limitation (AIR-04):
 *   Internal chain verification validates `previous_hash` links and recomputed SHA-256 digests
 *   across rows currently stored in `audit_ledger`, handling sequence gaps cleanly without
 *   modifying data. By itself, internal verification cannot detect an attacker who holds table-owner
 *   or superuser privileges and rewrites the entire ledger; full tamper detection depends on comparing
 *   `headHash` against an external head-hash anchor stored outside the audited database.
 */
export async function verifyAuditLedgerInternal(
  executor: QueryExecutor
): Promise<AuditVerifyResult> {
  const result = await executor.query<RawVerifyRow>('SELECT * FROM public.audit_verify_chain()');
  const row = result.rows[0];

  if (!row) {
    throw new Error('public.audit_verify_chain returned no row');
  }

  return {
    isValid: row.is_valid,
    checkedCount: BigInt(row.checked_count),
    firstSequence: row.first_sequence === null ? null : BigInt(row.first_sequence),
    lastSequence: row.last_sequence === null ? null : BigInt(row.last_sequence),
    headHash: row.head_hash,
    brokenSequence: row.broken_sequence === null ? null : BigInt(row.broken_sequence),
    failureReason: row.failure_reason,
  };
}
