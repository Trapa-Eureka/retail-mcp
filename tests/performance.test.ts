/**
 * Performance guard (TESTING.md §4 "performance guard"): loading 50,000 sales lines via ETL
 * plus computing reorder_suggestions (= buildReorderReport()) must take less than BUDGET_MS of CPU
 * time in total (on PGlite; more on a slow machine, see budgetFor()). fixtures/loyverse/*.json are too small for this purpose, so a synthetic
 * (in-memory) LoyverseClient used only here generates 50,000 receipt lines.
 */
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createTestWarehouse } from "../src/mocks/pglite.js";
import { createPgWarehouse, createPgliteConnectionProvider } from "../src/adapters/pgWarehouse.js";
import { createFixedClock } from "../src/mocks/fixedClock.js";
import { syncAll } from "../src/etl/sync.js";
import { buildReorderReport } from "../src/agent/reorder.js";
import type { LoyverseClient, LvItem, LvReceipt, LvStore } from "../src/core/types.js";

const STORE_ID = "store_perf";
const PRODUCT_COUNT = 50;

/**
 * Locally this is always around ~2s (with plenty of headroom even generously), but on GitHub
 * Actions shared runners exceeding 5s due to noise was a repeatedly observed pattern, not an
 * occasional flake (measured while responding to the second adversarial review:
 * 5015/5042/5117/5165/5300/5392/5463/6567/6947ms of wall clock — all of them also appeared in the plain
 * `test` job without `--coverage`, TASKS). 5000ms was too tight for the CI environment — raised
 * to 10s, a clear margin above the observed worst case (6947ms). It is still 5x the normal local
 * run (~2s), so a real O(n²)-type regression is still caught.
 *
 * The budget is compared with the CPU time of this process, not with the wall clock: on a busy
 * runner the wall clock also counts the time this process waits for its turn, which says nothing
 * about the code (with the process paused most of the time, the same code took 25s of wall clock).
 * PGlite runs in this process and there is no network, so all the work measured is CPU work. CPU
 * time covers all threads, so it is a little above the wall clock on an idle machine.
 */
const BUDGET_MS = 10_000;

/**
 * CPU time still depends on how fast the CPU is, and a virtual machine may also count time its host
 * gave to others. The macos-latest runner took about 10 times as long as a local run for the whole
 * suite (687s, 2026-12-28, both one file at a time), which would put this healthy test (1.2s locally)
 * above 10s. So the code under test may take BUDGET_MS, or REFERENCE_FACTOR times a fixed amount of
 * work measured on the same machine right before and after it (the lower of the two), whichever is
 * more. The reference uses no code from src/, so slower code does not raise its own budget. The code
 * takes about 5 times the reference (5.0 to 5.5 on an idle machine, with five runs at once and with
 * the JS optimizer off), so 20 leaves room for 4 times that; where BUDGET_MS applies the room is
 * larger (about 8 times locally).
 */
const REFERENCE_FACTOR = 20;

function budgetFor(referenceMs: number): number {
  return Math.max(BUDGET_MS, REFERENCE_FACTOR * referenceMs);
}

async function cpuTime(work: () => Promise<void>): Promise<number> {
  const start = process.cpuUsage();
  await work();
  const used = process.cpuUsage(start);
  return Math.round((used.user + used.system) / 1000);
}

/** Fixed work of the same kind as the ETL: JSON in JS, then parsing, inserting and grouping in PGlite. */
async function referenceWork(db: PGlite): Promise<void> {
  await db.exec("create temp table reference_work (id int primary key, sku text, qty numeric)");
  for (let batch = 0; batch < 50; batch++) {
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      id: batch * 2000 + i,
      sku: `SKU-${i % PRODUCT_COUNT}`,
      qty: 1,
    }));
    await db.query(
      "insert into reference_work select * from jsonb_to_recordset($1::jsonb) as r(id int, sku text, qty numeric)",
      [JSON.stringify(rows)],
    );
  }
  await db.query("select sku, sum(qty) from reference_work group by sku");
  await db.exec("drop table reference_work");
}

/** Only stops a hang. The default limit would be a second, wall-clock budget on a busy runner. */
const TEST_TIMEOUT_MS = 120_000;

