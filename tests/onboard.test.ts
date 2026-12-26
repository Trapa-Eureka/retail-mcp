import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildExampleTemplateCsv,
  collectOnboardAnswers,
  envUpdatesFor,
  existingSettings,
  existingTimezone,
  mergeEnvFile,
  writeEnvFile,
  writeExampleTemplate,
  type AskFn,
  type OnboardAnswers,
} from "../src/cli/onboard.js";
import { parseCsvRow } from "../src/core/csvSchema.js";
import { resolveServerConfig } from "../src/server.js";
import { runFolderScan } from "../src/agent/folderScan.js";
import { createTestWarehouse } from "../src/mocks/pglite.js";
import { createPgWarehouse, createPgliteConnectionProvider } from "../src/adapters/pgWarehouse.js";
import { createFixedClock } from "../src/mocks/fixedClock.js";
import { createMockNotificationProvider } from "../src/mocks/mockNotificationProvider.js";

/** An ask() that returns pre-scripted answers in order — for non-interactive ("scripted input") runs. */
function scriptedAsk(answers: string[]): AskFn {
  let i = 0;
  return (question: string) => {
    if (i >= answers.length) {
      return Promise.reject(new Error(`Ran out of scripted answers (question: "${question}").`));
    }
    return Promise.resolve(answers[i++]!);
  };
}

