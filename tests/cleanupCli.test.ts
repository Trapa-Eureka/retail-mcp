/**
 * `npm run cleanup` deletes rows, so it must show which database it is about to touch and must
 * pick up the same settings file as the other commands. No network: the warehouse is injected, or
 * the child process uses an embedded PGlite in a temporary folder.
 */
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../scripts/cleanup.js";
import { loadEnvFile } from "../src/adapters/loadEnvFile.js";
import type { WarehouseHandle } from "../src/adapters/warehouseFactory.js";
import { describeTarget } from "../src/cli/migrate.js";

const run = promisify(execFile);
const CLI = resolve("scripts/cleanup.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("cleanup CLI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints the external target, without credentials, before any delete", async () => {
    const events: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      events.push(line);
    });
    const remove = (name: string) => () => {
      events.push(name);
      return Promise.resolve(0);
    };
    const handle = {
      warehouse: {
        deleteOldInventorySnapshots: remove("delete snapshots"),
        deleteOldAgentSendLog: remove("delete send log"),
      },
      close: () => Promise.resolve(),
    } as unknown as WarehouseHandle;

    await main(
      ["--confirm"],
      { DATABASE_URL: "postgres://owner:hunter2@localhost:6543/shop" },
      () => Promise.resolve(handle),
    );

    expect(events[0]).toBe("Target database: external Postgres (DATABASE_URL) localhost:6543/shop");
    expect(events.slice(1, 3)).toEqual(["delete snapshots", "delete send log"]);
    expect(events.join("\n")).not.toContain("hunter2");
  });

  it.each([
    ["postgres:owner:hunter2@localhost/shop", "could not parse"],
    ["postgres://owner:12/hunter2@localhost/shop", "could not parse"],
    ["postgres://owner:hunter2@localhost/shop?host=localhost&port=6000", "localhost:6000/shop"],
  ])("shows the target of %s without the password", (url, shown) => {
    const target = describeTarget(url);
    expect(target).toContain(shown);
    expect(target).not.toContain("hunter2");
  });

  it("lets a variable already set in the shell win over the settings file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "retail-mcp-cleanup-"));
    try {
      const file = join(dir, "settings");
      await writeFile(file, "DATABASE_URL=from-file\nCLEANUP_RETENTION_DAYS=30\n", "utf8");
      const env: NodeJS.ProcessEnv = { DATABASE_URL: "from-shell" };

      loadEnvFile(file, env);

      expect(env).toEqual({ DATABASE_URL: "from-shell", CLEANUP_RETENTION_DAYS: "30" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads the settings file in the run folder and names the database it uses", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "retail-mcp-cleanup-")));
    try {
      await writeFile(join(dir, ".env"), "RETAIL_MCP_DATA_DIR=from-settings\n", "utf8");

      const { stdout } = await run(process.execPath, ["--import", TSX, CLI], {
        cwd: dir,
        env: { PATH: process.env["PATH"] ?? "", TMPDIR: dir },
      });

      expect(stdout).toContain(`Target database: embedded PGlite ${join(dir, "from-settings")}`);
      expect(stdout).toContain("[dry-run]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
