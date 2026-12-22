/**
 * @file apps/api/src/auth/capabilities.ts
 * Resolves static server-side authorization capabilities from roles and Platform Owner status.
 */

import {
  PLATFORM_OWNER_CAPABILITIES,
  ROLE_CAPABILITIES,
  type Capability,
  type PlatformRole,
} from '@hadeer/types';

export function resolveCapabilitiesForRoles(
  roles: readonly PlatformRole[],
  isPlatformOwner: boolean
): readonly Capability[] {
  if (isPlatformOwner) {
    return PLATFORM_OWNER_CAPABILITIES;
  }

  const resolved = new Set<Capability>();
  for (const role of roles) {
    const caps = ROLE_CAPABILITIES[role];
    if (caps) {
      for (const cap of caps) {
        resolved.add(cap);
      }
    }
  }

  return Array.from(resolved);
}
