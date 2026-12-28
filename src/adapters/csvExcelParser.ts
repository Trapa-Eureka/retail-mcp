/**
 * Read a CSV/Excel file, validate it against the SPEC §12 fixed template (T15
 * `core/csvSchema.ts`) and convert it into domain rows that can be handed straight to
 * `Warehouse.upsertStores`/`upsertProducts`/`upsertInventory`/`upsertSalesPeriodAgg`.
 *
 * `LoyverseClient` is not implemented here (TASKS T12 decision) — CSV/Excel has no receipt-level
 * data, so it fundamentally does not fit that interface contract. This file has its own entry
 * point (`parseInventoryFile`), which the folder-scan orchestration (TASKS T18) calls directly
 * to write into the `Warehouse`.
 *
 * Only reads the filesystem; no network calls.
 *
 * Known scope boundaries:
 * - unit_price/currency (SPEC §12 "for displaying revenue") are only validated in T15 and not
 *   stored here — no core metric in v0.1/v0.2 (sell-through, reorder, stockout risk) takes the
 *   unit price as input, and there is no warehouse column to store it yet. When a revenue
 *   display feature is actually needed, the schema is added in a separate task.
 * - Validations that need a pass over the whole file, such as (store, sku) uniqueness and
 *   per-SKU consistency of product name and threshold, are done here (`mapRowsToDomain`)
 *   rather than in T15.
 */
import { readFile } from "node:fs/promises";
import { CsvError, parse as parseCsvText } from "csv-parse/sync";
import ExcelJS from "exceljs";
import { parseCsvRow, salesHistoryModeOf, type CsvRow } from "../core/csvSchema.js";
import type { InventoryRow, ProductRow, SalesPeriodAggRow, StoreRow } from "../core/types.js";
import {
  assertCellLengthWithinLimit,
  assertFileSizeWithinLimit,
  assertRowCountWithinLimit,
} from "./fileLimits.js";

// ── Encoding auto-detection (CSV only — XLSX is always UTF-8/XML internally, so not applicable) ──

export type DetectedEncoding = "utf-8" | "euc-kr";

/**
 * Try UTF-8 in strict mode first, and if that fails try EUC-KR in strict mode. The WHATWG
 * "euc-kr" label is implemented in Node's TextDecoder as the CP949 code page (a superset of
 * EUC-KR), so both encodings can be handled as one. Because of strict mode (`fatal: true`),
 * misinterpreting bytes of a different encoding mostly fails decoding outright (prevents
 * silent mojibake, SPEC §12). If both fail, an explicit error is thrown instead of a silent
 * fallback.
 */
export function decodeFileBytes(bytes: Uint8Array): { text: string; encoding: DetectedEncoding } {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    // Not UTF-8 — try EUC-KR/CP949.
  }
  try {
    return { text: new TextDecoder("euc-kr", { fatal: true }).decode(bytes), encoding: "euc-kr" };
  } catch {
    throw new Error(
      "Could not auto-detect the file encoding (it is neither UTF-8 nor CP949/EUC-KR) — " +
        "re-save the file as UTF-8 or export it in a different encoding.",
    );
  }
}

// ── Row → domain conversion ────────────────────────────────────────────────

export interface ParsedCsvExcelFile {
  stores: StoreRow[];
  products: ProductRow[];
  inventory: InventoryRow[];
  salesPeriodAgg: SalesPeriodAggRow[];
}

export interface ParseInventoryOptions {
  /** Keep a negative stock_qty (as the raw value) instead of rejecting the file — branch scan only. */
  allowNegativeStock?: boolean;
}

/**
 * Validate an array of raw rows already parsed per header (the intermediate representation
 * shared by CSV/XLSX) and group them into domain rows. Pure function — no file IO (testable).
 */