function makeSyntheticLoyverseClient(
  now: Date,
  totalLines: number,
  pageSize: number,
): LoyverseClient {
  const stores: LvStore[] = [{ id: STORE_ID, name: "Perf Test Store" }];
  const items: LvItem[] = Array.from({ length: PRODUCT_COUNT }, (_, i) => ({
    id: `itm_${i}`,
    item_name: `Product ${i}`,
    category_id: null,
    variants: [{ variant_id: `var_${i}`, sku: `SKU-${i}` }],
  }));

  const receipts: LvReceipt[] = [];
  for (let i = 0; i < totalLines; i++) {
    // Spread evenly across the last 28-day window — so daysOfCover/avgDailySales actually get values.
    const dayOffset = i % 28;
    const soldAt = new Date(now.getTime() - dayOffset * 86_400_000 - (i % 3600) * 1000);
    const iso = soldAt.toISOString();
    receipts.push({
      receipt_number: `R-PERF-${i}`,
      store_id: STORE_ID,
      receipt_type: "SALE",
      refund_for: null,
      created_at: iso,
      updated_at: iso,
      receipt_date: iso,
      cancelled_at: null,
      line_items: [
        {
          variant_id: `var_${i % PRODUCT_COUNT}`,
          item_id: `itm_${i % PRODUCT_COUNT}`,
          quantity: 1,
          gross_total_money: 100,
          total_discount: 0,
        },
      ],
    });
  }

  return {
    listStores: () => Promise.resolve(stores),
    listItems: () => Promise.resolve({ items, cursor: null }),
    listReceipts: (sinceISO, cursor) => {
      const start = cursor !== undefined ? Number(cursor) : 0;
      const end = Math.min(start + pageSize, receipts.length);
      const page = receipts.slice(start, end).filter((r) => r.updated_at >= sinceISO);
      return Promise.resolve({ items: page, cursor: end < receipts.length ? String(end) : null });
    },
    listInventory: () =>
      Promise.resolve({
        items: Array.from({ length: PRODUCT_COUNT }, (_, i) => ({
          store_id: STORE_ID,
          variant_id: `var_${i}`,
          in_stock: 100,
          updated_at: now.toISOString(),
        })),
        cursor: null,
      }),
  };
}

describe("performance guard — 50,000 sales lines (TESTING §4)", () => {
  it("raises the budget on a slow machine only, and not enough to hide a regression there", () => {
    const [codeMs, referenceMs] = [1240, 250]; // Measured locally.
    expect(budgetFor(referenceMs)).toBe(BUDGET_MS);
    expect(codeMs * 10).toBeGreaterThan(BUDGET_MS);
    expect(codeMs * 10).toBeLessThan(budgetFor(referenceMs * 10));
    expect(codeMs * 10 * 5).toBeGreaterThan(budgetFor(referenceMs * 10));
  });

  it(
    "ETL load + reorder_suggestions computation takes less than BUDGET_MS of CPU time in total (on PGlite)",
    async () => {
      const db = await createTestWarehouse();
      const warehouse = createPgWarehouse(createPgliteConnectionProvider(db));
      const clock = createFixedClock("2026-09-01T00:00:00.000Z");
      const loyverseClient = makeSyntheticLoyverseClient(clock.now(), 50_000, 5000);

      await referenceWork(db); // Not measured: the first run also compiles PGlite.
      const referenceBefore = await cpuTime(() => referenceWork(db));
      const startedAt = Date.now();
      let syncResult: Awaited<ReturnType<typeof syncAll>> | undefined;
      let report: Awaited<ReturnType<typeof buildReorderReport>> | undefined;
      const cpuMs = await cpuTime(async () => {
        syncResult = await syncAll({ loyverseClient, warehouse, clock }, {});
        report = await buildReorderReport(
          { warehouse, clock },
          { businessTimezone: "Asia/Manila" },
        );
      });
      const elapsedMs = Date.now() - startedAt;
      const referenceAfter = await cpuTime(() => referenceWork(db));
      const budgetMs = budgetFor(Math.min(referenceBefore, referenceAfter));
      const measured = `CPU ${cpuMs}ms, budget ${budgetMs}ms, reference ${referenceBefore}/${referenceAfter}ms, wall clock ${elapsedMs}ms`;

      expect(syncResult?.ok).toBe(true);
      expect(cpuMs, measured).toBeLessThan(budgetMs);

      // Also verify that 50,000 rows were actually loaded so the performance figure stays meaningful.
      const { rows } = await db.query<{ count: string }>(
        "select count(*)::text as count from sales_lines",
      );
      expect(Number(rows[0]?.count)).toBe(50_000);
      expect(report?.stores.length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS,
  );
});
