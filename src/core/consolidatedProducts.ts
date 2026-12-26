/**
 * HQ consolidated mode: thresholds and pack sizes are per SKU, but every branch snapshot carries
 * both columns, so one branch's blank cell would read as "clear it" and erase another branch's
 * value. A blank therefore only clears when no file in this scan has a value for that SKU and
 * every file could be read (an unread file might be the one that has it). Otherwise the field is
 * left out, which keeps the stored value (see `ProductRow.lowStockThreshold`).
 */
import type { ProductRow } from "./types.js";

const FIELDS = ["lowStockThreshold", "packSize"] as const;

export function keepOtherBranchValues(
  productsByFile: ProductRow[][],
  allFilesRead: boolean,
): ProductRow[][] {
  const valued = new Set<string>();
  for (const product of productsByFile.flat()) {
    for (const field of FIELDS) {
      if (product[field] != null) valued.add(`${field} ${product.variantId}`);
    }
  }
  return productsByFile.map((products) =>
    products.map((product) => {
      const result = { ...product };
      for (const field of FIELDS) {
        if (
          result[field] === null &&
          (!allFilesRead || valued.has(`${field} ${result.variantId}`))
        ) {
          delete result[field];
        }
      }
      return result;
    }),
  );
}

export interface ValueConflict {
  variantId: string;
  field: (typeof FIELDS)[number];
  /** Distinct values with the files that have them, in load order. */
  values: { value: string; files: string[] }[];
  /** The value of the last file loaded, i.e. the one left stored. */
  keptValue: string;
}

/** SKUs for which files give different (non-blank) thresholds or pack sizes. `files` is in load order. */
export function findValueConflicts(
  files: { fileName: string; products: ProductRow[] }[],
): ValueConflict[] {
  const seen = new Map<string, ValueConflict>();
  for (const { fileName, products } of files) {
    for (const product of products) {
      for (const field of FIELDS) {
        const raw = product[field];
        if (raw == null) continue;
        const value = String(raw);
        const key = JSON.stringify([field, product.variantId]);
        const entry = seen.get(key) ?? {
          variantId: product.variantId,
          field,
          values: [],
          keptValue: value,
        };
        seen.set(key, entry);
        entry.keptValue = value;
        const same = entry.values.find((v) => v.value === value);
        if (same) same.files.push(fileName);
        else entry.values.push({ value, files: [fileName] });
      }
    }
  }
  return [...seen.values()].filter((c) => c.values.length > 1);
}
