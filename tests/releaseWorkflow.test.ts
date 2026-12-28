/**
 * Runs the "tagged commit is on main" step of release.yml against a throwaway repository, so that a
 * tag on an unmerged commit cannot publish by mistake. No network.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every test starts about 15 git processes, most of them in beforeEach, and starting a process is
// what a slow runner is slowest at. Same limit as the CLI tests (cleanupCli, folderScanCli).
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const run = promisify(execFile);
const STEP = "- name: Verify that the tagged commit is on main";

async function workflow(): Promise<string> {
  return readFile(".github/workflows/release.yml", "utf8");
}

/** The `run: |` block of the step, without YAML indentation. */
function stepScript(yaml: string): string {
  const lines = yaml.slice(yaml.indexOf(STEP)).split("\n");
  const start = lines.findIndex((l) => l.trim() === "run: |") + 1;
  const indent = lines[start]!.search(/\S/);
  const body: string[] = [];
  for (const line of lines.slice(start)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

describe("release.yml — the tag must point at a commit on main", () => {
  let dir: string;

  const env = () => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GITHUB_REF_NAME: "v1.0.0",
  });
  const git = (...args: string[]) => run("git", args, { cwd: dir, env: env() });
  const commit = (message: string) => git("commit", "--allow-empty", "-q", "-m", message);

  async function runStep(ref: string) {
    await git("checkout", "-q", ref);
    return run("bash", ["-e", "-c", stepScript(await workflow())], { cwd: dir, env: env() });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-release-"));
    await git("init", "-q", "-b", "main");
    await commit("one");
    await git("tag", "on-main-old");
    await git("checkout", "-q", "-b", "feature");
    await commit("feature work");
    await git("tag", "side-of-merge");
    await git("checkout", "-q", "main");
    await git("merge", "-q", "--no-ff", "-m", "merge", "feature");
    await git("tag", "-a", "on-main-tip", "-m", "annotated");
    await git("checkout", "-q", "-b", "unmerged");
    await commit("not merged");
    await git("tag", "off-main");
    await git("update-ref", "refs/remotes/origin/main", "main");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["on-main-tip", "on-main-old"])("passes for %s", async (ref) => {
    await expect(runStep(ref)).resolves.toBeDefined();
  });

  it.each(["off-main", "side-of-merge"])("fails for %s", async (ref) => {
    await expect(runStep(ref)).rejects.toMatchObject({ code: 1 });
  });

  it("fails when origin/main is not available", async () => {
    await git("update-ref", "-d", "refs/remotes/origin/main");
    await expect(runStep("on-main-tip")).rejects.toMatchObject({ code: 1 });
  });

  it("fetches the full history and checks before installing or publishing", async () => {
    const yaml = await workflow();
    expect(yaml).toMatch(/uses: actions\/checkout@.*\n\s+with:\n(\s+#.*\n)*\s+fetch-depth: 0/);
    expect(yaml.indexOf(STEP)).toBeGreaterThan(-1);
    expect(yaml.indexOf(STEP)).toBeLessThan(yaml.indexOf("- run: npm ci"));
  });
});
