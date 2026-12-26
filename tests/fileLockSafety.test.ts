import { readdirSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireFileLock, FileLockBusyError } from "../src/adapters/fileLock.js";
import { createWarehouseFromEnv } from "../src/adapters/warehouseFactory.js";

const deadLock = (pid: number): string =>
  JSON.stringify({
    pid,
    acquiredAt: "2026-09-01T00:00:00.000Z",
    hostname: hostname(),
    nonce: `nonce-${pid}`,
  });

describe("fileLock — two processes must never both hold one data directory", () => {
  let dir: string;
  let target: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-locksafety-"));
    target = join(dir, "data");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a trailing slash names the same lock", async () => {
    const lock = await acquireFileLock(target);
    await expect(acquireFileLock(`${target}/`)).rejects.toBeInstanceOf(FileLockBusyError);
    await lock.release();
  });

  it("a symlink to the data directory names the same lock", async () => {
    await mkdir(target);
    await symlink(target, join(dir, "link"));
    const lock = await acquireFileLock(target);
    await expect(acquireFileLock(join(dir, "link"))).rejects.toBeInstanceOf(FileLockBusyError);
    await lock.release();
  });

  it("does not delete a lock that replaced the stale one while it was being judged", async () => {
    await writeFile(`${target}.lock`, deadLock(111));
    await expect(
      acquireFileLock(target, {
        isAlive: (pid) => {
          if (pid !== 111) return true;
          // Another process reclaims the stale lock right here, between our read and our delete.
          writeFileSync(`${target}.lock`, deadLock(555));
          return false;
        },
      }),
    ).rejects.toMatchObject({ holderPid: 555 });
    expect(await readFile(`${target}.lock`, "utf8")).toBe(deadLock(555));
  });

  it("leaves no helper file behind after reclaiming a stale lock", async () => {
    await writeFile(`${target}.lock`, deadLock(111));
    const lock = await acquireFileLock(target, { isAlive: () => false });
    await lock.release();
    expect(readdirSync(dir)).toEqual(["data"]);
  });

  it("names the leftover reclaim file when a stale lock cannot be reclaimed", async () => {
    await writeFile(`${target}.lock`, deadLock(111));
    await writeFile(`${target}.lock.reclaim`, "");
    await expect(acquireFileLock(target, { isAlive: () => false })).rejects.toThrow(
      /data\.lock\.reclaim/,
    );
  });

  it("waits for a lock file that another process has created but not yet written", async () => {
    await writeFile(`${target}.lock`, "");
    setTimeout(() => writeFileSync(`${target}.lock`, deadLock(555)), 20);
    await expect(acquireFileLock(target, { isAlive: () => true })).rejects.toBeInstanceOf(
      FileLockBusyError,
    );
  });

  it.skipIf(process.platform === "win32")(
    "a live holder is not judged dead because the second process has another locale or TZ",
    async () => {
      // Stand-in for `ps -o lstart=`, whose date text follows the caller's LC_ALL and TZ.
      const bin = join(dir, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "ps"), '#!/bin/sh\necho "started $TZ $LC_ALL"\n');
      await chmod(join(bin, "ps"), 0o755);
      const saved = { PATH: process.env["PATH"], TZ: process.env["TZ"], LC: process.env["LC_ALL"] };
      const restore = (key: string, value: string | undefined): void => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      try {
        process.env["PATH"] = `${bin}${delimiter}${saved.PATH ?? ""}`;
        process.env["TZ"] = "Asia/Manila";
        process.env["LC_ALL"] = "ko_KR.UTF-8";
        const lock = await acquireFileLock(target, { isAlive: () => true });
        process.env["TZ"] = "UTC";
        process.env["LC_ALL"] = "en_US.UTF-8";
        await expect(acquireFileLock(target, { isAlive: () => true })).rejects.toBeInstanceOf(
          FileLockBusyError,
        );
        await lock.release();
      } finally {
        restore("PATH", saved.PATH);
        restore("TZ", saved.TZ);
        restore("LC_ALL", saved.LC);
      }
    },
  );

  it("a blank RETAIL_MCP_DATA_DIR keeps the data on disk instead of in memory", async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const handle = await createWarehouseFromEnv({ env: { RETAIL_MCP_DATA_DIR: "" } });
      await handle.close();
      expect(readdirSync(join(dir, ".retail-mcp", "data"))).toContain("PG_VERSION");
    } finally {
      process.chdir(cwd);
    }
  });
});
