import { describe, expect, it, vi } from 'vitest';
import {
  createSingleFlightPgCleanup,
  dropClusterRoles,
  runWithSetupCleanup,
} from './pg-cleanup.js';

describe('Fault-tolerant PostgreSQL test cleanup helper', () => {
  it('still drops managed roles and closes admin pool when dropping throwaway database rejects', async () => {
    const steps: string[] = [];
    let adminOpen = true;
    let testDbName: string | undefined = 'hadeer_audit_test_deadbeef';
    let rolesManaged = true;

    const cleanup = createSingleFlightPgCleanup({
      closeAppPool: async () => {
        steps.push('closeAppPool');
      },
      closeMigratorPool: async () => {
        steps.push('closeMigratorPool');
      },
      hasAdminPool: () => adminOpen,
      getTestDbName: () => testDbName,
      clearTestDbName: () => {
        testDbName = undefined;
      },
      areRolesManagedByRun: () => rolesManaged,
      clearRolesManagedByRun: () => {
        rolesManaged = false;
      },
      dropDatabase: async () => {
        steps.push('dropDatabase');
        throw new Error('DROP DATABASE failed for postgresql://postgres:secret-pw@localhost/db');
      },
      dropRoles: async () => {
        steps.push('dropRoles');
      },
      closeAdminPool: async () => {
        steps.push('closeAdminPool');
      },
      clearAdminPool: () => {
        adminOpen = false;
      },
    });

    await expect(cleanup()).rejects.toThrow('Cleanup encountered errors');
    expect(steps).toEqual([
      'closeAppPool',
      'closeMigratorPool',
      'dropDatabase',
      'dropRoles',
      'closeAdminPool',
    ]);
    expect(testDbName).toBeUndefined();
    expect(rolesManaged).toBe(false);
    expect(adminOpen).toBe(false);
  });

  it('never drops roles when rolesManagedByRun is false', async () => {
    let adminOpen = true;
    let testDbName: string | undefined = 'hadeer_audit_test_1234';
    const dropRoles = vi.fn(async () => {});
    const closeAdminPool = vi.fn(async () => {});

    const cleanup = createSingleFlightPgCleanup({
      hasAdminPool: () => adminOpen,
      getTestDbName: () => testDbName,
      clearTestDbName: () => {
        testDbName = undefined;
      },
      areRolesManagedByRun: () => false,
      clearRolesManagedByRun: () => {},
      dropDatabase: async () => {},
      dropRoles,
      closeAdminPool,
      clearAdminPool: () => {
        adminOpen = false;
      },
    });

    await cleanup();
    expect(dropRoles).not.toHaveBeenCalled();
    expect(closeAdminPool).toHaveBeenCalledTimes(1);
    expect(adminOpen).toBe(false);
  });

  it('shares a single execution across concurrent and repeated cleanup calls', async () => {
    let adminOpen = true;
    let rolesManaged = true;
    let testDbName: string | undefined = 'hadeer_audit_test_concurrent';

    const dropDatabase = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const dropRoles = vi.fn(async () => {});
    const closeAdminPool = vi.fn(async () => {});

    const cleanup = createSingleFlightPgCleanup({
      hasAdminPool: () => adminOpen,
      getTestDbName: () => testDbName,
      clearTestDbName: () => {
        testDbName = undefined;
      },
      areRolesManagedByRun: () => rolesManaged,
      clearRolesManagedByRun: () => {
        rolesManaged = false;
      },
      dropDatabase,
      dropRoles,
      closeAdminPool,
      clearAdminPool: () => {
        adminOpen = false;
      },
    });

    await Promise.all([cleanup(), cleanup()]);
    await cleanup();

    expect(dropDatabase).toHaveBeenCalledTimes(1);
    expect(dropRoles).toHaveBeenCalledTimes(1);
    expect(closeAdminPool).toHaveBeenCalledTimes(1);
  });

  it('continues attempting remaining role drops and surfaces all cleanup errors without masking setup failure', async () => {
    const queriedSql: string[] = [];
    const fakePool = {
      async query(sql: string) {
        queriedSql.push(sql);
        if (sql.includes('"app"')) {
          throw new Error('role "app" busy');
        }
      },
    };

    await expect(dropClusterRoles(fakePool)).rejects.toThrow('Failed to drop cluster role "app"');
    expect(queriedSql).toEqual([
      'DROP ROLE IF EXISTS "app"',
      'DROP ROLE IF EXISTS "migrator"',
      'DROP ROLE IF EXISTS "audit_writer"',
      'DROP ROLE IF EXISTS "auth_maintainer"',
    ]);

    let adminOpen = true;
    let rolesManaged = true;
    const cleanup = createSingleFlightPgCleanup({
      hasAdminPool: () => adminOpen,
      getTestDbName: () => undefined,
      clearTestDbName: () => {},
      areRolesManagedByRun: () => rolesManaged,
      clearRolesManagedByRun: () => {
        rolesManaged = false;
      },
      dropDatabase: async () => {},
      dropRoles: async () => {
        await dropClusterRoles(fakePool);
      },
      closeAdminPool: async () => {},
      clearAdminPool: () => {
        adminOpen = false;
      },
    });

    let caught: unknown;
    try {
      await runWithSetupCleanup(async () => {
        throw new Error(
          'bootstrap failed on postgresql://migrator:super-secret-pass@127.0.0.1:5432/test'
        );
      }, cleanup);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const agg = caught as AggregateError;
    expect(agg.message).toContain('bootstrap failed on postgresql://[REDACTED]');
    expect(agg.message).toContain('additionally during cleanup');
    expect(agg.message).toContain('Failed to drop cluster role "app"');
    expect(agg.message).not.toContain('super-secret-pass');
    expect(agg.errors).toHaveLength(2);
  });
});
