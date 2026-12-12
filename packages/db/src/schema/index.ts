/**
 * @file packages/db/src/schema/index.ts
 * Database schema barrel and registry for Hadeer Mamdouh Literary Platform.
 * Phase 3 Batch 1: Identity, Governance, Job Queue & Audit Ledger tables.
 */

import {
  organizationMemberships,
  personLanguages,
  persons,
  platformOwner,
  roles,
  userRoles,
  users,
} from './identity.js';
import { auditLedger, jobQueue } from './operations.js';

export * from './identity.js';
export * from './operations.js';

export const schema = {
  users,
  platformOwner,
  roles,
  userRoles,
  persons,
  personLanguages,
  organizationMemberships,
  auditLedger,
  jobQueue,
};
