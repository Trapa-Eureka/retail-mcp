/**
 * Checks on a real machine that the file lock of a dead process is still reclaimed after the
 * network changed (`src/adapters/hostId.ts`). Unit tests can only fake the MAC address and the
 * hostname.
 *
 *   node --import tsx scripts/lockNetworkCheck.ts hold <dir> [--stay]
 *   (change the network: another Wi-Fi, a VPN, or a new MAC address)
 *   node --import tsx scripts/lockNetworkCheck.ts check <dir> [--expect-busy]
 *
 * <dir> is a scratch directory, never a real data directory. `hold` takes the lock and exits
 * without releasing it, like a crashed process; with `--stay` it stays alive until killed.
 * `check` expects to take that lock over, or with `--expect-busy` to be refused.
 * Exit codes: 0 the expected result, 1 failure, 2 nothing was proven because the network change
 * did not alter how the lock is judged. CI runs it on Linux (ci.yml, `linux-lock-network`).
 */
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import {
  acquireFileLock,
  FileLockBusyError,
  type FileLockOptions,
} from "../src/adapters/fileLock.js";
import { isMainModule } from "../src/adapters/mainModule.js";

export interface CheckResult {
  exitCode: 0 | 1 | 2;
  message: string;
}

interface Holder {
  pid: number;
  hostId?: string;
}

/** `overrides` is for tests only. */
export async function holdLock(dir: string, overrides: FileLockOptions = {}): Promise<CheckResult> {
  await acquireFileLock(dir, overrides);
  const holder = await readHolder(dir);
  if (holder.hostId === undefined) {
    return {
      exitCode: 1,
      message:
        "No host id on this machine (virtual Mac, Windows, ...): a lock left here must be " +
        "deleted by hand after a network change.",
    };
  }
  return { exitCode: 0, message: `Lock taken by process ${holder.pid}.` };
}

async function readHolder(dir: string): Promise<Holder> {
  return JSON.parse(await readFile(`${await realpath(dir)}.lock`, "utf8")) as Holder;
}

async function isBusy(dir: string, opts: FileLockOptions): Promise<boolean> {
  try {
    await (await acquireFileLock(dir, opts)).release();
    return false;
  } catch (err) {
    if (err instanceof FileLockBusyError) return true;
    throw err;
  }
}

/** `overrides` is for tests only. */
export async function checkLock(
  dir: string,
  expectBusy = false,
  overrides: FileLockOptions = {},
): Promise<CheckResult> {
  if (!existsSync(`${await realpath(dir)}.lock`)) {
    return { exitCode: 1, message: "No lock to check: run `hold` on this directory first." };
  }
  // Control: without the host id, and with the holder taken for dead, only the MAC address and
  // hostname judgement can refuse. If it does not, the network change proves nothing. The control
  // gets the lock in that case, so the check has to start again from `hold`.
  const networkChanged = await isBusy(dir, { ...overrides, hostId: null, isAlive: () => false });
  if (!networkChanged) {
    return {
      exitCode: 2,
      message:
        "Nothing proven: the MAC address and hostname are judged the same as when the lock was " +
        "taken. Change the network differently and start again from `hold`.",
    };
  }
  const busy = await isBusy(dir, overrides);
  if (busy === expectBusy) {
    return {
      exitCode: 0,
      message: busy
        ? "busy: the lock was kept after the network change."
        : "reclaimed: the dead process's lock was taken over after the network change.",
    };
  }
  return {
    exitCode: 1,
    message: busy
      ? "FAILED: busy. The holder is still running, or the lock is taken for another machine's " +
        "(a reboot, or a MAC address change together with a changed hostname on Linux)."
      : "FAILED: the lock of a process that should be running was taken over.",
  };
}

async function main(): Promise<void> {
  const [command, dir, flag] = process.argv.slice(2);
  if ((command !== "hold" && command !== "check") || dir === undefined) {
    throw new Error("Usage: lockNetworkCheck.ts hold <dir> [--stay] | check <dir> [--expect-busy]");
  }
  const result =
    command === "hold" ? await holdLock(dir) : await checkLock(dir, flag === "--expect-busy");
  console.log(result.message);
  process.exitCode = result.exitCode;
  // The timer only bounds a forgotten process.
  if (command === "hold" && flag === "--stay") setTimeout(() => {}, 120_000);
}

if (isMainModule(import.meta.url)) {
  await main();
}
