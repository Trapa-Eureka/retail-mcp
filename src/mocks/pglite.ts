/**
 * Test-only PGlite warehouse helper (TESTING.md §2).
 * Returns a fresh in-process Postgres instance per call with migrations/*.sql applied by the
 * shared runner from adapters/migrationRunner.ts (loadMigrations/runMigrations), guaranteeing
 * the same schema as production (Postgres) and the same runner behaviour (file name
 * validation, history table, checksum).
 * Migrations run once per test run: tests/globalSetup.ts writes the migrated data directory to a
 * file, tests/setup.ts passes its path on, and every call loads it. Creating a database from scratch
 * is several times slower; done once per test file, it counted towards the time limit of the first
 * test of each file, and one of those ran past it on a slow macOS CI runner.
 * tests/setup.ts closes every instance after each test to keep peak memory down (open instances
 * take hundreds of MB each, the suspected cause of CI runners being shut down). So create them
 * inside a test or beforeEach, never in beforeAll, and do not use it.concurrent with them (one
 * test's hook would close another's instance).
 * No network calls.
 */
import { readFile, writeFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import {
  createPgliteExecutor,
  loadMigrations,
  runMigrations,
} from "../adapters/migrationRunner.js";

const openWarehouses = new Set<PGlite>();
let snapshotPath: string | undefined;
let snapshot: Promise<Blob> | undefined;

/** Migrates a new database and writes its data directory to `path` (tests/globalSetup.ts). */
export async function writeWarehouseSnapshot(path: string): Promise<void> {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  const migrations = await loadMigrations();
  await runMigrations(executor, migrations);
  const dump = await db.dumpDataDir("none");
  await db.close();
  await writeFile(path, Buffer.from(await dump.arrayBuffer()));
}

/** Sets the file that createTestWarehouse() loads (tests/setup.ts). */
export function useWarehouseSnapshot(path: string): void {
  snapshotPath = path;
  snapshot = undefined;
}

async function readSnapshot(): Promise<Blob> {
  // No fallback to migrating here: it would hide that the shared snapshot is no longer wired up.
  if (snapshotPath === undefined) {
    throw new Error(
      "The migrated PGlite snapshot is not set. Run the tests with vitest.config.ts, whose globalSetup (tests/globalSetup.ts) and setupFiles (tests/setup.ts) create and register it.",
    );
  }
  return new Blob([await readFile(snapshotPath)]);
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
  snapshot ??= readSnapshot().catch((error: unknown) => {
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
