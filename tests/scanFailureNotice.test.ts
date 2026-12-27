/**
 * Branch folder scan: the email sent when a run fails before its report (SPEC §18), negative stock
 * (SPEC §9) and the line numbers of row errors. Mock provider and temp folders only.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseInventoryFile } from "../src/adapters/csvExcelParser.js";
import { createPgWarehouse, createPgliteConnectionProvider } from "../src/adapters/pgWarehouse.js";
import { runConsolidatedScan, runFolderScan } from "../src/agent/folderScan.js";
import type { FolderScanOptions } from "../src/agent/folderScan.js";
import type { NotificationProvider, Warehouse } from "../src/core/types.js";
import { createFixedClock } from "../src/mocks/fixedClock.js";
import { createMockNotificationProvider } from "../src/mocks/mockNotificationProvider.js";
import { createTestWarehouse } from "../src/mocks/pglite.js";

const T0 = "2026-09-03T00:00:00Z";
const HOUR = 60 * 60 * 1000;
const HEADER = "store,product,sku,stock_qty";
const GOOD = `${HEADER}\nMain Store,Cola,SKU-COLA,100\n`;
const BAD_A = `${HEADER}\nMain Store,Cola,SKU-COLA,abc\n`;
const BAD_B = `${HEADER}\nMain Store,Cola,SKU-COLA,10\nMain Store,,SKU-X,1\n`;
const NEGATIVE = `${HEADER},sales_qty,period_start,period_end
Main Store,Cola,SKU-COLA,-3,,,
Main Store,Water,SKU-WATER,100,,,
`;

let dir: string;
let watchDir: string;
let snapshotDir: string;
let statePath: string;
let warehouse: Warehouse;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "retail-mcp-failure-"));
  watchDir = join(dir, "watch");
  snapshotDir = join(dir, "snapshot");
  statePath = join(dir, "state", "scan-failures.json");
  await mkdir(watchDir, { recursive: true });
  warehouse = createPgWarehouse(createPgliteConnectionProvider(await createTestWarehouse()));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const inventory = (content: string) => writeFile(join(watchDir, "inventory.csv"), content, "utf8");

function scan(
  notificationProvider: NotificationProvider,
  opts: Partial<FolderScanOptions> = {},
  atMs = 0,
  db: Warehouse = warehouse,
) {
  return runFolderScan(
    {
      warehouse: db,
      clock: createFixedClock(new Date(Date.parse(T0) + atMs).toISOString()),
      notificationProvider,
    },
    {
      watchDir,
      snapshotDir,
      sendMode: "live",
      confirm: true,
      recipient: "owner@example.com",
      failureStatePath: statePath,
      ...opts,
    },
  );
}

describe("failure email", () => {
  it("emails the reason and the row number, and still throws the original error", async () => {
    await inventory(BAD_B);
    const mail = createMockNotificationProvider();
    await expect(scan(mail)).rejects.toThrow(/row 3 /);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.to).toBe("owner@example.com");
    expect(mail.sent[0]?.subject).toBe("Folder scan failed — inventory.csv");
    expect(mail.sent[0]?.text).toContain("row 3 ");
    expect(mail.sent[0]?.text).toContain("product");
  });

  it("sends the same failure of the same file once a day, a different one at once", async () => {
    await inventory(BAD_A);
    const mail = createMockNotificationProvider();
    await expect(scan(mail)).rejects.toThrow();
    await expect(scan(mail, {}, HOUR)).rejects.toThrow();
    expect(mail.sent).toHaveLength(1);

    await inventory(BAD_B);
    await expect(scan(mail, {}, 2 * HOUR)).rejects.toThrow();
    expect(mail.sent).toHaveLength(2);

    // Back to the first one within the day: already reported.
    await inventory(BAD_A);
    await expect(scan(mail, {}, 3 * HOUR)).rejects.toThrow();
    expect(mail.sent).toHaveLength(2);

    await expect(scan(mail, {}, 23 * HOUR)).rejects.toThrow();
    expect(mail.sent).toHaveLength(3);
  });

  it.each([
    ["dry_run", { sendMode: "dry_run" as const }],
    ["live without --confirm", { confirm: false }],
  ])("sends nothing in a preview (%s)", async (_label, opts) => {
    await inventory(BAD_A);
    const mail = createMockNotificationProvider();
    await expect(scan(mail, opts)).rejects.toThrow();
    expect(mail.sent).toHaveLength(0);
  });

  it("reports an empty watch folder and a failed database load", async () => {
    const mail = createMockNotificationProvider();
    await expect(scan(mail)).rejects.toThrow(/no inventory file/);

    await inventory(GOOD);
    const broken: Warehouse = {
      ...warehouse,
      transaction: () =>
        Promise.reject(new Error("cannot reach postgres://app:secretpw@localhost/db")),
    };
    await expect(scan(mail, {}, 0, broken)).rejects.toThrow(/cannot reach/);
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1]?.text).toContain("postgres://***@localhost/db");
    expect(mail.sent[1]?.text).not.toContain("secretpw");
  });

  it("is not sent again when only numbers in the message differ (process id, temp name)", async () => {
    await inventory(GOOD);
    const mail = createMockNotificationProvider();
    let pid = 100;
    const busy: Warehouse = {
      ...warehouse,
      transaction: () => Promise.reject(new Error(`locked by pid ${pid++}, x.csv.tmp-${pid}-ab`)),
    };
    await expect(scan(mail, {}, 0, busy)).rejects.toThrow();
    await expect(scan(mail, {}, HOUR, busy)).rejects.toThrow();
    expect(mail.sent).toHaveLength(1);
  });

  it("retries on the next run when the failure email itself could not be sent", async () => {
    await inventory(BAD_A);
    const down = createMockNotificationProvider({ failFor: ["owner@example.com"] });
    await expect(scan(down)).rejects.toThrow(/stock_qty/);
    const mail = createMockNotificationProvider();
    await expect(scan(mail, {}, HOUR)).rejects.toThrow(/stock_qty/);
    expect(mail.sent).toHaveLength(1);
  });

  it("still sends only once when the record file cannot be written", async () => {
    await inventory(BAD_A);
    await mkdir(statePath, { recursive: true }); // a folder where the file should be
    const mail = createMockNotificationProvider();
    await expect(scan(mail)).rejects.toThrow(/stock_qty/);
    await expect(scan(mail, {}, HOUR)).rejects.toThrow(/stock_qty/);
    expect(mail.sent).toHaveLength(1);
  });

  it("counts an unknown send outcome as sent", async () => {
    await inventory(BAD_A);
    let calls = 0;
    const timeout: NotificationProvider = {
      channel: "email",
      send: () => {
        calls += 1;
        return Promise.reject(Object.assign(new Error("timeout"), { name: "AmbiguousSendError" }));
      },
    };
    await expect(scan(timeout)).rejects.toThrow(/stock_qty/);
    await expect(scan(timeout, {}, HOUR)).rejects.toThrow(/stock_qty/);
    expect(calls).toBe(1);
  });

  it("does not send a failure email when sending the report itself fails", async () => {
    await inventory(`${HEADER}\nMain Store,Cola,SKU-COLA,1\n`);
    let calls = 0;
    const down: NotificationProvider = {
      channel: "email",
      send: () => {
        calls += 1;
        return Promise.reject(new Error("provider down"));
      },
    };
    await expect(scan(down)).rejects.toThrow(/provider down/);
    expect(calls).toBe(1);
  });

  it("shortens a file with thousands of bad rows", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => `Main Store,Cola,SKU-${i},abc`);
    await inventory(`${HEADER}\n${rows.join("\n")}\n`);
    const mail = createMockNotificationProvider();
    await expect(scan(mail)).rejects.toThrow();
    expect(mail.sent[0]?.text.length).toBeLessThan(6000);
    expect(mail.sent[0]?.text).toContain("3000 row error(s)");
    expect(mail.sent[0]?.text).toContain("shortened");
  });

  it("leaves the scan's run_id free for the report once the file is fixed", async () => {
    await inventory(BAD_A);
    const mail = createMockNotificationProvider();
    await expect(scan(mail, { runId: "run-1" })).rejects.toThrow();
    await inventory(`${HEADER}\nMain Store,Cola,SKU-COLA,1\n`);
    const result = await scan(mail, { runId: "run-1" }, HOUR);
    expect(result.status).toBe("sent");
    expect(mail.sent).toHaveLength(2);
  });
});

describe("negative stock in the branch scan", () => {
  it("computes it as 0, warns in the email and exports 0 for HQ, which accepts it", async () => {
    await inventory(NEGATIVE);
    const mail = createMockNotificationProvider();
    const result = await scan(mail);
    expect(result.status).toBe("sent");
    expect(result.alerts).toMatchObject([{ variantId: "SKU-COLA", inStock: 0 }]);
    expect(result.negativeStock).toMatchObject([{ variantId: "SKU-COLA", fileStock: -3 }]);
    expect(mail.sent[0]?.subject).toContain("1 negative stock warning(s)");
    expect(mail.sent[0]?.text).toContain("the file says -3, 0 was used");

    // The database keeps what the file says; queries clamp it the same way as the email.
    const stock = await warehouse.queryStock({});
    expect(stock.find((s) => s.variantId === "SKU-COLA")?.inStockRaw).toBe("-3");

    expect(await readFile(result.snapshotPath, "utf8")).toContain("Main Store,Cola,SKU-COLA,0,");
    const hqDb = createPgWarehouse(createPgliteConnectionProvider(await createTestWarehouse()));
    const hq = await runConsolidatedScan(
      { warehouse: hqDb, clock: createFixedClock(T0) },
      { collectDir: snapshotDir },
    );
    expect(hq.ok).toBe(true);
  });

  it("is mailed even when no item is low (threshold 0)", async () => {
    await inventory(NEGATIVE);
    const mail = createMockNotificationProvider();
    const result = await scan(mail, { defaultLowStockThreshold: 0 });
    expect(result.alertCount).toBe(0);
    expect(mail.sent[0]?.text).toMatch(/^Inventory data warning/);
    expect(mail.sent[0]?.subject).toBe("Alert — 1 negative stock warning(s)");
  });

  it("is still rejected by HQ mode in a file that did not come from a branch export", async () => {
    await inventory(NEGATIVE);
    const hq = await runConsolidatedScan(
      { warehouse, clock: createFixedClock(T0) },
      { collectDir: watchDir },
    );
    expect(hq.files[0]?.status).toBe("failed");
    expect(hq.files[0]?.error).toContain("stock_qty must be a number of 0 or more");
  });

  it("still rejects other bad numbers", async () => {
    await inventory(`${HEADER}\nMain Store,Cola,SKU-COLA,-Infinity\n`);
    await expect(
      parseInventoryFile(join(watchDir, "inventory.csv"), new Date(T0), {
        allowNegativeStock: true,
      }),
    ).rejects.toThrow(/stock_qty/);
  });
});

describe("row numbers in errors are the lines of the file", () => {
  async function errorOf(content: string): Promise<string> {
    await inventory(content);
    const failure = await parseInventoryFile(join(watchDir, "inventory.csv"), new Date(T0)).then(
      () => new Error("parsed"),
      (err: Error) => err,
    );
    return failure.message;
  }
  const bad = "Main Store,Cola,SKU-BAD,abc";
  const ok = "Main Store,Cola,SKU-OK,1";

  it.each([
    ["blank lines", `${HEADER}\n${ok}\n\n\n${bad}\n`, 5],
    ["CRLF", `${HEADER}\r\n\r\n${ok}\r\n\r\n${bad}\r\n`, 5],
    ["blank lines before the header", `\n\n${HEADER}\n${bad}\n`, 4],
    ["whitespace and comma-only lines", `${HEADER}\n   \n,,,\n${bad}\n`, 4],
    ["a CRLF inside quotes", `${HEADER}\r\n"Main\r\nStore",Cola,S,1\r\n\r\n${bad}\r\n`, 5],
    ["a full-width space line", `${HEADER}\n${ok}\n\u3000\n${bad}\n`, 4],
    ["a bad record spanning lines", `${HEADER}\n\n"Main\nStore",Cola,S,abc\n`, 3],
    ["Korean text and a BOM", `\uFEFF${HEADER}\n본점,콜라,S1,1\n\n본점,콜라,S2,abc\n`, 4],
  ])("CSV with %s", async (_label, content, line) => {
    expect(await errorOf(content)).toContain(`row ${line} `);
  });

  it("CSV duplicate and cell length errors", async () => {
    expect(await errorOf(`${HEADER}\n${ok}\n\n${ok}\n`)).toContain("row 4 ");
    const long = "x".repeat(10_001);
    expect(await errorOf(`${HEADER}\n\n\n${long},Cola,S,1\n`)).toContain("row 4 column store");
  });

  it("XLSX with blank rows", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("s");
    sheet.getRow(1).values = HEADER.split(",");
    sheet.getRow(2).values = ["Main Store", "Cola", "SKU-OK", 1];
    sheet.getRow(6).values = ["Main Store", "Cola", "SKU-BAD", "abc"];
    const file = join(dir, "inventory.xlsx");
    await workbook.xlsx.writeFile(file);
    await expect(parseInventoryFile(file, new Date(T0))).rejects.toThrow(/row 6 /);
  });
});
