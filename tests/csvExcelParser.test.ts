import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeFileBytes,
  mapRowsToDomain,
  parseInventoryFile,
  readCsvRows,
} from "../src/adapters/csvExcelParser.js";
import { MAX_CELL_LENGTH, MAX_ROWS } from "../src/adapters/fileLimits.js";

const FIXTURES_DIR = "tests/fixtures/csvExcel";
const NOW = new Date("2026-09-03T00:00:00Z");

describe("decodeFileBytes", () => {
  it("detects a UTF-8 file as UTF-8", async () => {
    const bytes = await readFile(`${FIXTURES_DIR}/inventory-utf8.csv`);
    const { text, encoding } = decodeFileBytes(bytes);
    expect(encoding).toBe("utf-8");
    expect(text).toContain("Cola ½L");
  });

  it("detects an EUC-KR/CP949 file as euc-kr and decodes it correctly", async () => {
    const bytes = await readFile(`${FIXTURES_DIR}/inventory-euckr.csv`);
    const { text, encoding } = decodeFileBytes(bytes);
    expect(encoding).toBe("euc-kr");
    expect(text).toContain("Cola ½L");
  });

  it("throws an explicit error when it is neither (garbage bytes) (no silent mojibake)", () => {
    // A byte sequence that is valid neither as UTF-8 nor as EUC-KR.
    const garbage = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81]);
    expect(() => decodeFileBytes(garbage)).toThrow(/encoding/);
  });
});

describe("parseInventoryFile", () => {
  it("parses the UTF-8 CSV fixture", async () => {
    const result = await parseInventoryFile(`${FIXTURES_DIR}/inventory-utf8.csv`, NOW);
    expect(result.stores.map((s) => s.id).sort()).toEqual(["Main Store", "North Branch"]);
    expect(result.products.find((p) => p.variantId === "SKU-COLA")?.name).toBe("Cola ½L");
    expect(result.inventory).toHaveLength(3);
    // Main Store/SKU-COLA has sales history → present in salesPeriodAgg.
    expect(result.salesPeriodAgg).toEqual([
      {
        storeId: "Main Store",
        variantId: "SKU-COLA",
        periodStart: new Date("2026-08-01"),
        periodEnd: new Date("2026-08-29"),
        soldQty: "56",
      },
    ]);
  });

  it("parses the EUC-KR/CP949 CSV fixture (same result as UTF-8)", async () => {
    const utf8Result = await parseInventoryFile(`${FIXTURES_DIR}/inventory-utf8.csv`, NOW);
    const eucKrResult = await parseInventoryFile(`${FIXTURES_DIR}/inventory-euckr.csv`, NOW);
    expect(eucKrResult).toEqual(utf8Result);
  });

  it("parses the XLSX fixture (native number/date cells)", async () => {
    const result = await parseInventoryFile(`${FIXTURES_DIR}/inventory.xlsx`, NOW);
    expect(result.stores.map((s) => s.id).sort()).toEqual(["Main Store", "North Branch"]);
    const cola = result.inventory.find(
      (r) => r.storeId === "Main Store" && r.variantId === "SKU-COLA",
    );
    expect(cola?.inStock).toBe("40");
    expect(result.salesPeriodAgg).toEqual([
      {
        storeId: "Main Store",
        variantId: "SKU-COLA",
        periodStart: new Date("2026-08-01"),
        periodEnd: new Date("2026-08-29"),
        soldQty: "56",
      },
    ]);
  });

  it("explicitly rejects an unsupported extension", async () => {
    await expect(parseInventoryFile("inventory.txt", NOW)).rejects.toThrow(/Unsupported/);
  });
});

