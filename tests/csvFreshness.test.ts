/**
 * A database fed only by the CSV/Excel channel must report the file scan as its freshness, not
 * "receipts/inventory never synced" (SPEC §9).
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runConsolidatedScan, runFolderScan } from "../src/agent/folderScan.js";
import { createPgWarehouse, createPgliteConnectionProvider } from "../src/adapters/pgWarehouse.js";
import type { Warehouse } from "../src/core/types.js";
import {
  inventoryStatusTool,
  reorderSuggestionsTool,
  sellThroughTool,
  stockoutRiskTool,
  type QueryToolDeps,
} from "../src/mcp/tools.js";
import { createFixedClock } from "../src/mocks/fixedClock.js";
import { createMockNotificationProvider } from "../src/mocks/mockNotificationProvider.js";
import { createTestWarehouse } from "../src/mocks/pglite.js";

const NOW = "2026-09-03T00:00:00.000Z";
const HEADER = "store,product,sku,stock_qty\n";

describe("freshness on a CSV-only database", () => {
  let dir: string;
  let db: PGlite;
  let warehouse: Warehouse;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-csvfresh-"));
    await mkdir(join(dir, "watch"));
    db = await createTestWarehouse();
    warehouse = createPgWarehouse(createPgliteConnectionProvider(db));
  });

  afterEach(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function writeInventory(name: string, rows: string, modifiedAt: string): Promise<void> {
    const file = join(dir, "watch", name);
    await writeFile(file, HEADER + rows, "utf8");
    await utimes(file, new Date(modifiedAt), new Date(modifiedAt));
  }

  async function scanBranch(at: string): Promise<void> {
    await runFolderScan(
      {
        warehouse,
        clock: createFixedClock(at),
        notificationProvider: createMockNotificationProvider(),
      },
      { watchDir: join(dir, "watch"), snapshotDir: join(dir, "snapshot") },
    );
  }

  function depsAt(at: string): QueryToolDeps {
    return { warehouse, clock: createFixedClock(at), businessTimezone: "Asia/Manila" };
  }

  async function allMetas(at: string, storeId?: string) {
    const deps = depsAt(at);
    const store = storeId !== undefined ? { storeId } : {};
    const sell = await sellThroughTool(deps, { ...store, periodDays: 30, order: "desc", top: 10 });
    const inv = await inventoryStatusTool(deps, store);
    const risk = await stockoutRiskTool(deps, { ...store, leadTimeDays: 7, safetyDays: 3 });
    return [sell.meta, inv.meta, risk.meta];
  }

  async function report(at: string) {
    return reorderSuggestionsTool(depsAt(at), { targetDaysCover: 21, leadTimeDays: 7 });
  }

  it("every query and the reorder report use the scan time, with no never-synced warning", async () => {
    await writeInventory("inventory.csv", "Main Store,Cola,SKU-COLA,9\n", NOW);
    await scanBranch(NOW);

    for (const meta of await allMetas(NOW)) {
      expect(meta.data_last_synced_at).toBe(NOW);
      expect(meta.warnings.join("\n")).not.toMatch(/never been synced|may be stale/);
    }
    const reorder = await report(NOW);
    expect(reorder.dataLastSyncedAt?.toISOString()).toBe(NOW);
    expect(reorder.warnings.join("\n")).not.toContain("never been synced");
  });

  it("warns when the scans stopped", async () => {
    await writeInventory("inventory.csv", "Main Store,Cola,SKU-COLA,9\n", NOW);
    await scanBranch(NOW);

    for (const meta of await allMetas("2026-09-05T00:00:00Z")) {
      expect(meta.data_last_synced_at).toBe(NOW);
      expect(meta.warnings.join("\n")).toContain('Store "Main Store" has not been scanned');
    }
  });

  it("warns when an old file is scanned again", async () => {
    await writeInventory("inventory.csv", "Main Store,Cola,SKU-COLA,9\n", "2026-08-20T00:00:00Z");
    await scanBranch(NOW);

    const [meta] = await allMetas(NOW);
    expect(meta?.data_last_synced_at).toBe(NOW);
    expect(meta?.warnings.join("\n")).toContain("has not been modified");
  });

  it("the snapshot sent to head office keeps the source file's time", async () => {
    await writeInventory("inventory.csv", "Main Store,Cola,SKU-COLA,9\n", "2026-08-20T00:00:00Z");
    await scanBranch(NOW);

    const snapshot = await stat(join(dir, "snapshot", "snapshot.csv"));
    expect(snapshot.mtime.toISOString()).toBe("2026-08-20T00:00:00.000Z");
  });

  it("head office: a branch file that stopped arriving stays visible, per store", async () => {
    await writeInventory("main.csv", "Main Store,Cola,SKU-COLA,9\n", "2026-09-01T00:00:00Z");
    await writeInventory("north.csv", "North Branch,Water,SKU-W,5\n", "2026-09-01T00:00:00Z");
    const collect = (at: string) =>
      runConsolidatedScan(
        { warehouse, clock: createFixedClock(at) },
        { collectDir: join(dir, "watch") },
      );
    await collect("2026-09-01T00:00:00Z");
    await rm(join(dir, "watch", "north.csv"));
    await writeInventory("main.csv", "Main Store,Cola,SKU-COLA,8\n", NOW);
    await collect(NOW);

    for (const meta of await allMetas(NOW)) {
      expect(meta.data_last_synced_at).toBe("2026-09-01T00:00:00.000Z");
      expect(meta.warnings.join("\n")).toContain("North Branch");
      expect(meta.warnings.join("\n")).not.toContain("Main Store");
    }
    for (const meta of await allMetas(NOW, "Main Store")) {
      expect(meta.data_last_synced_at).toBe(NOW);
      expect(meta.warnings.join("\n")).not.toContain("may be stale");
    }
  });

  it("a database with a POS sync is still judged by the POS resources", async () => {
    await writeInventory("inventory.csv", "Main Store,Cola,SKU-COLA,9\n", NOW);
    await scanBranch(NOW);
    await warehouse.setCursor("inventory", "wm", new Date(NOW));

    const [sell] = await allMetas(NOW);
    expect(sell?.data_last_synced_at).toBeNull();
    expect(sell?.warnings.join("\n")).toContain('Resource "receipts" has never been synced');
  });
});
