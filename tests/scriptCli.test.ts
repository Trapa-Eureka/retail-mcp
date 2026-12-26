import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Runs the repository-only scripts (`npm run cleanup`, `npm run migrate`) as real processes. */

// Makes every socket fail the way Node reports a refused multi-address host (empty message), so
// no connection leaves the child process.
const REFUSE_CONNECTIONS = `data:text/javascript,${encodeURIComponent(`
  import net from "node:net";
  net.Socket.prototype.connect = function () {
    const refused = new AggregateError([new Error("connect ECONNREFUSED 127.0.0.1:5432")], "");
    process.nextTick(() => this.destroy(Object.assign(refused, { code: "ECONNREFUSED" })));
    return this;
  };
`)}`;

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function runScript(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "--import", REFUSE_CONNECTIONS, script],
      { cwd: REPO_ROOT, env: { ...process.env, ...env } },
      (err, _stdout, stderr) => {
        resolve({ code: err === null ? 0 : Number(err.code), stderr });
      },
    );
  });
}

describe("repository scripts", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-script-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["scripts/cleanup.ts", "scripts/migrate.ts"])(
    "%s says why the database could not be reached",
    async (script) => {
      const result = await runScript(script, {
        DATABASE_URL: "postgres://localhost:5432/shop",
        CLEANUP_RETENTION_DAYS: "90",
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("ECONNREFUSED");
    },
  );

  it.each(["0.001", "1.5", "0", "-1", "abc"])(
    "cleanup refuses CLEANUP_RETENTION_DAYS=%s before opening a database",
    async (days) => {
      const result = await runScript("scripts/cleanup.ts", {
        DATABASE_URL: "",
        RETAIL_MCP_DATA_DIR: join(dir, "data"),
        CLEANUP_RETENTION_DAYS: days,
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`CLEANUP_RETENTION_DAYS is invalid: "${days}"`);
    },
  );
});
