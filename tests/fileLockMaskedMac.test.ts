import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireFileLock, FileLockBusyError } from "../src/adapters/fileLock.js";

/** macOS can hand every process this address instead of the real one, on every Mac alike. */
const MASKED = "02:00:00:00:00:00";
const REAL = "aa:aa:aa:aa:aa:aa";

describe("fileLock — a masked MAC address", () => {
  let dir: string;
  let target: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-masked-"));
    target = join(dir, "data");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const holderPid = async (): Promise<number> =>
    (JSON.parse(await readFile(`${target}.lock`, "utf8")) as { pid: number }).pid;

  const lockBy = async (hostname: string, machineId: string, hostId: string): Promise<void> => {
    await acquireFileLock(target, { hostname, machineId, hostId, pid: 4242 });
  };

  const takeOver = (hostname: string, machineId: string, hostId: string) =>
    acquireFileLock(target, { hostname, machineId, hostId, isAlive: () => false });

  it("never makes another Mac's lock look like this one's", async () => {
    await lockBy("other-mac", MASKED, "other");

    await expect(takeOver("this-mac", MASKED, "this")).rejects.toBeInstanceOf(FileLockBusyError);
    expect(await holderPid()).toBe(4242);
  });

  it.each([
    ["the lock", MASKED, REAL],
    ["this process", REAL, MASKED],
  ])("stays busy when only %s has the masked value", async (_case, written, reading) => {
    await lockBy("same-name", written, "other");

    await expect(takeOver("same-name", reading, "this")).rejects.toBeInstanceOf(FileLockBusyError);
  });

  it("reclaims a dead lock when both are masked and the hostname matches", async () => {
    await lockBy("this-mac", MASKED, "other");

    await takeOver("this-mac", MASKED, "this");
    expect(await holderPid()).toBe(process.pid);
  });

  it("reclaims a dead lock after a hostname change when the host id matches", async () => {
    await lockBy("office.local", MASKED, "this");

    await takeOver("home.local", MASKED, "this");
    expect(await holderPid()).toBe(process.pid);
  });
});
