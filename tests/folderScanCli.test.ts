/**
 * The branch-mode CLI must be able to preview without any sending settings (README "4. Run a
 * Preview"). Runs the real entry point in a child process with a hand-built environment, so that a
 * developer's DATABASE_URL, RESEND_API_KEY or SEND_MODE can never leak in (guardrails 1 and 2).
 */
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const CLI = resolve("src/agent/folderScan.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("retail-mcp-scan CLI without a Resend key", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-cli-"));
    await mkdir(join(dir, "watch"));
    await writeFile(
      join(dir, "watch", "inventory.csv"),
      "store,product,sku,stock_qty\nMain Store,Piattos,SKU-CHIPS,1\n",
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function scan(env: Record<string, string>, ...args: string[]) {
    return run(process.execPath, ["--import", TSX, CLI, ...args], {
      cwd: dir,
      env: {
        PATH: process.env["PATH"] ?? "",
        TMPDIR: dir,
        CSV_WATCH_DIR: join(dir, "watch"),
        CSV_SNAPSHOT_DIR: join(dir, "snapshot"),
        ...env,
      },
    });
  }

  it.each([
    ["dry_run (default)", {}, []],
    ["dry_run with --confirm", { SEND_MODE: "dry_run" }, ["--confirm"]],
    ["live without --confirm", { SEND_MODE: "live" }, []],
  ])(
    "previews the alerts: %s",
    async (_label, env, args) => {
      const { stdout } = await scan(env, ...args);
      expect(stdout).toContain("Piattos");
      expect(stdout).toContain("status=dry_run");
    },
    60_000,
  );

  it("writes the snapshot under CSV_SNAPSHOT_FILE_NAME", async () => {
    await scan({ CSV_SNAPSHOT_FILE_NAME: "snapshot-downtown.csv" });
    expect(await readdir(join(dir, "snapshot"))).toEqual(["snapshot-downtown.csv"]);
  }, 60_000);

  it("HQ mode warns about a threshold that differs between branch files", async () => {
    await mkdir(join(dir, "collect"));
    const header = "store,product,sku,stock_qty,low_stock_threshold\n";
    await writeFile(join(dir, "collect", "a.csv"), `${header}Main,Cola,SKU-COLA,10,8\n`, "utf8");
    await writeFile(join(dir, "collect", "b.csv"), `${header}North,Cola,SKU-COLA,5,3\n`, "utf8");

    const { stderr } = await scan({
      CSV_MODE: "consolidated",
      CSV_COLLECT_DIR: join(dir, "collect"),
    });

    expect(stderr).toContain(
      'sku "SKU-COLA" has different low_stock_threshold values (8 in a.csv; 3 in b.csv)',
    );
    expect(stderr).toContain("3 is stored now");
  }, 60_000);

  it("an SCM failure with nothing low on stock ends with exit code 1", async () => {
    await writeFile(
      join(dir, "watch", "inventory.csv"),
      "store,product,sku,stock_qty\nMain Store,Water,SKU-W,100\n",
      "utf8",
    );
    await mkdir(join(dir, "scm"));
    await writeFile(join(dir, "scm", "receipts.csv"), "wrong,columns\n1,2\n", "utf8");

    await expect(scan({ SCM_RECEIPTS_DIR: join(dir, "scm") })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("SCM receipts processing failed") as string,
      stdout: expect.stringContaining("status=dry_run") as string,
    });
  }, 60_000);

  it("a real send (live + --confirm) still fails before scanning without the key", async () => {
    await expect(scan({ SEND_MODE: "live" }, "--confirm")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("RESEND_API_KEY is not set") as string,
    });
    // Nothing was scanned: the snapshot folder was never created.
    await expect(access(join(dir, "snapshot"))).rejects.toThrow();
  }, 60_000);
});
