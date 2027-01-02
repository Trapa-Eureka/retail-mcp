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

// Starting a process is what a slow runner is slowest at, so the repository is made with two of them
// (one git command per commit and tag took 13, and over 60s on a simulated slow runner). Same limit
// as the CLI tests (cleanupCli, folderScanCli).
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const run = promisify(execFile);
const STEP = "- name: Verify that the tagged commit is on main";

async function workflow(): Promise<string> {
  return readFile(".github/workflows/release.yml", "utf8");
}

const WHO = "t <t@example.invalid> 0 +0000";

/**
 * Input of `git fast-import`. main: one, then the merge of feature (on-main-tip, an annotated tag);
 * feature: one commit that main has only through the merge; unmerged: one commit on top of main.
 */
const HISTORY = `
commit refs/heads/main
mark :1
committer ${WHO}
data 3
one
reset refs/tags/on-main-old
from :1

commit refs/heads/feature
mark :2
committer ${WHO}
data 12
feature work
from :1
reset refs/tags/side-of-merge
from :2

commit refs/heads/main
mark :3
committer ${WHO}
data 5
merge
from :1
merge :2
tag on-main-tip
from :3
tagger ${WHO}
data 9
annotated
reset refs/remotes/origin/main
from :3

commit refs/heads/unmerged
mark :4
committer ${WHO}
data 10
not merged
from :3
reset refs/tags/off-main
from :4

done
`.trimStart();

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

/** With the message: a failed `git checkout` (a tag missing from HISTORY) also exits with 1. */
const REJECTED = {
  code: 1,
  stdout: expect.stringContaining("is not a commit on main") as string,
};

describe("release.yml — the tag must point at a commit on main", () => {
  let dir: string;

  const env = () => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_REF_NAME: "v1.0.0",
  });
  const git = (...args: string[]) => run("git", args, { cwd: dir, env: env() });

  async function runStep(ref: string) {
    await git("checkout", "-q", ref);
    return run("bash", ["-e", "-c", stepScript(await workflow())], { cwd: dir, env: env() });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-release-"));
    await git("init", "-q", "-b", "main");
    const imported = run("git", ["fast-import", "--quiet", "--done"], { cwd: dir, env: env() });
    imported.child.stdin?.end(HISTORY);
    await imported;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["on-main-tip", "on-main-old"])("passes for %s", async (ref) => {
    await expect(runStep(ref)).resolves.toBeDefined();
  });

  it.each(["off-main", "side-of-merge"])("fails for %s", async (ref) => {
    await expect(runStep(ref)).rejects.toMatchObject(REJECTED);
  });

  it("fails when origin/main is not available", async () => {
    await git("update-ref", "-d", "refs/remotes/origin/main");
    await expect(runStep("on-main-tip")).rejects.toMatchObject(REJECTED);
  });

  it("fetches the full history and checks before installing or publishing", async () => {
    const yaml = await workflow();
    expect(yaml).toMatch(/uses: actions\/checkout@.*\n\s+with:\n(\s+#.*\n)*\s+fetch-depth: 0/);
    expect(yaml.indexOf(STEP)).toBeGreaterThan(-1);
    expect(yaml.indexOf(STEP)).toBeLessThan(yaml.indexOf("- run: npm ci"));
  });
});
