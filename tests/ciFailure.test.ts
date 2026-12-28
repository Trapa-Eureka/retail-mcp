import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** scripts/ciFailure.mjs, run as the "Report what failed" step of ci.yml runs it. */
describe("ciFailure — the reason of a failed CI job in one line", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-ci-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function report(outcomes: Record<string, string>): Promise<string> {
    const steps = Object.fromEntries(
      Object.entries(outcomes).map(([id, outcome]) => [id, { outcome, outputs: {} }]),
    );
    const output = join(dir, "output");
    execFileSync(process.execPath, ["scripts/ciFailure.mjs"], {
      stdio: "ignore",
      env: {
        PATH: process.env["PATH"],
        RUNNER_TEMP: dir,
        STEPS: JSON.stringify(steps),
        OUTPUT_KEY: "macos_latest_20",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
      },
    });
    return readFile(output, "utf8");
  }

  const results = (testResults: unknown[]) =>
    writeFile(join(dir, "test-results.json"), JSON.stringify({ testResults }));

  it("names the first failed test with its message, on one line of limited length", async () => {
    const failed = (title: string) => ({
      status: "failed",
      title,
      failureMessages: ["Error: CPU 12000ms\nevil=1\n    at x"],
    });
    await results([
      { name: "/w/tests/ok.test.ts", status: "passed", assertionResults: [{ status: "passed" }] },
      {
        name: "/w/tests/slow.test.ts",
        status: "failed",
        assertionResults: [failed("is fast — ".repeat(30)), failed("b")],
      },
    ]);
    const out = await report({ install: "success", test: "failure", verify_pack: "skipped" });
    expect(out).toMatch(
      /^macos_latest_20=\[macos_latest_20: test slow\.test\.ts \(\+1\): CPU 12000ms \| is fast/,
    );
    expect(out.trimEnd().split("\n")).toHaveLength(1);
    expect(out.length).toBeLessThan(140);
  });

  it("reports a test file that could not be loaded", async () => {
    await results([
      { name: "/w/a.test.ts", status: "failed", message: "Cannot find x", assertionResults: [] },
    ]);
    expect(await report({ test: "failure" })).toContain("test a.test.ts: Cannot find x");
  });

  it("names the file when a beforeAll hook failed, which leaves its tests skipped", async () => {
    await results([
      {
        name: "/w/a.test.ts",
        status: "failed",
        message: "",
        assertionResults: [{ status: "skipped", title: "t", failureMessages: [] }],
      },
    ]);
    expect(await report({ test: "failure" })).toContain(
      "test a.test.ts: a hook or the import failed",
    );
  });

  it("tells a run that was cut off from an error outside the tests", async () => {
    expect(await report({ test: "cancelled" })).toContain("test cancelled no test results");
    await results([]);
    expect(await report({ test: "failure" })).toContain("no failed test");
  });

  it("gives the last line of verify:pack, without npm's own lines", async () => {
    await writeFile(join(dir, "verify-pack.log"), "=== 2) ===\nserver broke\nnpm error code 1\n\n");
    expect(await report({ test: "success", verify_pack: "failure" })).toContain(
      "verify_pack server broke]",
    );
  });

  it("covers a failure before any step with an id, and steps without details", async () => {
    expect(await report({})).toContain("checkout or setup");
    expect(await report({ install: "failure" })).toContain("macos_latest_20: install]");
  });

  it("ci.yml passes every matrix combination on to the main-failure job", async () => {
    const yaml = await readFile(".github/workflows/ci.yml", "utf8");
    expect(yaml).toContain("os: [ubuntu-latest, macos-latest]\n        node: [20, 22]");
    for (const key of [
      "ubuntu_latest_20",
      "ubuntu_latest_22",
      "macos_latest_20",
      "macos_latest_22",
    ]) {
      expect(yaml).toContain(`${key}: \${{ steps.failure.outputs.${key} }}`);
      expect(yaml).toContain(`needs.test.outputs.${key} }}`);
    }
  });
});
