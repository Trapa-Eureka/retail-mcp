/**
 * Raw row schema + domain conversion for the SCM sheet (orders/receipts) integration
 * (SPEC.md §13). Same principle as csvSchema.ts — this module only validates "a single row
 * object already parsed per header" purely and moves it into the domain type (no external IO).
 * The adapter that actually reads the Google Sheet (Google Sheets API client) is out of scope
 * for now — it is a decision tied to credentials and dependencies, so it was deferred to a
 * separate task; for now the sheet snapshot is used only as a test fixture
 * (`tests/fixtures/scm/`).
 *
 * The column names used as keys follow the headers of the verified sample sheet (the
 * "inbound/outbound ledger" tab) — the amount, note and month columns are computed by formulas
 * or are values this pipeline does not use, so they are not defined in the schema
 * (a zod object silently ignores undefined keys; it is not strict).
 */
import { z } from "zod";
import { parseDateText } from "./csvSchema.js";
import type { PurchaseReceiptRow } from "./types.js";

function blankToUndefined(v: unknown): unknown {
  if (typeof v === "string" && v.trim() === "") return undefined;
  return v;
}

function requiredTrimmedString(label: string) {
  return z.preprocess(
    blankToUndefined,
    z
      .string({ error: `${label} is a required column.` })
      .trim()
      .min(1, `${label} is empty.`),
  );
}

function optionalTrimmedString(label: string) {
  return z.preprocess(blankToUndefined, z.string().trim().min(1, `${label} is empty.`).optional());
}

/** "2026. 9. 1." — how Google Sheets writes dates in the Korean locale. */
const SPACED_YEAR_FIRST_DATE = /^(\d{4})\. (\d{1,2})\. (\d{1,2})\.?$/;

/** Same year-first rule as the inventory file (SPEC §12): `new Date()` reads a day-first
 * "01/09/2026" as 9 January and reads slash or dot dates in the machine's timezone. */
function requiredDate(label: string) {
  return z.preprocess(
    (value, ctx) => {
      const text = typeof value === "string" ? value.trim() : "";
      if (text === "") return undefined;
      const date = parseDateText(text.replace(SPACED_YEAR_FIRST_DATE, "$1.$2.$3"));
      if (date) return date;
      ctx.addIssue({
        code: "custom",
        message:
          `${label} "${text}" is not a date written year-first, such as 2026-09-01. ` +
          "Day/month/year and month/day/year are not accepted — format the column as yyyy-mm-dd and export again.",
      });
      return z.NEVER;
    },
    z.date({ error: `${label} is a required column.` }),
  );
}

function requiredPositiveNumber(label: string) {
  return z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ error: `${label} must be a number.` })
      .refine((n) => Number.isFinite(n) && n > 0, {
        message: `${label} must be a number greater than 0.`,
      }),
  );
}

function optionalNonNegativeNumber(label: string) {
  return z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ error: `${label} must be a number.` })
      .refine((n) => Number.isFinite(n) && n >= 0, {
        message: `${label} must be a number of 0 or more.`,
      })
      .optional(),
  );
}

export const scmReceiptRowSchema = z.object({
  date: requiredDate("date"),
  type: z.preprocess(
    blankToUndefined,
    z.enum(["inbound", "outbound"], { error: 'type must be "inbound" or "outbound".' }),
  ),
  sku: requiredTrimmedString("sku"),
  product: requiredTrimmedString("product"),
  qty: requiredPositiveNumber("qty"),
  // The verified sample sheet has no currency column (single KRW business assumed) — when a
  // unit price is present it is treated as KRW.
  unit_price: optionalNonNegativeNumber("unit_price"),
  vendor: optionalTrimmedString("vendor"),
});

export type ScmReceiptRow = z.infer<typeof scmReceiptRowSchema>;

/** Validate `raw`. On failure, collect every cause and throw a single error (CLAUDE.md
 * convention). */
export function parseScmReceiptRow(raw: unknown): ScmReceiptRow {
  const result = scmReceiptRowSchema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(whole row)"}: ${issue.message}`)
      .join("; ");
    throw new Error(
      `SCM inbound/outbound ledger row does not match the expected format — ${detail}`,
    );
  }
  return result.data;
}

/**
 * Convert several raw rows into domain `PurchaseReceiptRow[]`. **Only "type=inbound" rows are
 * applied; "type=outbound" rows are skipped on purpose** — retail-mcp's source of sales is the
 * Loyverse/CSV channel, and loading the SCM sheet's outbound rows through a separate pipeline
 * would double-count the same sales (SPEC §13 "scope decision"). `storeId` is passed
 * explicitly by the caller because the sheet itself does not say which store this ledger
 * belongs to (single-business sheet assumed). `rowNumbers` holds the file line of each raw row
 * for error messages (default: header on line 1, no gaps).
 */
export function mapScmRowsToPurchaseReceipts(
  rawRows: unknown[],
  storeId: string,
  defaultCurrency = "KRW",
  rowNumbers: number[] = [],
): PurchaseReceiptRow[] {
  const receipts: PurchaseReceiptRow[] = [];
  rawRows.forEach((raw, idx) => {
    let row: ScmReceiptRow;
    try {
      row = parseScmReceiptRow(raw);
    } catch (err) {
      throw new Error(
        `Failed to process SCM inbound/outbound ledger row ${rowNumbers[idx] ?? idx + 2}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (row.type !== "inbound") return; // Outbound is skipped (see the doc comment above — scope decision).
    receipts.push({
      storeId,
      variantId: row.sku,
      receivedAt: row.date,
      receivedQty: String(row.qty),
      unitCost: row.unit_price !== undefined ? String(row.unit_price) : null,
      currency: row.unit_price !== undefined ? defaultCurrency : null,
      vendor: row.vendor ?? null,
    });
  });
  return aggregateSameDayReceipts(receipts);
}

/** (store, SKU, receipt date) key — exactly the same granularity as the `purchase_receipts` PK.
 * The NUL separator is safe because it never actually occurs in storeId/variantId. */
function receiptDayKey(r: PurchaseReceiptRow): string {
  return `${r.storeId} ${r.variantId} ${r.receivedAt.toISOString().slice(0, 10)}`;
}

/**
 * Response to 006 DATA-008 (TASKS T33) — the `purchase_receipts` PK is only `(store_id,
 * variant_id, received_at)` and the source SCM sheet has no stable event id such as a row
 * number or document number (see the file doc comment above). When there are several receipts
 * for the same store, SKU and date, the DB upsert becomes "overwrite with the last value" and
 * earlier receipt quantities silently disappear (the existing comment in migrations/004 had
 * already recorded this as a known limitation) — we sum them explicitly here before import to
 * prevent that loss.
 *
 * Unit price, currency and vendor are auxiliary audit-trail fields (not used for stock
 * consistency or sell-through calculations, see the migrations/004 comment), so they are not
 * additive like quantity — the last row's values are kept. The real fix for an exact ledger
 * would be introducing a stable event id (the other option 006 suggested), but the sheet itself
 * does not carry that information, so it was not adopted in this scope.
 */
function aggregateSameDayReceipts(receipts: PurchaseReceiptRow[]): PurchaseReceiptRow[] {
  const byKey = new Map<string, PurchaseReceiptRow>();
  for (const r of receipts) {
    const key = receiptDayKey(r);
    const existing = byKey.get(key);
    byKey.set(
      key,
      existing
        ? { ...r, receivedQty: String(Number(existing.receivedQty) + Number(r.receivedQty)) }
        : r,
    );
  }
  return [...byKey.values()];
}
