/**
 * Test-only PGlite warehouse helper (TESTING.md §2).
 * Returns a fresh in-process Postgres instance per call with migrations/*.sql applied by the
 * shared runner from adapters/migrationRunner.ts (loadMigrations/runMigrations), guaranteeing
 * the same schema as production (Postgres) and the same runner behaviour (file name
 * validation, history table, checksum).
 * Migrations run once per test file on a template that is never handed out; each call gets a
 * clone of it. Starting a new PGlite every time is several times slower than cloning, and on
 * slow CI runners that pushed multi-warehouse tests past testTimeout.
 * No network calls.
 */
import { PGlite } from "@electric-sql/pglite";
import {
  createPgliteExecutor,
  loadMigrations,
  runMigrations,
} from "../adapters/migrationRunner.js";

let template: Promise<PGlite> | undefined;

async function createTemplate(): Promise<PGlite> {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  const migrations = await loadMigrations();
  await runMigrations(executor, migrations);
  return db;
}

export async function createTestWarehouse(): Promise<PGlite> {
  template ??= createTemplate();
  return (await (await template).clone()) as PGlite;
}
