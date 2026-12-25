import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEnvFile } from "../src/adapters/loadEnvFile.js";
import { collectOnboardAnswers } from "../src/cli/onboard.js";
import { formatEnvValue, parseEnvFile } from "../src/core/envFile.js";

describe("parseEnvFile", () => {
  it("reads assignments, skipping comments and empty values", () => {
    const content = [
      "\uFEFF# comment",
      "A=1",
      "export B = two words ",
      'C="quoted # not a comment" # comment',
      "D=value # comment",
      "E=Store#2",
      "F=",
      'G=""',
      "H=   # comment",
      "not a line",
      'J="dry_run" # or "live"',
      "I=postgres://u:p@localhost/db?sslmode=require",
    ].join("\r\n");

    expect(parseEnvFile(content)).toEqual({
      A: "1",
      B: "two words",
      C: "quoted # not a comment",
      D: "value",
      E: "Store#2",
      J: "dry_run",
      I: "postgres://u:p@localhost/db?sslmode=require",
    });
  });

  it.each([
    "/plain/path",
    "/Users/a/Store #2",
    "#leading",
    '"already quoted"',
    'say "hi" # x',
    "C:\\data\\new",
  ])("reads back what formatEnvValue wrote: %s", (value) => {
    expect(parseEnvFile(`K=${formatEnvValue(value)}`)).toEqual({ K: value });
  });
});

describe("loadEnvFile", () => {
  it("does nothing when there is no file", () => {
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(join(homedir(), "no-such-dir-retail-mcp", ".env"), env);
    expect(env).toEqual({});
  });

  describe("with a file", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "retail-mcp-env-"));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("treats a directory of that name as no file", () => {
      const env: NodeJS.ProcessEnv = {};
      loadEnvFile(dir, env);
      expect(env).toEqual({});
    });

    it("skips a file without the required key (MCP server in someone else's project)", async () => {
      const file = join(dir, "settings");
      const env: NodeJS.ProcessEnv = {};

      await writeFile(file, "DATABASE_URL=postgres://other-project/db\n", "utf8");
      loadEnvFile(file, env, { onlyWithKey: "CSV_MODE" });
      expect(env).toEqual({});

      await writeFile(file, "CSV_MODE=branch\nSEND_MODE=dry_run\n", "utf8");
      loadEnvFile(file, env, { onlyWithKey: "CSV_MODE" });
      expect(env).toEqual({ CSV_MODE: "branch", SEND_MODE: "dry_run" });
    });
  });
});

describe("onboarding folder answers", () => {
  it("expands a leading ~, which .env readers would take literally", async () => {
    const answers = ["consolidated", "", "~/retail-mcp/collect"];
    const result = await collectOnboardAnswers(() => Promise.resolve(answers.shift() ?? ""));
    expect(result).toMatchObject({ collectDir: join(homedir(), "retail-mcp", "collect") });
  });
});
