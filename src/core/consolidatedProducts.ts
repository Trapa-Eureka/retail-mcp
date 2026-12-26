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
