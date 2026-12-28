import { describe, expect, it, vi } from "vitest";
import {
  closeTestWarehouses,
  createEmptyTestDb,
  createTestWarehouse,
} from "../src/mocks/pglite.js";

const fileLoadedAt = Date.now();

describe("createTestWarehouse", () => {
  // Migrating once per file counted towards the first test's time limit, which it passed in CI.
  it("loads the database migrated once for the whole run, not one migrated by this file", async () => {
    const db = await createTestWarehouse();
    const { rows } = await db.query<{ last: Date }>(
      "select max(applied_at) as last from schema_migrations",
    );
    expect(rows[0]?.last.getTime()).toBeLessThan(fileLoadedAt);
  });

  it("fails with the fix instead of migrating when the shared snapshot is not wired up", async () => {
    vi.resetModules();
    const fresh = await import("../src/mocks/pglite.js");
    await expect(fresh.createTestWarehouse()).rejects.toThrow(/tests\/globalSetup\.ts/);
  });

  it("returns a fresh PGlite instance with the schema applied", async () => {
    const db = await createTestWarehouse();
    const { rows } = await db.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    const tableNames = rows.map((r) => r.table_name);
    expect(tableNames).toContain("stores");
    expect(tableNames).toContain("sales_lines");
    expect(tableNames).toContain("agent_send_log");
  });

  it("does not leak rows between instances, including ones created concurrently", async () => {
    const [first, second] = await Promise.all([createTestWarehouse(), createTestWarehouse()]);
    await first.exec("insert into stores (id, name) values ('s1', 'Main Store')");
    const third = await createTestWarehouse();

    for (const db of [second, third]) {
      const { rows } = await db.query("select id from stores");
      expect(rows).toEqual([]);
    }
  });

  it("closes every instance it handed out, even when one is already closed", async () => {
    const [first, second] = await Promise.all([createTestWarehouse(), createTestWarehouse()]);
    await first.close();

    await closeTestWarehouses();

    expect(second.closed).toBe(true);
  });

  it("also closes schema-less instances, including one that was never queried", async () => {
    const db = createEmptyTestDb();

    await closeTestWarehouses();

    expect(db.closed).toBe(true);
  });

  // The next two tests run in order: the second one fails if tests/setup.ts is no longer wired up.
  let handedOutByPreviousTest: Awaited<ReturnType<typeof createTestWarehouse>> | undefined;

  it("hands out an instance that stays open during its test", async () => {
    handedOutByPreviousTest = await createTestWarehouse();
    expect(handedOutByPreviousTest.closed).toBe(false);
  });

  it("has that instance closed by the setup hook once the test is over", () => {
    expect(handedOutByPreviousTest?.closed).toBe(true);
  });
});
