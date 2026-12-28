import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { writeWarehouseSnapshot } from "../src/mocks/pglite.js";

declare module "vitest" {
  export interface ProvidedContext {
    warehouseSnapshotPath: string;
  }
}

/** Creates the migrated database once, before any test and outside every test's time limit. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), "retail-mcp-test-db-"));
  const removeDir = (): Promise<void> => rm(dir, { recursive: true, force: true });
  const path = join(dir, "warehouse.tar");
  try {
    await writeWarehouseSnapshot(path);
  } catch (error) {
    await removeDir();
    throw error;
  }
  project.provide("warehouseSnapshotPath", path);
  // Watch mode: a rerun may be caused by a changed migration. Vitest does not catch an error thrown
  // here and would exit, so a half-edited migration removes the old snapshot instead: the tests fail
  // rather than pass on the previous schema, and the next save recovers.
  project.onTestsRerun(async () => {
    try {
      await writeWarehouseSnapshot(path);
    } catch (error) {
      await rm(path, { force: true });
      console.error("Could not migrate the test database. Fix the migration and save it.", error);
    }
  });
  return removeDir;
}
