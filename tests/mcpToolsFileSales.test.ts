/**
 * The MCP query tools and the reorder report must see the sales of the CSV/Excel channel: they are
 * stored as per-file period totals, not as receipt lines.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildReorderReport } from "../src/agent/reorder.js";
import { runFolderScan } from "../src/agent/folderScan.js";
import { createPgWarehouse, createPgliteConnectionProvider } from "../src/adapters/pgWarehouse.js";
import type { Warehouse } from "../src/core/types.js";
import {
  inventoryStatusTool,
  sellThroughTool,
  stockoutRiskTool,
  type QueryToolDeps,
} from "../src/mcp/tools.js";
import { createFixedClock } from "../src/mocks/fixedClock.js";
import { createMockNotificationProvider } from "../src/mocks/mockNotificationProvider.js";
import { createTestWarehouse } from "../src/mocks/pglite.js";

const HEADER = "store,product,sku,stock_qty,sales_qty,period_start,period_end,pack_size\n";
const clock = createFixedClock("2026-09-10T00:00:00Z");

describe("on-demand reports over inventory-file sales", () => {
  let root: string;
  let warehouse: Warehouse;
  let deps: QueryToolDeps;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "file-sales-"));
    await mkdir(path.join(root, "watch"));
    warehouse = createPgWarehouse(createPgliteConnectionProvider(await createTestWarehouse()));
    deps = { warehouse, clock, businessTimezone: "UTC" };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function scan(rows: string) {
    await writeFile(path.join(root, "watch", "inventory.csv"), HEADER + rows);
    return runFolderScan(
      { warehouse, clock, notificationProvider: createMockNotificationProvider() },
      { watchDir: path.join(root, "watch"), snapshotDir: path.join(root, "snapshot") },
    );
  }

  const risk = () => stockoutRiskTool(deps, { leadTimeDays: 7, safetyDays: 3 });

  it("flags the same items as the scan email, using each file row's own period", async () => {
    // Cola: 7 sold in a 7-day period that ended long before the 28-day window. Tea: 28 days.
    const email = await scan(
      "A,Cola,COLA,5,7,2026-06-01,2026-06-08,24\nB,Tea,TEA,100,28,2026-08-01,2026-08-29,\n",
    );
    const result = await risk();

    expect(email.alerts.map((a) => a.variantId)).toEqual(["COLA"]);
    expect(result.rows.map((r) => [r.variant_id, r.avg_daily_sales, r.days_of_cover])).toEqual([
      ["COLA", 1, 5],
    ]);
    expect(result.meta.warnings.join("\n")).toContain("2026-06-01 to 2026-06-08");
    expect(result.meta.warnings.join("\n")).toContain("ended 94 day(s) ago");
  });

  it("serves inventory_status, sell_through and the reorder report from the same totals", async () => {
    await scan("A,Cola,COLA,5,7,2026-09-01,2026-09-08,24\n");

    const status = await inventoryStatusTool(deps, {});
    const sell = await sellThroughTool(deps, { periodDays: 30, order: "desc", top: 10 });
    const report = await buildReorderReport(deps, { businessTimezone: "UTC" });

    expect(status.rows[0]).toMatchObject({ avg_daily_sales: 1, days_of_cover: 5 });
    expect(sell.rows[0]).toMatchObject({ sold_qty: 7, sell_through: 7 / 12 });
    expect(report.stores[0]?.items[0]).toMatchObject({ reorderQty: 16, finalOrderQty: 24 });
  });

  it("does not report unknown sales as safe or as 0% sell-through", async () => {
    await scan("A,Cola,COLA,1,,,,\n");

    const result = await risk();
    const sell = await sellThroughTool(deps, { periodDays: 30, order: "asc", top: 10 });
    const report = await buildReorderReport(deps, { businessTimezone: "UTC" });

    expect(result.rows).toEqual([]);
    expect(result.meta.warnings.join("\n")).toContain("1 item(s) have no sales history");
    expect(sell.rows[0]?.sell_through).toBeNull();
    expect((await inventoryStatusTool(deps, {})).rows[0]?.warnings).toContain(
      "No sales history for this item.",
    );
    expect(report.warnings.join("\n")).toContain("1 item(s) have no sales history");
  });

  it("judges items without sales history by low_stock_threshold and says so", async () => {
    await scan("A,Cola,COLA,1,,,,\nA,Tea,TEA,9,,,,\nA,Gum,GUM,7,28,2026-08-01,2026-08-29,\n");

    const rows = (await inventoryStatusTool(deps, {})).rows;
    const by = (v: string) => rows.find((r) => r.variant_id === v);
    expect(by("COLA")).toMatchObject({
      judged_by: "low_stock_threshold",
      low_stock_threshold: 5,
      below_threshold: true,
    });
    expect(by("TEA")).toMatchObject({ judged_by: "low_stock_threshold", below_threshold: false });
    expect(by("GUM")?.judged_by).toBe("days_of_cover");
    expect(by("GUM")?.below_threshold).toBeUndefined();

    const custom = await inventoryStatusTool(
      { ...deps, defaultLowStockThreshold: 10 },
      { storeId: "A" },
    );
    expect(custom.rows.find((r) => r.variant_id === "TEA")).toMatchObject({
      low_stock_threshold: 10,
      below_threshold: true,
    });
  });

  it("honors a default threshold of 0 (strict less-than like the scan email, so nothing is below)", async () => {
    await scan("A,Cola,COLA,0,,,,\nA,Tea,TEA,1,,,,\n");
    const rows = (await inventoryStatusTool({ ...deps, defaultLowStockThreshold: 0 }, {})).rows;
    const by = (v: string) => rows.find((r) => r.variant_id === v);
    expect(by("COLA")).toMatchObject({ low_stock_threshold: 0, below_threshold: false });
    expect(by("TEA")).toMatchObject({ low_stock_threshold: 0, below_threshold: false });
  });

  it("prefers the per-item low_stock_threshold override and treats stock equal to it as not below", async () => {
    await writeFile(
      path.join(root, "watch", "inventory.csv"),
      "store,product,sku,stock_qty,low_stock_threshold\nA,Cola,COLA,7,8\nA,Tea,TEA,8,8\nA,Gum,GUM,0,\n",
    );
    await runFolderScan(
      { warehouse, clock, notificationProvider: createMockNotificationProvider() },
      { watchDir: path.join(root, "watch"), snapshotDir: path.join(root, "snapshot") },
    );

    const rows = (await inventoryStatusTool(deps, {})).rows;
    const by = (v: string) => rows.find((r) => r.variant_id === v);
    expect(by("COLA")).toMatchObject({ low_stock_threshold: 8, below_threshold: true });
    expect(by("TEA")).toMatchObject({ low_stock_threshold: 8, below_threshold: false });
    expect(by("GUM")).toMatchObject({ low_stock_threshold: 5, below_threshold: true });
  });

  it("keeps items without sales history that are below the threshold under below_days_cover", async () => {
    // COLA: unknown and below. TEA: unknown, equal to the threshold. GUM: 7 days of cover.
    // MINT: has history with zero sales (infinite cover), so the threshold does not apply to it.
    await scan(
      "A,Cola,COLA,1,,,,\nA,Tea,TEA,5,,,,\nA,Gum,GUM,7,28,2026-08-01,2026-08-29,\n" +
        "A,Mint,MINT,0,0,2026-08-01,2026-08-29,\n",
    );
    const ids = async (belowDaysCover: number) =>
      (await inventoryStatusTool(deps, { belowDaysCover })).rows.map((r) => r.variant_id);

    expect(await ids(10)).toEqual(["GUM", "COLA"]);
    expect(await ids(7)).toEqual(["COLA"]);
    expect((await inventoryStatusTool(deps, { belowDaysCover: 7 })).rows[0]).toMatchObject({
      days_of_cover: null,
      judged_by: "low_stock_threshold",
      below_threshold: true,
    });
  });

  it("applies the store and category filters to file sales", async () => {
    await scan("A,Cola,COLA,5,7,2026-09-01,2026-09-08,\nB,Tea,TEA,5,7,2026-09-01,2026-09-08,\n");

    const oneStore = await stockoutRiskTool(deps, { storeId: "B", leadTimeDays: 7, safetyDays: 3 });
    const noCategory = await sellThroughTool(deps, {
      category: "Snacks",
      periodDays: 30,
      order: "desc",
      top: 10,
    });

    expect(oneStore.rows.map((r) => r.variant_id)).toEqual(["TEA"]);
    expect(noCategory.rows).toEqual([]);
  });

  it("drops the file total once a later scan no longer reports sales for the item", async () => {
    await scan("A,Cola,COLA,5,7,2026-09-01,2026-09-08,\n");
    await scan("A,Cola,COLA,5,,,,\n");

    expect((await risk()).rows).toEqual([]);
  });

  it("keeps the ledger calculation for items that no file reports", async () => {
    await scan("A,Cola,COLA,5,7,2026-09-01,2026-09-08,\n");
    await warehouse.upsertProducts([
      { variantId: "POS", itemId: "POS", name: "Pos Item", sku: "POS", category: null },
    ]);
    await warehouse.upsertInventory([
      { storeId: "A", variantId: "POS", inStock: "0", updatedAt: clock.now() },
    ]);
    await warehouse.upsertSalesLines([
      {
        receiptId: "R-1",
        lineNo: 0,
        storeId: "A",
        variantId: "POS",
        qty: "56",
        gross: "0",
        discount: "0",
        soldAt: new Date("2026-09-05T00:00:00Z"),
      },
    ]);

    const result = await risk();

    expect(result.rows.map((r) => [r.variant_id, r.avg_daily_sales])).toEqual([
      ["POS", 2],
      ["COLA", 1],
    ]);
  });
});