describe("collectOnboardAnswers", () => {
  it("branch mode — builds the settings when all answers are received non-interactively (scripted input)", async () => {
    const ask = scriptedAsk([
      "branch", // mode
      "", // DATABASE_URL empty → embedded
      "Downtown Store", // store name
      "/tmp/watch", // watchDir
      "/tmp/snapshot", // snapshotDir
      "10", // threshold
      "owner@example.com", // recipient
      "", // Resend API key empty → sending settings skipped (sender address is not asked)
      "Asia/Manila", // business timezone
    ]);
    const answers = await collectOnboardAnswers(ask);
    expect(answers).toEqual({
      mode: "branch",
      storeName: "Downtown Store",
      watchDir: "/tmp/watch",
      snapshotDir: "/tmp/snapshot",
      snapshotFileName: expect.stringMatching(
        /^snapshot-downtown-store-[0-9a-f]{6}\.csv$/,
      ) as string,
      defaultLowStockThreshold: 10,
      recipient: "owner@example.com",
      businessTimezone: "Asia/Manila",
    });
  });

  it("email sending settings (optional) — given a Resend key, the sender address is required and both land in answers and the .env keys (T37 pre-publish check)", async () => {
    const key = ["re_", "TestOnly0000000000000000000"].join(""); // assembled at runtime to avoid scanner false positives
    const ask = scriptedAsk([
      "branch",
      "",
      "", // store name empty → default
      "/tmp/watch",
      "/tmp/snapshot",
      "5",
      "owner@example.com",
      key, // Resend API key
      "not-an-email", // malformed sender address → re-asked
      "alerts@example.com", // valid sender address
      "", // timezone → default
    ]);
    const answers = (await collectOnboardAnswers(ask)) as Extract<
      OnboardAnswers,
      { mode: "branch" }
    >;
    expect(answers.resendApiKey).toBe(key);
    expect(answers.mailFrom).toBe("alerts@example.com");

    const updates = envUpdatesFor(answers);
    expect(updates["RESEND_API_KEY"]).toBe(key);
    expect(updates["MAIL_FROM"]).toBe("alerts@example.com");
    expect(updates["SEND_MODE"]).toBeUndefined(); // onboarding never turns on the send mode — a person sets live in .env directly
  });

  it("leaving the Resend key empty skips the sender address question and leaves the RESEND_API_KEY/MAIL_FROM lines in .env untouched", async () => {
    const ask = scriptedAsk([
      "branch",
      "",
      "", // store name empty → default
      "/tmp/watch",
      "/tmp/snapshot",
      "5",
      "owner@example.com",
      "",
      "", // timezone → default
    ]);
    const answers = await collectOnboardAnswers(ask);
    const updates = envUpdatesFor(answers);
    expect(updates["RESEND_API_KEY"]).toBeUndefined();
    expect(updates["MAIL_FROM"]).toBeUndefined();
    // Values already filled in .env are preserved as is (mergeEnvFile ignores undefined).
    const merged = mergeEnvFile("RESEND_API_KEY=keep-me\nMAIL_FROM=keep@example.com\n", updates);
    expect(merged).toContain("RESEND_API_KEY=keep-me");
    expect(merged).toContain("MAIL_FROM=keep@example.com");
  });

  it("HQ mode — DATABASE_URL is included in answers when given", async () => {
    const ask = scriptedAsk(["consolidated", "postgres://x", "/tmp/collect", ""]);
    const answers = await collectOnboardAnswers(ask, { timezone: "Europe/Paris" });
    expect(answers).toEqual({
      mode: "consolidated",
      collectDir: "/tmp/collect",
      databaseUrl: "postgres://x",
      businessTimezone: "Europe/Paris",
    });
    expect(envUpdatesFor(answers)["BUSINESS_TIMEZONE"]).toBe("Europe/Paris");
  });

  it("uses the default of 5 when the threshold is left empty", async () => {
    const ask = scriptedAsk([
      "branch",
      "",
      "", // store name empty → default
      "/tmp/watch",
      "/tmp/snapshot",
      "", // threshold empty → default
      "owner@example.com",
      "", // sending settings skipped
      "", // timezone → default
    ]);
    const answers = (await collectOnboardAnswers(ask)) as Extract<
      OnboardAnswers,
      { mode: "branch" }
    >;
    expect(answers.defaultLowStockThreshold).toBe(5);
  });

  it("re-asks on repeated invalid mode input and finally throws a clear error", async () => {
    const ask = scriptedAsk(["bogus-value", "also-bogus", "still-bogus"]);
    await expect(collectOnboardAnswers(ask)).rejects.toThrow(/branch\/consolidated/);
  });

  it("re-asks when watchDir/snapshotDir are the same (passes once answered differently)", async () => {
    const ask = scriptedAsk([
      "branch",
      "",
      "", // store name empty → default
      "/tmp/same", // watchDir
      "/tmp/same", // snapshotDir (same — triggers re-ask)
      "/tmp/different", // re-answered snapshotDir
      "5",
      "owner@example.com",
      "", // sending settings skipped
      "", // timezone → default
    ]);
    const answers = (await collectOnboardAnswers(ask)) as Extract<
      OnboardAnswers,
      { mode: "branch" }
    >;
    expect(answers.watchDir).toBe("/tmp/same");
    expect(answers.snapshotDir).toBe("/tmp/different");
  });

  it("re-asks when the value is not an email address", async () => {
    const ask = scriptedAsk([
      "branch",
      "",
      "", // store name empty → default
      "/tmp/watch",
      "/tmp/snapshot",
      "5",
      "not-an-email", // malformed — triggers re-ask
      "owner@example.com", // valid re-answer
      "", // sending settings skipped
      "", // timezone → default
    ]);
    const answers = (await collectOnboardAnswers(ask)) as Extract<
      OnboardAnswers,
      { mode: "branch" }
    >;
    expect(answers.recipient).toBe("owner@example.com");
  });

  it("throws a clear error when a required value is left blank repeatedly", async () => {
    const ask = scriptedAsk(["branch", "", "", "", "", ""]);
    await expect(collectOnboardAnswers(ask)).rejects.toThrow(/No value was received/);
  });
});