export function mapRowsToDomain(
  rawRows: unknown[],
  now: Date,
  opts: ParseInventoryOptions & {
    /** Line/row number of each raw row in the source file. Default: header on line 1, no gaps. */
    rowNumbers?: number[];
  } = {},
): ParsedCsvExcelFile {
  // Spreadsheet CSV exports often end in rows of bare commas. They are skipped, but keep counting
  // towards the row numbers used in error messages.
  // Fallback +2: 0-based index to 1-based, plus the header row.
  const filled = rawRows
    .map((raw, i) => ({ raw, rowNo: opts.rowNumbers?.[i] ?? i + 2 }))
    .filter(({ raw }) => !isBlankRow(raw));
  if (filled.length === 0) {
    throw new Error(
      "The file has no data rows — check that it is not just a header with empty content.",
    );
  }

  const parseErrors: string[] = [];
  const rows: CsvRow[] = [];
  filled.forEach(({ raw, rowNo }) => {
    try {
      rows.push(parseCsvRow(raw, opts));
    } catch (err) {
      parseErrors.push(`row ${rowNo} — ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  if (parseErrors.length > 0) {
    throw new Error(
      `CSV/Excel file has ${parseErrors.length} row error(s):\n` + parseErrors.join("\n"),
    );
  }

  const storeById = new Map<string, StoreRow>();
  const productByVariant = new Map<
    string,
    {
      name: string;
      sku: string;
      threshold: string | null | undefined;
      packSize: string | null | undefined;
    }
  >();
  const inventory: InventoryRow[] = [];
  const salesPeriodAgg: SalesPeriodAggRow[] = [];
  const seenStoreSkuKeys = new Set<string>();

  /** Render "column absent" (undefined) and "column present but this row's cell is empty"
   * (null) so a person can tell them apart (006 DATA-005, TASKS T33) — lumping both together
   * as "none" makes it impossible to tell from the error message alone whether it was an
   * intent to clear or backward compatibility (an old template). */
  function describeOptionalField(v: string | null | undefined): string {
    if (v === undefined) return "column absent";
    if (v === null) return "empty (explicitly cleared)";
    return v;
  }

  rows.forEach((row, i) => {
    const { raw, rowNo } = filled[i]!;
    const storeId = row.store;
    const variantId = row.sku;
    const key = `${storeId} ${variantId}`;
    if (seenStoreSkuKeys.has(key)) {
      throw new Error(
        `row ${rowNo} — the (store="${storeId}", sku="${variantId}") combination is duplicated within the file. ` +
          "Each store+sku combination may appear only once per file (SPEC §12).",
      );
    }
    seenStoreSkuKeys.add(key);

    if (!storeById.has(storeId)) storeById.set(storeId, { id: storeId, name: storeId });

    // Distinguish the column being absent from the file altogether (undefined, backward
    // compatible — existing DB value is kept) from the column being present but this row's
    // cell being empty (null, explicitly cleared) (006 DATA-005, TASKS T33).
    // Looking only at the zod-parsed `row`, blankToUndefined flattens both into undefined, so
    // the decision is made on whether the pre-parse raw row object had the column's key at
    // all — csv-parse (columns:true) creates the key for any column in the header even when
    // the cell is empty (value ""), and for XLSX `parseExcelFile` pre-seeds every column in
    // the header as undefined before overwriting with actual cell values, giving it the same
    // property — both parsers are aligned so that "key missing entirely = column not in file".
    const rawHasThresholdColumn =
      typeof raw === "object" && raw !== null && "low_stock_threshold" in raw;
    const rawHasPackSizeColumn = typeof raw === "object" && raw !== null && "pack_size" in raw;
    const threshold = !rawHasThresholdColumn
      ? undefined
      : row.low_stock_threshold !== undefined
        ? String(row.low_stock_threshold)
        : null;
    const packSize = !rawHasPackSizeColumn
      ? undefined
      : row.pack_size !== undefined
        ? String(row.pack_size)
        : null;
    const existingProduct = productByVariant.get(variantId);
    if (existingProduct) {
      if (existingProduct.name !== row.product) {
        throw new Error(
          `row ${rowNo} — sku="${variantId}" has a product name that differs from an earlier row ("${existingProduct.name}")` +
            ` ("${row.product}") — the same sku must have the same product name.`,
        );
      }
      if (existingProduct.threshold !== threshold) {
        throw new Error(
          `row ${rowNo} — sku="${variantId}" has a low_stock_threshold that differs from an earlier row (${describeOptionalField(existingProduct.threshold)})` +
            ` (${describeOptionalField(threshold)}) — the same sku must have the same threshold.`,
        );
      }
      if (existingProduct.packSize !== packSize) {
        throw new Error(
          `row ${rowNo} — sku="${variantId}" has a pack_size that differs from an earlier row (${describeOptionalField(existingProduct.packSize)})` +
            ` (${describeOptionalField(packSize)}) — the same sku must have the same pack_size.`,
        );
      }
    } else {
      productByVariant.set(variantId, { name: row.product, sku: variantId, threshold, packSize });
    }

    inventory.push({
      storeId,
      variantId,
      inStock: String(row.stock_qty),
      updatedAt: now,
    });

    if (salesHistoryModeOf(row) === "history") {
      salesPeriodAgg.push({
        storeId,
        variantId,
        // salesHistoryModeOf returning history means csvSchema's superRefine has already
        // guaranteed both fields are present — the non-null assertion is safe.
        periodStart: row.period_start!,
        periodEnd: row.period_end!,
        soldQty: String(row.sales_qty),
      });
    }
  });

  const products: ProductRow[] = Array.from(productByVariant.entries()).map(([variantId, p]) => ({
    variantId,
    // CSV/Excel has no Loyverse item/variant distinction — the SKU is used as item_id as well.
    itemId: variantId,
    name: p.name,
    sku: p.sku,
    // The SPEC §12 fixed template has no category column.
    category: null,
    // Because of `exactOptionalPropertyTypes`, `undefined` cannot be assigned directly as a
    // value — "column absent" (undefined, 006 DATA-005) is expressed by omitting the key entirely.
    ...(p.threshold !== undefined ? { lowStockThreshold: p.threshold } : {}),
    ...(p.packSize !== undefined ? { packSize: p.packSize } : {}),
  }));

  return { stores: Array.from(storeById.values()), products, inventory, salesPeriodAgg };
}

function isBlankRow(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    Object.values(raw).every((v) => v === undefined || v === null || String(v).trim() === "")
  );
}

// ── File reading (CSV/XLSX) ─────────────────────────────────────────────────

/**
 * The line each record starts on in the file. `csv-parse`'s own `info.lines` cannot be used: it
 * is the last line of a record and counts a CRLF inside quotes twice. Its byte offsets are exact,
 * so the lines are counted here. Blank lines before a record are skipped over.
 */
function recordStartLines(text: string, headerEnd: number, recordEnds: number[]): number[] {
  const bytes = Buffer.from(text, "utf8");
  const [LF, CR] = [10, 13];
  let pos = 0;
  let line = 1;
  const advance = (): void => {
    if (bytes[pos] === LF || (bytes[pos] === CR && bytes[pos + 1] !== LF)) line += 1;
    pos += 1;
  };
  let previousEnd = headerEnd;
  return recordEnds.map((end) => {
    while (pos < previousEnd) advance();
    // `\s` covers what `trim` drops, including full-width and no-break spaces.
    const lead = /^\s*/.exec(bytes.toString("utf8", pos, end))![0];
    const start = pos + Buffer.byteLength(lead, "utf8");
    while (pos < start) advance();
    previousEnd = end;
    return line;
  });
}

/**
 * `csv-parse` with the line of an error it raises itself (wrong column count, quotes) corrected:
 * it counts a CRLF inside quotes as two lines. Parsing the same text with LF endings gives the
 * number of the file. Only the message comes from that second parse; no data does.
 */
function parseCsvRecordsOf(
  text: string,
  extra: { columns?: true; to?: number },
): { record: unknown; info: { bytes: number } }[] {
  const options = { skip_empty_lines: true, trim: true, info: true, ...extra } as const;
  try {
    return parseCsvText(text, options) as unknown as ReturnType<typeof parseCsvRecordsOf>;
  } catch (err) {
    try {
      parseCsvText(text.replace(/\r\n/g, "\n"), options);
    } catch (lfErr) {
      // Same kind of error on the same record, so that files with mixed endings keep the original.
      if (
        lfErr instanceof CsvError &&
        err instanceof CsvError &&
        lfErr.code === err.code &&
        lfErr["records"] === err["records"]
      ) {
        throw lfErr;
      }
    }
    throw err;
  }
}

/** Rows of a CSV with a header line, and the line of the file each row starts on. */
export function readCsvRows(text: string): { rows: unknown[]; rowNumbers: number[] } {
  const records = parseCsvRecordsOf(text, { columns: true });
  const header = parseCsvRecordsOf(text, { to: 1 });
  return {
    rows: records.map((r) => r.record),
    rowNumbers: recordStartLines(
      text,
      header[0]?.info.bytes ?? 0,
      records.map((r) => r.info.bytes),
    ),
  };
}

/** Check the file size before parsing (SEC-003, TASKS T32) — the content is loaded into memory
 * only once this passes. */
async function parseCsvFile(
  filePath: string,
  now: Date,
  opts: ParseInventoryOptions,
): Promise<ParsedCsvExcelFile> {
  await assertFileSizeWithinLimit(filePath);
  const bytes = await readFile(filePath);
  const { text } = decodeFileBytes(bytes);

  let parsed: ReturnType<typeof readCsvRows>;
  try {
    parsed = readCsvRows(text);
  } catch (err) {
    throw new Error(
      `Could not parse the CSV format (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const { rows: rawRows, rowNumbers } = parsed;
  assertRowCountWithinLimit(rawRows.length, filePath);
  rawRows.forEach((raw, i) => {
    if (typeof raw !== "object" || raw === null) return;
    for (const [column, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string") {
        assertCellLengthWithinLimit(value, `${filePath} row ${rowNumbers[i]} column ${column}`);
      }
    }
  });
  return mapRowsToDomain(rawRows, now, { ...opts, rowNumbers });
}

function cellPlainText(cell: ExcelJS.Cell): string {
  return String(cell.text ?? "").trim();
}

/** Normalize an Excel cell value to string/number/Date (including formatted text, formula
 * results and rich text). */
function cellPlainValue(cell: ExcelJS.Cell): unknown {
  // `cell.value` of a formula drops a falsy result (a computed stock of 0); `cell.result` keeps it.
  const v: unknown =
    cell.type === ExcelJS.ValueType.Formula && cell.result !== undefined ? cell.result : cell.value;
  if (v === null || v === undefined) return undefined;
  if (v instanceof Date) return v;
  if (typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "object") {
    // #N/A, #REF! etc.: hand the object on so that row validation rejects it.
    if ("error" in v) return v;
    if ("result" in v && v.result !== undefined) return v.result;
    if ("richText" in v) {
      const richText = v.richText as { text: string }[];
      return richText.map((r) => r.text).join("");
    }
    if ("text" in v) return v.text;
  }
  return cellPlainText(cell);
}

/** Template columns that are text even when Excel stored the cell as a number. */
const XLSX_TEXT_COLUMNS = new Set(["store", "product", "sku"]);

/**
 * Excel turns a typed barcode or product code into a number cell, which the row schema would
 * reject as a missing value. Convert it back to text. A zero-padded format such as "000000"
 * is applied, so the code matches what the user sees (and what a CSV export would contain).
 */
function numberCellAsText(value: number, numFmt: string | undefined): string {
  const text = String(value);
  return numFmt !== undefined && /^0+$/.test(numFmt) ? text.padStart(numFmt.length, "0") : text;
}

const XLSX_DATE_COLUMNS = new Set(["period_start", "period_end"]);

/** An Excel serial day number (a date cell that lost its date format) as a UTC date. */
function excelSerialToDate(serial: number, date1904: boolean): Date {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(epoch + serial * 24 * 60 * 60 * 1000);
}

function xlsxColumnValue(
  header: string,
  value: unknown,
  numFmt: string | undefined,
  date1904: boolean,
): unknown {
  if (typeof value !== "number") return value;
  if (XLSX_TEXT_COLUMNS.has(header)) return numberCellAsText(value, numFmt);
  if (XLSX_DATE_COLUMNS.has(header)) return excelSerialToDate(value, date1904);
  return value;
}

/**
 * **Found while starting (during the SEC-003 implementation)**: the first attempt switched to
 * `ExcelJS.stream.xlsx.WorkbookReader` (a true streaming reader) to receive rows one at a time
 * and stop reading the remaining compressed data the moment the limit was exceeded — in theory
 * a much stronger defence against zip bombs. But when the real test suite was run repeatedly
 * together with several other test files (vitest parallel workers), `WorkbookReader`
 * intermittently threw `TypeError: Cannot read properties of undefined (reading 'sheets')`
 * even while reading the same fixture (presumably an internal race where `_parseWorksheet`
 * runs before `xl/workbook.xml` finishes parsing — an issue in ExcelJS's own streaming
 * implementation, not this project's code). Failing to read an inventory file is a far more
 * common and severe failure than a zip bomb, so the production path is not switched to an
 * unverified reader — it reverts to the existing buffered `workbook.xlsx.readFile`, and the
 * limit checks were moved to **right after reading** (still at the `worksheet.eachRow`
 * iteration, before domain validation).
 *
 * **Residual risk**: this approach only checks the row count and cell lengths after the whole
 * file has already been expanded in memory — `assertFileSizeWithinLimit` (disk size) is the
 * only defence that runs before that, and a zip bomb with an extreme compression ratio is not
 * fully blocked by disk size alone. In real-world scenarios (store inventory CSV/Excel, tens of
 * thousands of rows at most) the file-size limit itself is already low enough that the
 * practical risk was judged small — the same kind of honestly recorded non-complete defence as
 * the "known residual risk" in the `fileLimits.ts` doc. To be revisited once the streaming
 * reader stabilizes on the ExcelJS side (TASKS T33+).
 */
async function parseExcelFile(
  filePath: string,
  now: Date,
  opts: ParseInventoryOptions,
): Promise<ParsedCsvExcelFile> {
  await assertFileSizeWithinLimit(filePath);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error(`The Excel file has no worksheet (${filePath}).`);
  }

  const headers: string[] = [];
  worksheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const text = cellPlainText(cell);
    assertCellLengthWithinLimit(text, `${filePath} header column ${colNumber}`);
    headers[colNumber] = text;
  });
  if (headers.length === 0) {
    throw new Error(`The first row (header) of the Excel file is empty (${filePath}).`);
  }

  const rawRows: Record<string, unknown>[] = [];
  const rowNumbers: number[] = [];
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj: Record<string, unknown> = {};
    // If a column is in the header, create its key even when this row's cell is empty (value
    // undefined) — `row.eachCell({includeEmpty:false}, ...)` skips empty cells entirely, so
    // without pre-seeding, "column not in file" and "column present but empty in this row"
    // could not be distinguished (006 DATA-005, TASKS T33 — `mapRowsToDomain` uses this
    // distinction to decide an explicit clear of nullable fields). The CSV side (csv-parse,
    // columns:true) has this property already.
    for (const header of headers) {
      if (header !== undefined) obj[header] = undefined;
    }
    let hasAnyValue = false;
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const header = headers[colNumber];
      if (!header) return;
      const value = cellPlainValue(cell);
      if (typeof value === "string") {
        assertCellLengthWithinLimit(value, `${filePath} row ${rowNumber} column ${header}`);
      }
      // Formulas pre-filled down empty rows yield 0 or "" — that alone does not make a data row.
      const emptyFormula = cell.type === ExcelJS.ValueType.Formula && value === 0;
      if (value !== undefined && value !== "" && !emptyFormula) hasAnyValue = true;
      obj[header] = xlsxColumnValue(header, value, cell.numFmt, workbook.properties.date1904);
    });
    if (hasAnyValue) {
      assertRowCountWithinLimit(rawRows.length + 1, filePath);
      rawRows.push(obj);
      rowNumbers.push(rowNumber);
    }
  });

  return mapRowsToDomain(rawRows, now, { ...opts, rowNumbers });
}

/** Parse as CSV or XLSX depending on the extension. `now` is the inventory snapshot time
 * (taken from the caller's Clock). */
export async function parseInventoryFile(
  filePath: string,
  now: Date,
  opts: ParseInventoryOptions = {},
): Promise<ParsedCsvExcelFile> {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".csv")) return parseCsvFile(filePath, now, opts);
  if (lower.endsWith(".xlsx")) return parseExcelFile(filePath, now, opts);
  throw new Error(`Unsupported file format: ${filePath}. Only .csv or .xlsx files are supported.`);
}
