import { readFileSync } from "node:fs";
import { z } from "zod";

const manifest = z.object({ version: z.string() });

/**
 * The version in our own `package.json`, so it is never written a second time. The relative path
 * works from both `src/adapters/` and `dist/adapters/`, and npm always puts `package.json` in the
 * tarball.
 */
export function readPackageVersion(): string {
  const content = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return manifest.parse(JSON.parse(content)).version;
}
