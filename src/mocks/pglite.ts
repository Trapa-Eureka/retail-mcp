/**
 * Test-only PGlite warehouse helper (TESTING.md §2).
 * Returns a fresh in-process Postgres instance per call with migrations/*.sql applied by the
 * shared runner from adapters/migrationRunner.ts (loadMigrations/runMigrations), guaranteeing
 * the same schema as production (Postgres) and the same runner behaviour (file name
 * validation, history table, checksum).
 * Migrations run once per test file; the migrated data directory is dumped and every call loads
 * it. Migrating each instance from scratch is several times slower, the suspected reason
 * multi-warehouse tests ran past testTimeout on slow CI runners.
 * tests/setup.ts closes every instance after each test to keep peak memory down (open instances
 * take hundreds of MB each, the suspected cause of CI runners being shut down). So create them
 * inside a test or beforeEach, never in beforeAll, and do not use it.concurrent with them (one
 * test's hook would close another's instance).
 * No network calls.
 */
import { PGlite } from "@electric-sql/pglite";
import {
  createPgliteExecutor,
  loadMigrations,
  runMigrations,
} from "../adapters/migrationRunner.js";

const openWarehouses = new Set<PGlite>();
let snapshot: ReturnType<PGlite["dumpDataDir"]> | undefined;

async function createSnapshot(): ReturnType<PGlite["dumpDataDir"]> {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  const migrations = await loadMigrations();
  await runMigrations(executor, migrations);
  const dump = await db.dumpDataDir("none");
  await db.close();
  return dump;
}

/**
 * A PGlite instance with no schema (migration tests). Tracked like createTestWarehouse() so
 * tests/setup.ts closes it too — tests should not call `new PGlite()` themselves.
 */
export function createEmptyTestDb(): PGlite {
  const db = new PGlite();
  openWarehouses.add(db);
  return db;
}

export async function createTestWarehouse(): Promise<PGlite> {
  // A failed snapshot is not cached, so one transient failure does not fail the rest of the file.
  snapshot ??= createSnapshot().catch((error: unknown) => {
    snapshot = undefined;
    throw error;
  });
  const db = new PGlite({ loadDataDir: await snapshot });
  await db.waitReady;
  openWarehouses.add(db);
  return db;
}

export async function closeTestWarehouses(): Promise<void> {
  const dbs = [...openWarehouses];
  openWarehouses.clear();
  await Promise.all(dbs.filter((db) => !db.closed).map((db) => db.close()));
}
