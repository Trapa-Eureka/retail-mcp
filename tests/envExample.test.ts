import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const example = readFileSync(join(root, ".env.example"), "utf8");

/** Variables that `src` reads by a literal name: `process.env["X"]`, `env.X`. */
function variablesReadBySource(): string[] {
  const names = new Set<string>();
  const src = join(root, "src");
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) continue;
    const code = readFileSync(join(src, file), "utf8");
    for (const match of code.matchAll(/\benv(?:\[["']|\.)([A-Z][A-Z0-9_]+)/g)) {
      names.add(match[1]!);
    }
  }
  return [...names].sort();
}

describe(".env.example", () => {
  it("lists every environment variable that the source reads", () => {
    const names = variablesReadBySource();
    expect(names).toContain("CSV_SNAPSHOT_FILE_NAME");

    const missing = names.filter((name) => !new RegExp(`^${name}=`, "m").test(example));
    expect(missing).toEqual([]);
  });

  it("leaves CSV_SNAPSHOT_FILE_NAME empty, so copied files do not share one name", () => {
    expect(example).toMatch(/^CSV_SNAPSHOT_FILE_NAME=$/m);
  });
});