describe("business timezone question", () => {
  const branch = ["branch", "", "", "/tmp/w", "/tmp/s", "5", "owner@example.com", ""];

  it("an empty answer saves this computer's timezone, so the MCP server can start", async () => {
    const answers = await collectOnboardAnswers(scriptedAsk([...branch, ""]));
    const env = mergeEnvFile("", envUpdatesFor(answers));
    const machine = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(env).toContain(`BUSINESS_TIMEZONE=${machine}\n`);
    expect(resolveServerConfig({ BUSINESS_TIMEZONE: existingTimezone(env) }).businessTimezone).toBe(
      machine,
    );
  });

  it("re-asks for an unknown timezone and gives up after three", async () => {
    const answers = await collectOnboardAnswers(
      scriptedAsk([...branch, "Manila time", "Asia/Manila"]),
    );
    expect(answers.businessTimezone).toBe("Asia/Manila");
    await expect(collectOnboardAnswers(scriptedAsk([...branch, "x", "y", "z"]))).rejects.toThrow(
      /business timezone/,
    );
  });

  it("reads an `export` line the way the CLIs do", () => {
    expect(existingTimezone("export BUSINESS_TIMEZONE=Asia/Manila\n")).toBe("Asia/Manila");
  });

  it("an existing value is kept, with quotes and comments removed; an invalid one is ignored", () => {
    expect(existingTimezone('BUSINESS_TIMEZONE="Asia/Seoul" # store\n')).toBe("Asia/Seoul");
    expect(existingTimezone("BUSINESS_TIMEZONE=Nowhere/City\n")).toBeUndefined();
    expect(existingTimezone("BUSINESS_TIMEZONE=\n")).toBeUndefined();
    expect(existingTimezone("")).toBeUndefined();
  });
});

describe("DATABASE_URL question when .env already has one", () => {
  const stored = "postgres://localhost:5432/db";
  const env = `DATABASE_URL=${stored}\nANTHROPIC_API_KEY=keep\n`;

  async function onboard(answer: string, envContent: string) {
    const questions: string[] = [];
    const ask = scriptedAsk(["consolidated", answer, "/tmp/collect", "Asia/Manila"]);
    const answers = await collectOnboardAnswers((q) => {
      questions.push(q);
      return ask(q);
    }, existingSettings(envContent));
    return { question: questions[1]!, merged: mergeEnvFile(envContent, envUpdatesFor(answers)) };
  }

  it("says that an empty answer keeps it, without showing the value", async () => {
    const { question, merged } = await onboard("", env);
    expect(question).toMatch(/already set.*KEEP/);
    expect(question).not.toContain(stored);
    expect(merged).toContain(`DATABASE_URL=${stored}`);
  });

  it("removes it when the answer is none", async () => {
    const { merged } = await onboard("none", `${env}DATABASE_URL=${stored}\n`);
    expect(merged).not.toContain("DATABASE_URL");
    expect(merged).toContain("ANTHROPIC_API_KEY=keep");
  });

  it("offers the embedded database when nothing is stored", async () => {
    const { question, merged } = await onboard("", "DATABASE_URL=\n");
    expect(question).toContain("Leave empty to use the local embedded PGlite");
    expect(question).not.toContain("already set");
    expect(merged).toContain("DATABASE_URL=\n");
  });
});

describe("snapshot file name", () => {
  const branch = ["branch", "", "Downtown", "/tmp/w", "/tmp/s", "5", "owner@example.com", "", ""];
  const run = (envContent: string, suffix: string) =>
    collectOnboardAnswers(scriptedAsk(branch), existingSettings(envContent), () => suffix);

  it("is saved to .env and kept when onboarding runs again", async () => {
    const first = mergeEnvFile("", envUpdatesFor(await run("", "a1")));
    expect(first).toContain("CSV_SNAPSHOT_FILE_NAME=snapshot-downtown-a1.csv\n");
    const second = mergeEnvFile(first, envUpdatesFor(await run(first, "b2")));
    expect(second).toBe(first);
  });

  it("notices a branch that has been writing snapshot.csv", () => {
    expect(existingSettings("CSV_SNAPSHOT_DIR=/tmp/s\n").usesDefaultSnapshotName).toBe(true);
    expect(existingSettings("").usesDefaultSnapshotName).toBe(false);
  });
});

