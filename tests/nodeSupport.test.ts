import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

/**
 * The Node.js version we promise (`engines.node`) must be accepted by every package that gets
 * installed together with ours — otherwise an `engine-strict` install fails on a version the README
 * calls supported. A dependency update can raise that bar without any change to our own code; when
 * this fails, pin the lockfile to a release that still supports our floor, or raise the floor on
 * purpose. It checks the locked tree (`npm ci`), not what a user's npm resolves for the tarball.
 */

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const engines = z.object({ node: z.string().optional() }).optional();
const manifest = z.object({ engines: z.object({ node: z.string() }) });
const lockfile = z.object({
  packages: z.record(z.string(), z.object({ dev: z.boolean().optional(), engines })),
});

type Version = [number, number, number];

/**
 * Lowest version of a lower-bound-only range (`>=22.12.0`, `>= 0.8`, `>=10.x`, `*`). Any other form
 * (`^20`, `<23`, ...) returns null: it does not cover every version from some point upwards.
 */
function lowerBound(range: string): Version | null {
  if (range.trim() === "*") return [0, 0, 0];
  const m = /^>=\s*(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/.exec(range.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]) || 0, Number(m[3]) || 0];
}

const atMost = (a: Version, b: Version): boolean =>
  (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) <= 0;

/** Whether `range` accepts `floor` and every later version. */
const acceptsFrom = (range: string, floor: Version): boolean =>
  range.split("||").some((alternative) => {
    const min = lowerBound(alternative);
    return min !== null && atMost(min, floor);
  });

const declared = manifest.parse(JSON.parse(read("package.json"))).engines.node;
const floor = lowerBound(declared) ?? [0, 0, 0];
const locked = lockfile.parse(JSON.parse(read("package-lock.json"))).packages;

describe("supported Node.js range", () => {
  it("is a plain lower bound, mirrored in the lockfile", () => {
    expect(lowerBound(declared)).not.toBeNull();
    expect(locked[""]?.engines?.node).toBe(declared);
  });

  it("is accepted by every installed (non-dev) dependency", () => {
    const rejecting = Object.entries(locked)
      .filter(([path, pkg]) => path !== "" && !pkg.dev && pkg.engines?.node !== undefined)
      .filter(([, pkg]) => !acceptsFrom(pkg.engines?.node ?? "", floor))
      .map(([path, pkg]) => `${path} requires node ${pkg.engines?.node ?? ""}`);

    expect(rejecting).toEqual([]);
  });

  it("is the version the README and CLAUDE.md state", () => {
    const stated = floor[1] === 0 ? String(floor[0]) : `${floor[0]}.${floor[1]}`;
    expect(read("README.md")).toContain(`Node.js ${stated} or later`);
    expect(read("CLAUDE.md")).toContain(`Node.js ${stated}+`);
  });

  it("starts the CI test matrix at the same major", () => {
    const matrix = /^\s+node: \[([\d, ]+)\]$/m.exec(read(".github/workflows/ci.yml"));
    const majors = (matrix?.[1] ?? "").split(",").map(Number);

    expect(matrix).not.toBeNull();
    expect(Math.min(...majors)).toBe(floor[0]);
  });
});