describe("parseInventoryFile — size/row-count/cell-length limits (SEC-003, TASKS T32)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-csvexcel-limits-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("CSV — rejects a row count over the limit before domain validation", async () => {
    const header = "store,product,sku,stock_qty\n";
    const rows = Array.from(
      { length: MAX_ROWS + 1 },
      (_, i) => `Main Store,Product ${i},SKU-${i},1`,
    ).join("\n");
    const p = join(dir, "too-many-rows.csv");
    await writeFile(p, header + rows + "\n", "utf8");
    await expect(parseInventoryFile(p, NOW)).rejects.toThrow(/rows.*limit|limit.*rows/);
  });

  it("CSV — rejects a cell value longer than the limit", async () => {
    const p = join(dir, "long-cell.csv");
    const longValue = "x".repeat(MAX_CELL_LENGTH + 1);
    await writeFile(p, `store,product,sku,stock_qty\nMain Store,${longValue},SKU-1,1\n`, "utf8");
    await expect(parseInventoryFile(p, NOW)).rejects.toThrow(/Cell value is too long/);
  });

  it("XLSX — rejects a bulk of rows over the limit (buffered check — see the residual risk in the csvExcelParser.ts doc)", async () => {
    const p = join(dir, "too-many-rows.xlsx");
    const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: p });
    const sheet = writer.addWorksheet("Sheet1");
    sheet.addRow(["store", "product", "sku", "stock_qty"]).commit();
    for (let i = 0; i < MAX_ROWS + 1; i++) {
      sheet.addRow(["Main Store", `Product ${i}`, `SKU-${i}`, 1]).commit();
    }
    sheet.commit();
    await writer.commit();

    await expect(parseInventoryFile(p, NOW)).rejects.toThrow(/rows.*limit|limit.*rows/);
  });

  it("XLSX — rejects a cell value longer than the limit", async () => {
    const p = join(dir, "long-cell.xlsx");
    const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: p });
    const sheet = writer.addWorksheet("Sheet1");
    sheet.addRow(["store", "product", "sku", "stock_qty"]).commit();
    sheet.addRow(["Main Store", "x".repeat(MAX_CELL_LENGTH + 1), "SKU-1", 1]).commit();
    sheet.commit();
    await writer.commit();

    await expect(parseInventoryFile(p, NOW)).rejects.toThrow(/Cell value is too long/);
  });

  it("XLSX — a column that is present but has an empty cell is parsed as an explicit clear (null) just like CSV (006 DATA-005, TASKS T33)", async () => {
    // ExcelJS's eachCell({includeEmpty:false}) skips empty cells entirely — without header
    // pre-seeding this could not be told apart from "column not in file" (see the
    // parseExcelFile doc).
    const p = join(dir, "blank-optional-cell.xlsx");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Sheet1");
    sheet.addRow(["store", "product", "sku", "stock_qty", "low_stock_threshold", "pack_size"]);
    sheet.addRow(["Main Store", "Cola 500ml", "SKU-COLA", 40, null, null]); // Column present but cell empty.
    await workbook.xlsx.writeFile(p);

    const result = await parseInventoryFile(p, NOW);
    expect(result.products[0]?.lowStockThreshold).toBeNull();
    expect(result.products[0]?.packSize).toBeNull();
  });
});

describe("parseInventoryFile — XLSX number cells in text columns", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-xlsxnum-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("XLSX — accepts number cells in the store, product and sku columns", async () => {
    // Excel stores a typed barcode or product code as a number, not as text.
    const p = join(dir, "numeric-codes.xlsx");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Sheet1");
    sheet.addRow(["store", "product", "sku", "stock_qty"]);
    sheet.addRow([101, 7, 8801234567890, 40]);
    sheet.addRow([101, "Water 500ml", { formula: "1000+2", result: 1002 }, 3]);
    await workbook.xlsx.writeFile(p);

    const result = await parseInventoryFile(p, NOW);
    expect(result.stores.map((s) => s.id)).toEqual(["101"]);
    expect(result.products.map((x) => [x.sku, x.name])).toEqual([
      ["8801234567890", "7"],
      ["1002", "Water 500ml"],
    ]);
  });

  it("XLSX — keeps the leading zeros a zero-padded number format shows", async () => {
    const p = join(dir, "zero-padded-sku.xlsx");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Sheet1");
    sheet.addRow(["store", "product", "sku", "stock_qty"]);
    sheet.addRow(["Main Store", "Cola 500ml", 123, 40]).getCell(3).numFmt = "000000";
    await workbook.xlsx.writeFile(p);

    const result = await parseInventoryFile(p, NOW);
    expect(result.inventory[0]?.variantId).toBe("000123");
  });
});

