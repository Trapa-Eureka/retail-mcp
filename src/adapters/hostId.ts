/**
 * An identifier of this machine that does not change with the network it is on, used by the file
 * lock as **proof that two processes run on the same machine**. It never proves the opposite: a
 * lock whose id differs (or has none) is judged by MAC address and hostname as before. So it is
 * only returned where two machines cannot plausibly share it — whenever in doubt, undefined.
 * MachineGuid and computer name alone are not such an id (both are copied with a cloned disk or
 * container image), so on Windows the time of the current boot is part of it.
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

/**
 * A PowerShell 7 parent hands its own module path down to Windows PowerShell 5.1, which can then
 * fail to load its modules. Without the variable 5.1 builds its default. Names ignore case there.
 */
export function commandEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
  );
}

export const systemSources: HostIdSources = {
  platform: process.platform,
  run: (file, args) =>
    execFileSync(file, args, {
      encoding: "utf8",
      // stderr is captured, not printed: it ends up in the thrown error only.
      stdio: ["ignore", "pipe", "pipe"],
      env: commandEnv(process.env),
      // PowerShell starts far slower than the other commands, above all on its first run.
      timeout: process.platform === "win32" ? 10_000 : 5000,
    }),
  readFile: (path) => readFileSync(path, "utf8"),
  readLink: (path) => readlinkSync(path),
  hostname: osHostname,
};

/**
 * Prints `<MachineGuid>|<boot time in UTC ticks>`. Inside a Windows container it prints neither:
 * containers share the host's boot time and there is no PID namespace to tell them apart. Single
 * quotes only, so that nothing needs escaping on the command line.
 */
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$control = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control'",
  "if ($null -ne $control.ContainerType) { 'container'; exit }",
  "$guid = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid",
  "$boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks",
  "[string]$guid + '|' + $boot",
].join("; ");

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
    case "win32": {
      // Absolute path, so that a powershell.exe in the run folder is never picked up.
      const powershell = `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const out = sources
        .run(powershell, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT])
        .trim();
      // As on Linux, a reboot changes the id and the MAC judgement applies from then on. Cloned
      // disks boot at different moments; only a VM resumed twice from one memory snapshot matches.
      // A step of the system clock may move the reported boot time too, which only loses the proof.
      return /^[0-9a-f-]{36}\|\d+$/i.test(out) ? `win32:${out}:${sources.hostname()}` : undefined;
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
