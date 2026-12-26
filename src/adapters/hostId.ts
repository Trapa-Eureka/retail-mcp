/**
 * An identifier of this machine that does not change with the network it is on, used by the file
 * lock as **proof that two processes run on the same machine**. It never proves the opposite: a
 * lock whose id differs (or has none) is judged by MAC address and hostname as before. So it is
 * only returned where two machines cannot plausibly share it — whenever in doubt, undefined.
 * Windows is one such case: MachineGuid and computer name are both copied with a cloned disk or
 * container image, and none of it has been verified there.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname as osHostname } from "node:os";

export interface HostIdSources {
  platform: NodeJS.Platform;
  run: (file: string, args: string[]) => string;
  readFile: (path: string) => string;
  readLink: (path: string) => string;
  hostname: () => string;
}

const systemSources: HostIdSources = {
  platform: process.platform,
  run: (file, args) =>
    execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }),
  readFile: (path) => readFileSync(path, "utf8"),
  readLink: (path) => readlinkSync(path),
  hostname: osHostname,
};

function rawHostId(sources: HostIdSources): string | undefined {
  switch (sources.platform) {
    case "darwin": {
      // Absolute path: cron's PATH has no /usr/sbin.
      const out = sources.run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
      // Cloned virtual machines can carry the same UUID, so only Apple's own hardware model
      // names count ("VirtualMac2,1", "VMware20,1" and the like do not).
      if (!/"model" = <"i?Mac/.test(out)) return undefined;
      const uuid = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(out)?.[1];
      return uuid === undefined ? undefined : `darwin:${uuid}`;
    }
    case "linux": {
      // /etc/machine-id is copied along with a disk or container image; the boot id is not. The
      // PID namespace keeps containers that share one kernel apart. After a reboot this proves
      // nothing and the MAC judgement applies.
      const bootId = sources.readFile("/proc/sys/kernel/random/boot_id").trim();
      const pidNamespace = sources.readLink("/proc/self/ns/pid");
      return bootId === "" ? undefined : `linux:${bootId}:${pidNamespace}:${sources.hostname()}`;
    }
    default:
      return undefined;
  }
}

/** Hashed, so that the lock file does not expose a hardware identifier. Never throws. */
export function resolveHostId(sources: HostIdSources = systemSources): string | undefined {
  try {
    const raw = rawHostId(sources);
    return raw === undefined ? undefined : createHash("sha256").update(raw).digest("hex");
  } catch {
    return undefined;
  }
}

let cached: { hostId: string | undefined } | undefined;

export function defaultGetHostId(): string | undefined {
  cached ??= { hostId: resolveHostId() };
  return cached.hostId;
}