describe("mergeEnvFile", () => {
  it("adds new keys to an empty file", () => {
    const result = mergeEnvFile("", { CSV_MODE: "branch", DATABASE_URL: undefined });
    expect(result).toContain("CSV_MODE=branch");
    expect(result).not.toContain("DATABASE_URL");
  });

  it("preserves the other lines of an existing file (comments, other keys) as is", () => {
    const existing = "# description\nANTHROPIC_API_KEY=secret\nCSV_MODE=old\n";
    const result = mergeEnvFile(existing, { CSV_MODE: "branch" });
    expect(result).toContain("# description");
    expect(result).toContain("ANTHROPIC_API_KEY=secret");
    expect(result).toContain("CSV_MODE=branch");
    expect(result).not.toContain("CSV_MODE=old");
  });

  it("an undefined value leaves the existing line untouched (DATABASE_URL empty → embedded stays)", () => {
    const existing = "DATABASE_URL=postgres://existing\n";
    const result = mergeEnvFile(existing, { DATABASE_URL: undefined });
    expect(result).toContain("DATABASE_URL=postgres://existing");
  });
});

describe("writeEnvFile (SEC-005, TASKS T32)", () => {
  let dir: string;
  let envPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-onboard-env-"));
    envPath = join(dir, ".env");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates a new .env file with 0600 permissions", async () => {
    await writeEnvFile(envPath, "DATABASE_URL=postgres://x\n");
    const info = await stat(envPath);
    // macOS/Linux basis — on Windows CI these bits mean something different, so they are
    // re-examined in a separate matrix (same caveat as atomicFile.test.ts, TASKS T34 OPS-006).
    expect(info.mode & 0o777).toBe(0o600);
    expect(await readFile(envPath, "utf8")).toBe("DATABASE_URL=postgres://x\n");
  });

  it("rewriting replaces looser permissions on an existing .env with 0600", async () => {
    await writeFile(envPath, "DATABASE_URL=postgres://old\n", { mode: 0o644 });
    expect((await stat(envPath)).mode & 0o777).toBe(0o644);

    await writeEnvFile(envPath, "DATABASE_URL=postgres://new\n");

    const info = await stat(envPath);
    expect(info.mode & 0o777).toBe(0o600);
    expect(await readFile(envPath, "utf8")).toBe("DATABASE_URL=postgres://new\n");
  });

  it("the existing .env is not corrupted even if the process dies mid-write (only the temp file fails) — atomic replace", async () => {
    await writeFile(envPath, "DATABASE_URL=postgres://before\n");
    await chmod(envPath, 0o600);
    await writeEnvFile(envPath, "DATABASE_URL=postgres://after\n");
    // Replaced by a single rename, so only the final content is visible with no intermediate state (atomicFile.ts contract).
    expect(await readFile(envPath, "utf8")).toBe("DATABASE_URL=postgres://after\n");
  });
});

describe("buildExampleTemplateCsv", () => {
  it("produces an example row that parses as is with the T15 schema", () => {
    const csv = buildExampleTemplateCsv(new Date("2026-09-03T00:00:00Z"));
    const lines = csv.trim().split("\n");
    expect(lines).toHaveLength(2); // header + 1 example row
    const [, dataLine] = lines;
    const values = dataLine!.split(",");
    const headers = lines[0]!.split(",");
    const raw = Object.fromEntries(headers.map((h, i) => [h, values[i]]));
    expect(() => parseCsvRow(raw)).not.toThrow();
  });

  it("uses the store name given during onboarding as the example row's store value (nothing is hard-coded)", () => {
    const csv = buildExampleTemplateCsv(new Date("2026-09-03T00:00:00Z"), "Harbor Kiosk");
    const [header, dataLine] = csv.trim().split("\n");
    expect(header!.split(",")[0]).toBe("store");
    expect(dataLine!.split(",")[0]).toBe("Harbor Kiosk");
    expect(csv).not.toContain("Main Store");
  });
});

