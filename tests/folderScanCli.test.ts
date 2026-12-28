/**
 * The branch-mode CLI must be able to preview without any sending settings (README "4. Run a
 * Preview"). Runs the real entry point in a child process with a hand-built environment, so that a
 * developer's DATABASE_URL, RESEND_API_KEY or SEND_MODE can never leak in (guardrails 1 and 2).
 */
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { envUpdatesFor, mergeEnvFile, writeEnvFile } from "../src/cli/onboard.js";

const run = promisify(execFile);
const CLI = resolve("src/agent/folderScan.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("CLIs read .env from the run folder", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-dotenv-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function runIn(entry: string, env: Record<string, string> = {}) {
    return run(process.execPath, ["--import", TSX, resolve(entry)], {
      cwd: dir,
      env: { PATH: process.env["PATH"] ?? "", TMPDIR: dir, ...env },
    });
  }

  it("scans with only what onboarding saved, and the shell still wins", async () => {
    // "#" in a folder name must survive the write/read round trip.
    const watch = join(dir, "Store #2", "watch");
    await mkdir(watch, { recursive: true });
    await writeFile(
      join(watch, "inventory.csv"),
      "store,product,sku,stock_qty\nMain Store,Piattos,SKU-CHIPS,1\n",
      "utf8",
    );
    const content = mergeEnvFile("RETAIL_MCP_DATA_DIR=\nSCM_RECEIPTS_DIR=\n", {
      ...envUpdatesFor({
        mode: "branch",
        storeName: "Main Store",
        watchDir: watch,
        snapshotDir: join(dir, "Store #2", "snapshot"),
        snapshotFileName: "snapshot.csv",
        defaultLowStockThreshold: 5,
        recipient: "owner@example.com",
        businessTimezone: "Asia/Manila",
      }),
      // Live in the file alone must not send: --confirm is still required (guardrail 1).
      SEND_MODE: "live",
    });
    await writeEnvFile(join(dir, ".env"), content);

    const { stdout } = await runIn("src/agent/folderScan.ts");
    expect(stdout).toContain("Piattos");
    expect(stdout).toContain("status=dry_run");

    await expect(
      runIn("src/agent/folderScan.ts", { CSV_WATCH_DIR: join(dir, "elsewhere") }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("elsewhere") as string });
  }, 60_000);

  it("the MCP server ignores a settings file without CSV_MODE (another project's)", async () => {
    await writeFile(join(dir, ".env"), "BUSINESS_TIMEZONE=Asia/Manila\n", "utf8");
    await expect(runIn("src/server.ts")).rejects.toMatchObject({
      stderr: expect.stringContaining("BUSINESS_TIMEZONE is not set") as string,
    });
  }, 60_000);

  // It applies without a confirmation step, so a connection string left in the file must not be
  // enough (CLAUDE.md guardrail 5).
  it("npm run migrate does not take DATABASE_URL from the file, and says so", async () => {
    await writeFile(join(dir, ".env"), "DATABASE_URL=postgres://localhost:1/shop\n", "utf8");
    await expect(runIn("scripts/migrate.ts")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("npm run migrate does not read .env") as string,
    });
  }, 60_000);

  // An unreadable file (here: a symlink loop) proves each bin loads it, without touching DB or
  // network.
  it.each([
    "src/agent/folderScan.ts",
    "src/agent/reorder.ts",
    "src/cli/migrate.ts",
    "src/server.ts",
  ])(
    "%s loads .env on startup",
    async (entry) => {
      await symlink(".env", join(dir, ".env"));
      await expect(runIn(entry)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Could not read .env") as string,
      });
    },
    60_000,
  );
});

describe("retail-mcp-reorder CLI without a Resend key", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-reorder-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function reorder(env: Record<string, string>, ...args: string[]) {
    return run(process.execPath, ["--import", TSX, resolve("src/agent/reorder.ts"), ...args], {
      cwd: dir,
      env: {
        PATH: process.env["PATH"] ?? "",
        TMPDIR: dir,
        BUSINESS_TIMEZONE: "Asia/Manila",
        ...env,
      },
    });
  }

  it.each([
    ["dry_run with --confirm", { SEND_MODE: "dry_run" }, ["--confirm"]],
    ["live without --confirm", { SEND_MODE: "live" }, []],
  ])(
    "runs a preview: %s",
    async (_label, env, args) => {
      const { stdout } = await reorder(env, ...args);
      expect(stdout).toContain("Reorder agent run complete");
    },
    60_000,
  );

  it("a real send (live + --confirm) still fails without the key", async () => {
    await expect(reorder({ SEND_MODE: "live" }, "--confirm")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("RESEND_API_KEY is not set") as string,
    });
  }, 60_000);
});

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

  it("an HQ scan with a branch file that fails ends with exit code 1", async () => {
    await writeFile(join(dir, "watch", "broken.csv"), "wrong,columns\n1,2\n", "utf8");

    await expect(
      scan({ CSV_MODE: "consolidated", CSV_COLLECT_DIR: join(dir, "watch") }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("failed: broken.csv") as string,
      stdout: expect.stringContaining("1 succeeded, 1 failed") as string,
    });
  }, 60_000);

  // Without a key no provider can be built, so nothing can be sent; the message shows that a
  // failure found before the scan reaches the failure email step in a real send run only.
  it("tries to email a setting error found before the scan, in a branch send run only", async () => {
    const stderrOf = async (
      args: string[],
      extra: Record<string, string> = {},
    ): Promise<string> => {
      const env = {
        PATH: process.env["PATH"] ?? "",
        TMPDIR: dir,
        CSV_WATCH_DIR: join(dir, "watch"),
        SEND_MODE: "live",
        REPORT_RECIPIENT: "owner@example.com",
        ...extra,
      };
      return run(process.execPath, ["--import", TSX, CLI, ...args], { cwd: dir, env }).then(
        (r) => r.stderr,
        (err: { stderr: string }) => err.stderr,
      );
    };

    const tried = "Cannot email the scan failure";
    expect(await stderrOf(["--confirm"])).toContain(tried);
    expect(await stderrOf([])).not.toContain(tried);
    expect(await stderrOf(["--confirm"], { CSV_MODE: "consolidated" })).not.toContain(tried);
  }, 120_000);

  it("a real send (live + --confirm) still fails before scanning without the key", async () => {
    await expect(scan({ SEND_MODE: "live" }, "--confirm")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("RESEND_API_KEY is not set") as string,
    });
    // Nothing was scanned: the snapshot folder was never created.
    await expect(access(join(dir, "snapshot"))).rejects.toThrow();
  }, 60_000);
});
