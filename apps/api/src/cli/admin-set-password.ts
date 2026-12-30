/**
 * @file apps/api/src/cli/admin-set-password.ts
 * Server-side CLI for Step 2 of initial credential provisioning after SQL bootstrap.
 */

import { runAdminCredentialCliMain } from './admin-credential-cli.js';

if (typeof require !== 'undefined' && require.main === module) {
  void runAdminCredentialCliMain('set-password');
}
