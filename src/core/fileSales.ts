/**
 * Sales that came from inventory files (CSV/Excel channel, `sales_period_agg`) for the on-demand
 * reports — the MCP query tools and the reorder report. The receipt ledger (`sales_lines`) is empty
 * on that channel, so reading it alone reported "nothing is at risk" for items the scan email flags.
 *
 * A file reports one total for its own period, so it cannot be re-cut to the requested window: the
 * file's period is used as is and the reports say so in a warning. Pure functions, no IO.
 */
import { computeCsvReorderMetrics, computeReorderMetrics } from "./metrics.js";
import type { ReorderMetricRow, ReorderOptions } from "./metrics.js";
import type { ProductRow, SalesAgg, SalesPeriodAggRow, StockRow, SyncStateRow } from "./types.js";

export interface FileSales {
  rows: SalesPeriodAggRow[];
  /** Products of `rows` (name, category, pack size). */
  products: ProductRow[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function keyOf(r: { storeId: string; variantId: string }): string {
  return JSON.stringify([r.storeId, r.variantId]);
}

/** Ledger aggregates with every (store, item) that a file reports replaced by the file's total. */
export function mergeFileSales(salesAgg: SalesAgg[], file: FileSales): SalesAgg[] {
  const fileKeys = new Set(file.rows.map(keyOf));
  const products = new Map(file.products.map((p) => [p.variantId, p]));
  return [
    ...salesAgg.filter((a) => !fileKeys.has(keyOf(a))),
    ...file.rows.map((r) => ({
      storeId: r.storeId,
      variantId: r.variantId,
      name: products.get(r.variantId)?.name ?? r.variantId,
      category: products.get(r.variantId)?.category ?? null,
      soldQtyRaw: r.soldQty,
    })),
  ];
}

/**
 * computeReorderMetrics over both sources: file items use the length of their own file period (the
 * same calculation as the scan email), everything else uses the ledger window as before.
 */
export function computeMetricsWithFileSales(
  salesAgg: SalesAgg[],
  stock: StockRow[],
  file: FileSales,
  opts: ReorderOptions = {},
): ReorderMetricRow[] {
  const fileKeys = new Set(file.rows.map(keyOf));
  const fileRows = computeCsvReorderMetrics(
    stock
      .filter((s) => fileKeys.has(keyOf(s)))
      .map((s) => ({
        storeId: s.storeId,
        variantId: s.variantId,
        inStock: s.inStockRaw,
        updatedAt: s.updatedAt,
      })),
    file.rows,
    file.products,
    // Every row passed in has sales history, so the no-history threshold is never applied.
    { ...opts, defaultLowStockThreshold: 0 },
  ).filter((r) => r.mode === "history");
  return [
    ...computeReorderMetrics(
      salesAgg.filter((a) => !fileKeys.has(keyOf(a))),
      stock.filter((s) => !fileKeys.has(keyOf(s))),
      opts,
    ),
    ...fileRows,
  ];
}

/** One warning per distinct file period, so the reader knows which dates the numbers describe. */
export function fileSalesWarnings(file: FileSales, windowDays: number, now: Date): string[] {
  const periods = new Map<string, { start: Date; end: Date; count: number }>();
  for (const r of file.rows) {
    const key = `${r.periodStart.getTime()}-${r.periodEnd.getTime()}`;
    const period = periods.get(key) ?? { start: r.periodStart, end: r.periodEnd, count: 0 };
    period.count += 1;
    periods.set(key, period);
  }
  return [...periods.values()].map(({ start, end, count }) => {
    const age = Math.floor((now.getTime() - end.getTime()) / MS_PER_DAY);
    return (
      `${count} item(s) use the sales total from the inventory file for ` +
      `${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}, ` +
      `not the last ${windowDays} days` +
      (age > 0 ? ` (that period ended ${age} day(s) ago).` : ".")
    );
  });
}

/**
 * Stocked items whose sales are unknown, not zero: files are the only source (no POS sync and no
 * ledger sales) and this item's row had no sales history.
 */
export function itemsWithoutSalesHistory(
  salesAgg: SalesAgg[],
  stock: StockRow[],
  file: FileSales,
  syncState: SyncStateRow[],
): Set<StockRow> {
  const posInUse =
    salesAgg.length > 0 ||
    syncState.some((s) => s.resource === "receipts" || s.resource === "inventory");
  if (posInUse) return new Set();
  const fileKeys = new Set(file.rows.map(keyOf));
  return new Set(stock.filter((s) => !fileKeys.has(keyOf(s))));
}

export function noSalesHistoryWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    `${count} item(s) have no sales history in the inventory files, so their sales speed is unknown ` +
      "and stockout risk is not assessed — an empty list does not mean they are safe.",
  ];
}