describe("mapRowsToDomain", () => {
  const BASE_ROW = {
    store: "Main Store",
    product: "Cola 500ml",
    sku: "SKU-COLA",
    stock_qty: "40",
  };

  it("explicitly rejects an empty file (no rows)", () => {
    expect(() => mapRowsToDomain([], NOW)).toThrow(/no data rows/);
  });

  it("collects row validation failures into a single error (no partial processing)", () => {
    const rows = [{ ...BASE_ROW, stock_qty: "40" }, { product: "missing store" }];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(/1 row error/);
  });

  it("rejects a duplicate (store, sku) within the same file", () => {
    const rows = [BASE_ROW, BASE_ROW];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(/duplicated/);
  });

  it("rejects the same sku appearing with a different product name", () => {
    const rows = [BASE_ROW, { ...BASE_ROW, store: "North Branch", product: "Cola 1.5L" }];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(
      /product name that differs from an earlier row/,
    );
  });

  it("rejects the same sku appearing with a different low_stock_threshold", () => {
    const rows = [
      { ...BASE_ROW, low_stock_threshold: "10" },
      { ...BASE_ROW, store: "North Branch", low_stock_threshold: "5" },
    ];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(
      /low_stock_threshold that differs from an earlier row/,
    );
  });

  it("reflects a consistent low_stock_threshold in products", () => {
    const rows = [
      { ...BASE_ROW, low_stock_threshold: "10" },
      { ...BASE_ROW, store: "North Branch", low_stock_threshold: "10" },
    ];
    const result = mapRowsToDomain(rows, NOW);
    expect(result.products).toHaveLength(1);
    expect(result.products[0]?.lowStockThreshold).toBe("10");
  });

  it("rejects the same sku appearing with a different pack_size (SPEC §14)", () => {
    const rows = [
      { ...BASE_ROW, pack_size: "24" },
      { ...BASE_ROW, store: "North Branch", pack_size: "12" },
    ];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(/pack_size that differs from an earlier row/);
  });

  it("reflects pack_size in products when consistent (or when omitted in both)", () => {
    const withPackSize = mapRowsToDomain(
      [
        { ...BASE_ROW, pack_size: "24" },
        { ...BASE_ROW, store: "North Branch", pack_size: "24" },
      ],
      NOW,
    );
    expect(withPackSize.products[0]?.packSize).toBe("24");

    // BASE_ROW has no pack_size column at all — that is "no information" (undefined), not
    // "cleared" (null) (006 DATA-005, TASKS T33). For the column-present-but-cell-empty case
    // see the describe below.
    const withoutPackSize = mapRowsToDomain([BASE_ROW], NOW);
    expect(withoutPackSize.products[0]?.packSize).toBeUndefined();
  });

  it("does not put rows without sales history into salesPeriodAgg (threshold fallback candidates)", () => {
    const result = mapRowsToDomain([BASE_ROW], NOW);
    expect(result.salesPeriodAgg).toEqual([]);
    expect(result.inventory).toEqual([
      { storeId: "Main Store", variantId: "SKU-COLA", inStock: "40", updatedAt: NOW },
    ]);
  });

  it("uses the caller-provided now as inventory updatedAt (Clock injection)", () => {
    const customNow = new Date("2020-01-01T00:00:00Z");
    const result = mapRowsToDomain([BASE_ROW], customNow);
    expect(result.inventory[0]?.updatedAt).toBe(customNow);
  });
});

