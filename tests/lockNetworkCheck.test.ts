import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkLock, holdLock } from "../scripts/lockNetworkCheck.js";

/** The checker itself must not pass when nothing was checked. */
describe("lockNetworkCheck", () => {
  let dir: string;

  const before = { hostname: "office", machineId: "aa:aa:aa:aa:aa:aa", hostId: "this-pc" };
  const after = { hostname: "office", machineId: "bb:bb:bb:bb:bb:bb", hostId: "this-pc" };
  const dead = { ...before, pid: 4242 };
  const gone = { ...after, isAlive: () => false };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-netcheck-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}.lock`, { force: true });
  });

  it("passes when a dead process's lock is reclaimed after the change", async () => {
    expect((await holdLock(dir, dead)).exitCode).toBe(0);
    expect((await checkLock(dir, false, gone)).exitCode).toBe(0);
  });

  it("proves nothing when the network did not change", async () => {
    await holdLock(dir, dead);
    expect((await checkLock(dir, false, { ...before, isAlive: () => false })).exitCode).toBe(2);
  });

  it("keeps a live holder's lock, then reclaims the same lock once it has died", async () => {
    await holdLock(dir, dead);
    const live = { ...after, isAlive: () => true };
    expect((await checkLock(dir, true, live)).exitCode).toBe(0);
    expect((await checkLock(dir, false, live)).exitCode).toBe(1);
    expect((await checkLock(dir, false, gone)).exitCode).toBe(0);
  });

  it("fails when a lock that should have been kept is taken over", async () => {
    await holdLock(dir, dead);
    expect((await checkLock(dir, true, gone)).exitCode).toBe(1);
  });

  it("fails when the dead process's lock is taken for another machine's", async () => {
    await holdLock(dir, dead);
    expect((await checkLock(dir, false, { ...gone, hostId: "another-pc" })).exitCode).toBe(1);
  });

  it("fails when there is no lock to check", async () => {
    expect((await checkLock(dir, false, gone)).exitCode).toBe(1);
  });

  it("fails on a machine without a host id", async () => {
    expect((await holdLock(dir, { ...dead, hostId: null })).exitCode).toBe(1);
  });
});
