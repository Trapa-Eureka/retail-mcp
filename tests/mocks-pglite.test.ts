import { describe, expect, it } from "vitest";
import { createTestWarehouse } from "../src/mocks/pglite.js";

describe("createTestWarehouse", () => {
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
});