describe("mapRowsToDomain — nullable field clear contract (006 DATA-005, TASKS T33)", () => {
  const BASE_ROW = {
    store: "Main Store",
    product: "Cola 500ml",
    sku: "SKU-COLA",
    stock_qty: "40",
  };

  it("is undefined when the column itself is absent (no information — backward compatible, existing value kept)", () => {
    const result = mapRowsToDomain([BASE_ROW], NOW);
    expect(result.products[0]?.lowStockThreshold).toBeUndefined();
    expect(result.products[0]?.packSize).toBeUndefined();
  });

  it("is null when the column is present but the cell is empty (explicitly cleared)", () => {
    const result = mapRowsToDomain([{ ...BASE_ROW, low_stock_threshold: "", pack_size: "" }], NOW);
    expect(result.products[0]?.lowStockThreshold).toBeNull();
    expect(result.products[0]?.packSize).toBeNull();
  });

  it("is the value when the column is present and has a value", () => {
    const result = mapRowsToDomain(
      [{ ...BASE_ROW, low_stock_threshold: "10", pack_size: "24" }],
      NOW,
    );
    expect(result.products[0]?.lowStockThreshold).toBe("10");
    expect(result.products[0]?.packSize).toBe("24");
  });

  it("rejects as a mismatch when one of two rows for the same sku has the column absent (undefined) and the other has a value", () => {
    const rows = [
      { ...BASE_ROW, low_stock_threshold: "10" },
      { ...BASE_ROW, store: "North Branch" }, // Column absent — undefined
    ];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(/column absent/);
  });

  it("rejects as a mismatch when one of two rows for the same sku is explicitly cleared (null) and the other has a value", () => {
    const rows = [
      { ...BASE_ROW, low_stock_threshold: "10" },
      { ...BASE_ROW, store: "North Branch", low_stock_threshold: "" },
    ];
    expect(() => mapRowsToDomain(rows, NOW)).toThrow(/empty \(explicitly cleared\)/);
  });
});

