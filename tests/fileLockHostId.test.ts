import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireFileLock, FileLockBusyError } from "../src/adapters/fileLock.js";
import {
  commandEnv,
  resolveHostId,
  systemSources,
  type HostIdSources,
} from "../src/adapters/hostId.js";

/** The MAC address and, on macOS, the hostname follow the network the PC is on. */
describe("fileLock — the same PC after a network change", () => {
  let dir: string;
  let target: string;

  const before = { hostname: "office.local", machineId: "aa:aa:aa:aa:aa:aa", hostId: "this-pc" };
  const after = { hostname: "home.local", machineId: "bb:bb:bb:bb:bb:bb", hostId: "this-pc" };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-hostid-"));
    target = join(dir, "data");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const lockContent = async (): Promise<{ pid: number; hostId?: string }> =>
    JSON.parse(await readFile(`${target}.lock`, "utf8")) as { pid: number; hostId?: string };

  it("reclaims a dead process's lock although MAC and hostname both changed", async () => {
    await acquireFileLock(target, { ...before, pid: 4242 });

    const lock = await acquireFileLock(target, { ...after, isAlive: () => false });

    expect(await lockContent()).toMatchObject({ pid: process.pid, hostId: "this-pc" });
    await lock.release();
  });

  it("never takes over a live process's lock on the strength of the host id", async () => {
    await acquireFileLock(target, { ...before, pid: 4242 });

    await expect(acquireFileLock(target, { ...after, isAlive: () => true })).rejects.toBeInstanceOf(
      FileLockBusyError,
    );
    expect((await lockContent()).pid).toBe(4242);
  });

  it("stays busy when the host ids differ as well as the MAC", async () => {
    await acquireFileLock(target, { ...before, pid: 4242 });

    await expect(
      acquireFileLock(target, { ...after, hostId: "another-pc", isAlive: () => false }),
    ).rejects.toBeInstanceOf(FileLockBusyError);
  });

  it.each([
    ["neither side has a host id", null, null],
    ["the lock was written without one (older version, VM)", null, "this-pc"],
    ["this process has none", "this-pc", null],
  ])("stays busy on a different MAC when %s", async (_case, written, reading) => {
    await acquireFileLock(target, { ...before, hostId: written, pid: 4242 });

    await expect(
      acquireFileLock(target, { ...after, hostId: reading, isAlive: () => false }),
    ).rejects.toBeInstanceOf(FileLockBusyError);
    expect((await lockContent()).pid).toBe(4242);
  });

  it("records a host id by default only as an opaque hash", async () => {
    const lock = await acquireFileLock(target);
    const { hostId } = await lockContent();
    // Undefined where the platform gives no trustworthy identifier (for example a macOS VM).
    if (hostId !== undefined) expect(hostId).toMatch(/^[0-9a-f]{64}$/);
    await lock.release();
  });
});

describe("resolveHostId", () => {
  const uuid = "01234567-89AB-CDEF-0123-456789ABCDEF";
  const sources = (over: Partial<HostIdSources>): HostIdSources => ({
    platform: "linux",
    run: () => "",
    readFile: () => "boot-1\n",
    readLink: () => "pid:[1]",
    hostname: () => "pc",
    ...over,
  });
  const mac = (model: string, id = uuid): HostIdSources =>
    sources({
      platform: "darwin",
      run: () => `  "model" = <"${model}">\n  "IOPlatformUUID" = "${id}"\n`,
      hostname: () => `changes-with-the-network-${Math.random()}`,
    });

  it("macOS: follows the hardware UUID, whatever the hostname is", () => {
    expect(resolveHostId(mac("Mac16,7"))).toBeDefined();
    expect(resolveHostId(mac("Mac16,7"))).toBe(resolveHostId(mac("Mac16,7")));
    expect(resolveHostId(mac("MacBookPro18,1"))).toBe(resolveHostId(mac("Mac16,7")));
    expect(resolveHostId(mac("iMac21,1"))).toBeDefined();
  });

  it("macOS: gives no id inside a virtual machine, whose clones share the UUID", () => {
    expect(resolveHostId(mac("VirtualMac2,1"))).toBeUndefined();
    expect(resolveHostId(mac("VMware20,1"))).toBeUndefined();
  });

  it("linux: differs after a reboot, between containers and between hostnames", () => {
    const base = resolveHostId(sources({}));
    expect(base).toBeDefined();
    expect(resolveHostId(sources({ readFile: () => "boot-2\n" }))).not.toBe(base);
    expect(resolveHostId(sources({ readLink: () => "pid:[2]" }))).not.toBe(base);
    expect(resolveHostId(sources({ hostname: () => "other" }))).not.toBe(base);
  });

  const guid = "01234567-89ab-cdef-0123-456789abcdef";
  const win = (out: string, name = "pc"): HostIdSources =>
    sources({ platform: "win32", run: () => out, hostname: () => name });

  it("windows: differs after a reboot, between cloned installs and between computer names", () => {
    const base = resolveHostId(win(`${guid}|638700000000000001\r\n`));
    expect(base).toBeDefined();
    expect(resolveHostId(win(`${guid}|638700000000000001`))).toBe(base);
    expect(resolveHostId(win(`${guid}|638700000000000002`))).not.toBe(base);
    expect(resolveHostId(win(`${guid.replace("0", "f")}|638700000000000001`))).not.toBe(base);
    expect(resolveHostId(win(`${guid}|638700000000000001`, "other"))).not.toBe(base);
  });

  it.each(["container", "", `${guid}|`, "|638700000000000001", `WARNING\n${guid}|1`])(
    "windows: gives no id for the output %j",
    (out) => {
      expect(resolveHostId(win(out))).toBeUndefined();
    },
  );

  it("windows: drops an inherited PSModulePath, however it is spelled", () => {
    const env = { PSModulePath: "a", psmodulepath: "b", Path: "c" };
    expect(commandEnv(env, "win32")).toEqual({ Path: "c" });
    expect(commandEnv(env, "linux")).toBe(env);
  });

  // Runs in the Windows CI job only: the real PowerShell query, which the fakes above cannot check.
  it.runIf(process.platform === "win32")(
    "windows: the real query gives the same id twice",
    () => {
      // What PowerShell said (without the MachineGuid), so that a failure in CI can be diagnosed.
      let said = "not run";
      const run: HostIdSources["run"] = (file, args) => {
        try {
          const out = systemSources.run(file, args);
          said = out.replace(/[0-9a-f-]{36}/i, "<guid>");
          return out;
        } catch (err) {
          said = String(err);
          throw err;
        }
      };
      const first = resolveHostId({ ...systemSources, run });
      expect(first, said).toMatch(/^[0-9a-f]{64}$/);
      expect(resolveHostId()).toBe(first);
    },
    30_000,
  );

  it("is undefined, never an error, when the platform gives nothing usable", () => {
    const fail = (): never => {
      throw new Error("ENOENT");
    };
    expect(resolveHostId(sources({ readFile: fail }))).toBeUndefined();
    expect(resolveHostId(sources({ readFile: () => "\n" }))).toBeUndefined();
    expect(resolveHostId(sources({ platform: "darwin", run: fail }))).toBeUndefined();
    expect(resolveHostId(sources({ platform: "win32", run: fail }))).toBeUndefined();
    expect(resolveHostId(sources({ platform: "freebsd" }))).toBeUndefined();
  });
});
