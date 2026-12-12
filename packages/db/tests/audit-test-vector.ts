import { AUDIT_GENESIS_PREVIOUS_HASH } from '../src/audit.js';

export interface AuditTestVector {
  readonly name: string;
  readonly previousHash: string;
  readonly actorUserId: string | null;
  readonly actorType: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly payloadSnapshotObject: Record<string, unknown>;
  readonly payloadSnapshotText: string;
  readonly ipAddressText: string | null;
  readonly userAgent: string | null;
  readonly occurredAtUtcIsoMicros: string;
  readonly expectedPreimageByteLength: number;
  readonly expectedPreimageHex: string;
  readonly expectedSha256Hex: string;
}

/**
 * Deterministic D-03 audit hash test vector #1:
 * - Genesis previous_hash ('0' x 64)
 * - SQL NULL actor_user_id (0x00 || 0x00000000) vs empty-string user_agent (0x01 || 0x00000000)
 * - Multibyte UTF-8 Arabic text in entity_id (19 characters, 23 UTF-8 bytes) and payload_snapshot
 * - PostgreSQL 16 jsonb::text formatting ('{"msg": "هدير"}')
 * - UTC timestamp with 6 microsecond digits
 */
export const VECTOR_GENESIS_ARABIC_EMPTY_UA: AuditTestVector = {
  name: 'genesis-null-vs-empty-arabic-utf8',
  previousHash: AUDIT_GENESIS_PREVIOUS_HASH,
  actorUserId: null,
  actorType: 'SYSTEM_INTERNAL',
  action: 'SYSTEM_BOOTSTRAP',
  entityType: 'audit_ledger',
  entityId: 'genesis-arabic-هدير',
  payloadSnapshotObject: { msg: 'هدير' },
  payloadSnapshotText: '{"msg": "هدير"}',
  ipAddressText: null,
  userAgent: '',
  occurredAtUtcIsoMicros: '2026-12-09T12:00:00.123456Z',
  expectedPreimageByteLength: 226,
  expectedPreimageHex:
    '010000004030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030' +
    '0000000000' +
    '010000000f53595354454d5f494e5445524e414c' +
    '010000001053595354454d5f424f4f545354524150' +
    '010000000c61756469745f6c6564676572' +
    '010000001767656e657369732d6172616269632dd987d8afd98ad8b1' +
    '01000000137b226d7367223a2022d987d8afd98ad8b1227d' +
    '0000000000' +
    '0100000000' +
    '010000001b323032362d31322d30395431323a30303a30302e3132333435365a',
  expectedSha256Hex: 'b0bdbbceba1ac61ef5f017c83fa5c084c4a3ec3a4f11d2afbf0835c48fef6037',
};

/**
 * Deterministic D-03 audit hash test vector #2:
 * - Chains directly onto Vector #1's digest
 * - Covers non-NULL lowercase UUID, STAFF_USER, IPv4 INET PostgreSQL text ('192.0.2.42/32'),
 *   and non-empty user_agent
 */
export const VECTOR_SECOND_UUID_INET: AuditTestVector = {
  name: 'chained-staff-uuid-inet',
  previousHash: VECTOR_GENESIS_ARABIC_EMPTY_UA.expectedSha256Hex,
  actorUserId: '11111111-2222-4333-8444-555555555555',
  actorType: 'STAFF_USER',
  action: 'ROLE_ASSIGNED',
  entityType: 'user_roles',
  entityId: '11111111-2222-4333-8444-555555555555',
  payloadSnapshotObject: { role: 'EDITOR' },
  payloadSnapshotText: '{"role": "EDITOR"}',
  ipAddressText: '192.0.2.42/32',
  userAgent: 'Mozilla/5.0 (HadeerTest)',
  occurredAtUtcIsoMicros: '2026-12-09T12:05:00.000001Z',
  expectedPreimageByteLength: 301,
  expectedPreimageHex:
    '010000004062306264626263656261316163363165663566303137633833666135633038346334613365633361346631316432616662663038333563343866656636303337' +
    '010000002431313131313131312d323232322d343333332d383434342d353535353535353535353535' +
    '010000000a53544146465f55534552' +
    '010000000d524f4c455f41535349474e4544' +
    '010000000a757365725f726f6c6573' +
    '010000002431313131313131312d323232322d343333332d383434342d353535353535353535353535' +
    '01000000127b22726f6c65223a2022454449544f52227d' +
    '010000000d3139322e302e322e34322f3332' +
    '01000000184d6f7a696c6c612f352e3020284861646565725465737429' +
    '010000001b323032362d31322d30395431323a30353a30302e3030303030315a',
  expectedSha256Hex: 'd22e6949ccb81cbfafb545e853dac39d4545e21f1913270e30a508d2a1071e87',
};

export const DETERMINISTIC_AUDIT_VECTORS: readonly AuditTestVector[] = [
  VECTOR_GENESIS_ARABIC_EMPTY_UA,
  VECTOR_SECOND_UUID_INET,
];
