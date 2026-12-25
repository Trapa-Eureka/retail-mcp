/**
 * Test-only PGlite warehouse helper (TESTING.md §2).
 * Returns a fresh in-process Postgres instance per call with migrations/*.sql applied by the
 * shared runner from adapters/migrationRunner.ts (loadMigrations/runMigrations), guaranteeing
 * the same schema as production (Postgres) and the same runner behaviour (file name
 * validation, history table, checksum).
 * Migrations run once per test file; the migrated data directory is dumped and every call loads
 * it. Migrating each instance from scratch is several times slower, which pushed multi-warehouse
 * tests past testTimeout on slow CI runners.
 * tests/setup.ts closes every instance after each test to keep peak memory down (open instances
 * take hundreds of MB each, the suspected cause of CI runners being shut down). So create them
 * inside a test or beforeEach, never in beforeAll.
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

export async function createTestWarehouse(): Promise<PGlite> {
  snapshot ??= createSnapshot();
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