describe("parseInventoryFile — spreadsheet export quirks", () => {
  const HEADER = [
    "store",
    "product",
    "sku",
    "stock_qty",
    "sales_qty",
    "period_start",
    "period_end",
  ];
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-quirks-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function xlsx(rows: ExcelJS.CellValue[][], date1904 = false): Promise<string> {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = date1904;
    const sheet = workbook.addWorksheet("Inventory");
    sheet.addRow(HEADER);
    for (const row of rows) sheet.addRow(row);
    const file = join(dir, "inventory.xlsx");
    await workbook.xlsx.writeFile(file);
    return file;
  }

  async function csv(lines: string[]): Promise<string> {
    const file = join(dir, "inventory.csv");
    await writeFile(file, [HEADER.join(","), ...lines].join("\n"), "utf8");
    return file;
  }

  it("reads a formula whose result is 0 as 0, not as a missing value", async () => {
    const file = await xlsx([
      ["S", "Cola", "1", { formula: "5-5", result: 0 }],
      ["S", "Water", "2", { formula: "1+1", result: 2 }],
    ]);
    const result = await parseInventoryFile(file, NOW);
    expect(result.inventory.map((r) => r.inStock)).toEqual(["0", "2"]);
  });

  it("skips XLSX rows that hold only pre-filled formulas yielding 0 or empty text", async () => {
    const file = await xlsx([
      ["S", "Cola", "1", 3],
      [null, null, null, { formula: "A9", result: 0 }, { formula: '""', result: "" }],
    ]);
    const result = await parseInventoryFile(file, NOW);
    expect(result.inventory).toHaveLength(1);
  });

  it.each<[string, ExcelJS.CellValue]>([
    ["a formula error", { formula: "NA()", result: { error: "#N/A" } }],
    ["an error value", { error: "#REF!" }],
  ])("rejects %s in a text column instead of storing it as a name", async (_label, cell) => {
    const file = await xlsx([["S", cell, "1", 3]]);
    await expect(parseInventoryFile(file, NOW)).rejects.toThrow(/row 2 .*product/);
  });

  it("still reads a dotted date such as 2026.09.01", async () => {
    const file = await csv(["S,Cola,1,3,30,2026.09.01,2026.09.30"]);
    expect((await parseInventoryFile(file, NOW)).salesPeriodAgg).toHaveLength(1);
  });

  it("skips CSV rows that are only commas and keeps the file's row numbers in errors", async () => {
    const good = await csv(["S,Cola,1,3,,,", ",,,,,,", ",,,,,,"]);
    expect((await parseInventoryFile(good, NOW)).inventory).toHaveLength(1);

    const bad = await csv([",,,,,,", "S,Cola,1,abc,,,"]);
    await expect(parseInventoryFile(bad, NOW)).rejects.toThrow(/row 3 /);

    const empty = await csv([",,,,,,"]);
    await expect(parseInventoryFile(empty, NOW)).rejects.toThrow(/no data rows/);
  });

  it.each([
    ["1900", false, 46023, 46053],
    ["1904", true, 46023 - 1462, 46053 - 1462],
  ])(
    "reads unformatted XLSX date cells as Excel serial numbers (%s date system)",
    async (_label, date1904, start, end) => {
      const file = await xlsx([["S", "Cola", "1", 3, 30, start, end]], date1904);
      const [sales] = (await parseInventoryFile(file, NOW)).salesPeriodAgg;
      expect(sales?.periodStart).toEqual(new Date("2026-01-01"));
      expect(sales?.periodEnd).toEqual(new Date("2026-01-31"));
    },
  );

  it("rejects a number that cannot be a date instead of reading it as 1970", async () => {
    const file = await xlsx([["S", "Cola", "1", 3, 30, 20260901, 20260930]]);
    await expect(parseInventoryFile(file, NOW)).rejects.toThrow(/period_start/);
  });

  it.each([
    ["1", "2"],
    ["46023", "46053"],
    ["1999-01-01", "1999-02-01"],
  ])("rejects the CSV period %s to %s", async (start, end) => {
    const file = await csv([`S,Cola,1,3,30,${start},${end}`]);
    await expect(parseInventoryFile(file, NOW)).rejects.toThrow(/period_start/);
  });
});

// csv-parse counts a CRLF inside quotes as two lines; its own errors must not show that.
describe("line numbers of CSV structure errors", () => {
  const header = "store,product,sku,stock_qty";
  const twoLineRow = (eol: string) => `A,"Cola${eol}zero",S1,1`;

  it.each([
    ["a wrong column count", ["A,Chips,S2"], /on line 4$/],
    ["an unclosed quote", ['A,"Chips,S2,1', "A,Gum,S3,1"], /at line 5$/],
    ["a text after a closing quote", ['A,"Chips"x,S2,1'], /at line 4 instead/],
    ["a quote inside a field", ['A,Chips"x",S2,1'], /at line 4,/],
  ])("gives the file's line for %s", async (_name, badRows, line) => {
    const dir = await mkdtemp(join(tmpdir(), "retail-mcp-csv-lines-"));
    try {
      for (const eol of ["\r\n", "\n"]) {
        const file = join(dir, "inventory.csv");
        const text = [header, twoLineRow(eol), ...badRows].join(eol) + eol;
        await writeFile(file, text, "utf8");
        const error = await parseInventoryFile(file, new Date(0)).then(
          () => null,
          (err: unknown) => err as Error,
        );
        expect(error?.message).toContain("Could not parse the CSV format");
        expect(error?.message).toMatch(line);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the CRLF inside a quoted value and counts it once for later rows", () => {
    const text = [header, twoLineRow("\r\n"), "A,Chips,S2,1"].join("\r\n");
    const { rows, rowNumbers } = readCsvRows(text);
    expect(rows[0]).toMatchObject({ product: "Cola\r\nzero" });
    expect(rowNumbers).toEqual([2, 4]);
  });
});
