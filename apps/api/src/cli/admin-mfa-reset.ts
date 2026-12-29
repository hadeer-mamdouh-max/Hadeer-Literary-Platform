/**
 * @file apps/api/src/cli/admin-mfa-reset.ts
 * Host-only break-glass owner/staff recovery CLI (Phase 4 p4_3).
 */

import { runAdminCredentialCliMain } from './admin-credential-cli.js';

if (typeof require !== 'undefined' && require.main === module) {
  void runAdminCredentialCliMain('mfa-reset');
}