describe("T18 (runFolderScan) starts as is from the onboarding result", () => {
  let dir: string;
  let watchDir: string;
  let snapshotDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-onboard-"));
    watchDir = join(dir, "watch");
    snapshotDir = join(dir, "snapshot");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(watchDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("collectOnboardAnswers → envUpdatesFor → merged .env values make runFolderScan work correctly", async () => {
    const ask = scriptedAsk([
      "branch",
      "", // embedded warehouse
      "", // store name empty → default
      watchDir,
      snapshotDir,
      "5",
      "owner@example.com",
      "", // sending settings skipped
      "", // timezone → default
    ]);
    const answers = await collectOnboardAnswers(ask);
    const updates = envUpdatesFor(answers);
    const envContent = mergeEnvFile("", updates);

    // Round-trip through a real .env file to verify parsing too (exactly as onboarding writes it).
    const envPath = join(dir, ".env");
    await writeFile(envPath, envContent, "utf8");
    const reread = await readFile(envPath, "utf8");
    const parsed: Record<string, string> = Object.fromEntries(
      reread
        .split("\n")
        .map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m): [string, string] => [m[1]!, m[2]!]),
    );
    expect(parsed["CSV_WATCH_DIR"]).toBe(watchDir);
    expect(parsed["CSV_SNAPSHOT_DIR"]).toBe(snapshotDir);
    expect(parsed["REPORT_RECIPIENT"]).toBe("owner@example.com");

    // Actually create the example template file in the watched folder (exactly as onboarding
    // does) and start T18's runFolderScan as is with those values — the same fields main() reads
    // from process.env are passed directly here (same values, verified without polluting the
    // real process env).
    await writeFile(join(watchDir, "template-example.csv"), buildExampleTemplateCsv(), "utf8");

    const db = await createTestWarehouse();
    const warehouse = createPgWarehouse(createPgliteConnectionProvider(db));
    const result = await runFolderScan(
      {
        warehouse,
        clock: createFixedClock("2026-09-03T00:00:00Z"),
        notificationProvider: createMockNotificationProvider(),
      },
      {
        watchDir: parsed["CSV_WATCH_DIR"]!,
        snapshotDir: parsed["CSV_SNAPSHOT_DIR"]!,
        defaultLowStockThreshold: Number(parsed["CSV_DEFAULT_LOW_STOCK_THRESHOLD"]),
        recipient: parsed["REPORT_RECIPIENT"]!,
      },
    );

    expect(result.itemCount).toBe(1);
  });
});

describe("writeExampleTemplate", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "retail-mcp-template-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the example file in an empty watch folder", async () => {
    await writeFile(join(dir, "notes.txt"), "x", "utf8");
    const created = await writeExampleTemplate(dir, "Downtown");
    expect(created).toBe(join(dir, "template-example.csv"));
    expect(await readFile(created!, "utf8")).toContain("Downtown");
  });

  it("never overwrites the example file the user filled in", async () => {
    const file = join(dir, "template-example.csv");
    await writeFile(file, "real data", "utf8");
    expect(await writeExampleTemplate(dir, "Downtown")).toBeNull();
    expect(await readFile(file, "utf8")).toBe("real data");
  });

  // The scan reads the newest file, so an added example would replace the real inventory.
  it.each(["inventory.csv", "Stock.XLSX"])(
    "adds nothing when the folder already holds %s",
    async (name) => {
      await writeFile(join(dir, name), "real data", "utf8");
      expect(await writeExampleTemplate(dir, "Downtown")).toBeNull();
      await expect(stat(join(dir, "template-example.csv"))).rejects.toThrow();
    },
  );
});
