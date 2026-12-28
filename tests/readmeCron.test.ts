/**
 * Runs the README's cron register/remove commands against a stand-in `crontab` that keeps its
 * table in a temporary file — the real crontab of the machine is never touched.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const blocks = [...readFileSync("README.md", "utf8").matchAll(/```bash\n([\s\S]*?)```/g)].map(
  (match) => match[1]!,
);

function commandFor(name: string, kind: "register" | "remove"): string {
  const found = blocks.filter(
    (block) =>
      block.includes("crontab -") &&
      block.includes(name) &&
      block.includes('echo "0 ') === (kind === "register"),
  );
  expect(found).toHaveLength(1);
  return found[0]!;
}

const OTHERS = [
  "MAILTO=me@example.com",
  "15 3 * * * /usr/bin/backup --confirm",
  'cd ~/retail-mcp-hq && "/n/node" "/n/retail-mcp-scan" --confirm',
];

describe.skipIf(process.platform === "win32")("README cron commands", () => {
  let dir: string;
  let table: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-cron-"));
    table = join(dir, "table");
    const stub = async (name: string, body: string) => {
      await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(dir, name), 0o755);
    };
    await stub(
      "crontab",
      `if [ -n "$CRONTAB_DENIED" ] && [ "$1" = -l ]; then echo "crontab: permission denied" >&2; exit 1; fi
if [ "$1" = -l ]; then
  [ -f "${table}" ] || { echo "crontab: no crontab for me" >&2; exit 1; }
  cat "${table}"
else
  cat > "${table}"
fi`,
    );
    await stub("node", "exit 0");
    await stub("retail-mcp-scan", "exit 0");
    await stub("retail-mcp-reorder", "exit 0");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (command: string, env: Record<string, string> = {}): string =>
    execFileSync("/bin/sh", ["-c", `${command}\ntrue`], {
      env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, ...env },
      encoding: "utf8",
    });
  const lines = (): string[] =>
    readFileSync(table, "utf8")
      .split("\n")
      .filter((line) => line !== "");

  it.each([
    ["retail-mcp-scan", "0 7 * * *", "--confirm >> ~/retail-mcp/scan.log 2>&1"],
    ["retail-mcp-reorder", "0 7 * * 1", "--sync --confirm >> ~/retail-mcp/reorder.log 2>&1"],
  ])("registers %s once, keeps other jobs and removes only its line", async (name, when, tail) => {
    const ours = `${when} cd ~/retail-mcp && "${join(dir, "node")}" "${join(dir, name)}" ${tail}`;
    await writeFile(table, `${OTHERS.join("\n")}\n`);

    run(commandFor(name, "register"));
    run(commandFor(name, "register"));
    expect(lines()).toEqual([...OTHERS, ours]);

    run(commandFor(name, "remove"));
    expect(lines()).toEqual(OTHERS);
  });

  it("works without an existing crontab and replaces a line added by hand", async () => {
    run(commandFor("retail-mcp-scan", "register"));
    expect(lines()).toHaveLength(1);

    await writeFile(table, "0 9 * * * cd ~/retail-mcp && retail-mcp-scan --confirm >> x.log\n");
    run(commandFor("retail-mcp-scan", "register"));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^0 7 /);

    run(commandFor("retail-mcp-scan", "remove"));
    expect(lines()).toEqual([]);
  });

  it("changes nothing when the crontab cannot be read or the command is not found", async () => {
    await writeFile(table, `${OTHERS.join("\n")}\n`);
    for (const kind of ["register", "remove"] as const) {
      run(commandFor("retail-mcp-scan", kind), { CRONTAB_DENIED: "1" });
      expect(lines()).toEqual(OTHERS);
    }

    await rm(join(dir, "retail-mcp-scan"));
    expect(run(commandFor("retail-mcp-scan", "register"))).toContain("NOT registered");
    expect(lines()).toEqual(OTHERS);
    expect(existsSync(table)).toBe(true);
  });
});
