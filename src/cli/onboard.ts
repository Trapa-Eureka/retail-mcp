#!/usr/bin/env node
/**
 * Onboarding CLI (`npm run onboard`, TASKS T21) — asks for the branch/HQ mode, the watched
 * folder path, the low-stock threshold and recipient email, the warehouse choice
 * (embedded by default / `DATABASE_URL` optional) and the business timezone, saves them to `.env`, and in branch mode
 * creates an example CSV in the SPEC §12 fixed template inside the watched folder.
 *
 * npm package `bin` (TASKS T29, DESIGN §12.1) — `package.json.bin["retail-mcp-onboard"]`
 * points at the built `dist/cli/onboard.js`. When developing inside the repository, keep
 * using `npm run onboard` (runs the source directly via tsx).
 *
 * Question/answer collection (`collectOnboardAnswers`) and `.env` merging (`mergeEnvFile`)
 * are split out as pure functions — injecting `ask()` lets them be tested non-interactively
 * (with a script that pre-decides the answers) without a real terminal.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../adapters/atomicFile.js";
import { isMainModule } from "../adapters/mainModule.js";
import { formatEnvValue, parseEnvFile } from "../core/envFile.js";
import { exportSnapshotCsv } from "../core/snapshotExport.js";
import { branchSnapshotFileName } from "../core/snapshotFileName.js";

export type AskFn = (question: string) => Promise<string>;

async function askRequired(ask: AskFn, question: string, maxAttempts = 3): Promise<string> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const answer = (await ask(question)).trim();
    if (answer !== "") return answer;
    if (attempt < maxAttempts) {
      console.log("A value is required — please enter it again.");
    }
  }
  throw new Error(
    `No value was received for "${question}" after ${maxAttempts} attempts. Prepare the value and run again.`,
  );
}

async function askWithDefault(ask: AskFn, question: string, defaultValue: string): Promise<string> {
  const answer = (await ask(`${question} (default: ${defaultValue})`)).trim();
  return answer === "" ? defaultValue : answer;
}

async function askChoice<T extends string>(
  ask: AskFn,
  question: string,
  choices: readonly T[],
  maxAttempts = 3,
): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const raw = (await ask(`${question} (${choices.join("/")})`)).trim().toLowerCase();
    if ((choices as readonly string[]).includes(raw)) return raw as T;
    if (attempt < maxAttempts) {
      console.log(`"${raw}" is not a known value — please enter one of ${choices.join(" or ")}.`);
    }
  }
  throw new Error(
    `No valid value (${choices.join("/")}) was received for "${question}" after ${maxAttempts} attempts.`,
  );
}

function isLikelyEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

function isValidTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The value of `key` in `.env`, read the way the CLIs load it (`export `, quotes, comments, last line wins). */
function existingValue(envContent: string, key: string): string | undefined {
  return parseEnvFile(envContent)[key];
}

/** The BUSINESS_TIMEZONE already in `.env`. */
export function existingTimezone(envContent: string): string | undefined {
  const value = existingValue(envContent, "BUSINESS_TIMEZONE");
  return value !== undefined && isValidTimezone(value) ? value : undefined;
}

/** What an earlier run left in `.env` that changes what onboarding asks or writes. */
export interface ExistingSettings {
  timezone?: string;
  hasDatabaseUrl?: boolean;
  snapshotFileName?: string;
  /** A branch was set up before snapshot file names existed, so it has been writing snapshot.csv. */
  usesDefaultSnapshotName?: boolean;
}

export function existingSettings(envContent: string): ExistingSettings {
  const timezone = existingTimezone(envContent);
  const snapshotFileName = existingValue(envContent, "CSV_SNAPSHOT_FILE_NAME");
  return {
    ...(timezone !== undefined ? { timezone } : {}),
    hasDatabaseUrl: existingValue(envContent, "DATABASE_URL") !== undefined,
    ...(snapshotFileName !== undefined ? { snapshotFileName } : {}),
    usesDefaultSnapshotName:
      snapshotFileName === undefined && existingValue(envContent, "CSV_SNAPSHOT_DIR") !== undefined,
  };
}

/**
 * Asked last so that a piped script without an answer for it gets the default. The MCP server and
 * the reorder report refuse to start without BUSINESS_TIMEZONE.
 */
async function askTimezone(
  ask: AskFn,
  current: string | undefined,
  maxAttempts = 3,
): Promise<string> {
  // Undefined when the system timezone setting (TZ) is not one Intl knows.
  const machine = Intl.DateTimeFormat().resolvedOptions().timeZone as string | undefined;
  const fallback = current ?? machine;
  const question = "Business timezone of the store, e.g. Asia/Manila";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const answer =
      fallback === undefined
        ? (await ask(question)).trim()
        : await askWithDefault(
            ask,
            `${question} (this computer: ${machine ?? "unknown"})`,
            fallback,
          );
    if (isValidTimezone(answer)) return answer;
    if (attempt < maxAttempts) {
      console.log(`"${answer}" is not a known timezone — use a name such as Asia/Manila.`);
    }
  }
  throw new Error(
    `No valid business timezone was received after ${maxAttempts} attempts. Use an IANA name such as Asia/Manila and run again.`,
  );
}

// ── Answer collection (pure logic — only ask() is injected) ─────────────────

export interface BranchOnboardAnswers {
  mode: "branch";
  /**
   * Name of this store/branch as the user wants it to appear in reports. Store and product
   * names are data, not configuration: every CSV row carries its own `store` and `product`
   * values. This answer only seeds the `store` column of the generated example template so the
   * first file the user opens already shows their own store name instead of a placeholder.
   */
  storeName: string;
  watchDir: string;
  snapshotDir: string;
  /** Saved as CSV_SNAPSHOT_FILE_NAME, so that each branch writes its own file. */
  snapshotFileName: string;
  defaultLowStockThreshold: number;
  recipient: string;
  /** undefined keeps what `.env` has; null removes it. */
  databaseUrl?: string | null;
  /**
   * Email sending settings (optional, added in the T37 pre-publish check) — both are needed
   * for live sending. If left empty during onboarding, `retail-mcp-scan` only previews
   * (dry-run); fill `RESEND_API_KEY`/`MAIL_FROM` in `.env` later. The values are written only
   * to `.env` (0600) and never echoed to the screen.
   */
  resendApiKey?: string;
  mailFrom?: string;
  businessTimezone: string;
}

export interface ConsolidatedOnboardAnswers {
  mode: "consolidated";
  collectDir: string;
  databaseUrl?: string | null;
  businessTimezone: string;
}

export type OnboardAnswers = BranchOnboardAnswers | ConsolidatedOnboardAnswers;

/** Saved values never go through a shell, so a leading `~` has to be expanded here. */
async function askFolder(ask: AskFn, question: string): Promise<string> {
  return (await askRequired(ask, question)).replace(/^~(?=$|\/)/, () => homedir());
}

export async function collectOnboardAnswers(
  ask: AskFn,
  existing: ExistingSettings = {},
  newSuffix: () => string = () => randomBytes(3).toString("hex"),
): Promise<OnboardAnswers> {
  const mode = await askChoice(
    ask,
    "Select the connection mode — branch (a store, watches its inventory file directly) / consolidated (HQ, collects branch snapshots)",
    ["branch", "consolidated"] as const,
  );

  // The stored connection string is a secret, so the question only says that there is one.
  const databaseUrlRaw = (
    await ask(
      "Postgres connection string to use as the warehouse (Neon/Supabase etc.)? " +
        (existing.hasDatabaseUrl
          ? "A DATABASE_URL is already set in .env — leave empty to KEEP using it, or type none to remove it and use the local embedded PGlite"
          : "Leave empty to use the local embedded PGlite"),
    )
  ).trim();
  // undefined keeps the line in .env, null removes it.
  let databaseUrl: string | null | undefined = databaseUrlRaw === "" ? undefined : databaseUrlRaw;
  if (databaseUrlRaw.toLowerCase() === "none") databaseUrl = null;

  if (mode === "consolidated") {
    const collectDir = await askFolder(
      ask,
      "Path of the collection folder where branch snapshots arrive?",
    );
    const businessTimezone = await askTimezone(ask, existing.timezone);
    return {
      mode,
      collectDir,
      businessTimezone,
      ...(databaseUrl !== undefined ? { databaseUrl } : {}),
    };
  }

  const storeName = await askWithDefault(
    ask,
    "Name of this store or branch (used as the `store` value in the example template; each CSV row carries its own store name)",
    DEFAULT_EXAMPLE_STORE_NAME,
  );

  const watchDir = await askFolder(ask, "Path of the folder to watch for CSV/Excel files?");
  let snapshotDir: string;
  for (;;) {
    snapshotDir = await askFolder(
      ask,
      "Path of the folder to save snapshot CSVs to (must differ from the watched folder)?",
    );
    if (path.resolve(watchDir) !== path.resolve(snapshotDir)) break;
    console.log(
      "The watched folder and the snapshot folder are the same — please enter two different folders.",
    );
  }

  const thresholdRaw = await askWithDefault(
    ask,
    "Default low-stock threshold for items with no sales history (per-item values can be set in the CSV low_stock_threshold column)",
    "5",
  );
  const defaultLowStockThreshold = Number(thresholdRaw);
  if (!Number.isFinite(defaultLowStockThreshold) || defaultLowStockThreshold < 0) {
    throw new Error(
      `Invalid low-stock threshold: "${thresholdRaw}". It must be a number of 0 or more.`,
    );
  }

  let recipient: string;
  for (;;) {
    recipient = await askRequired(ask, "Email address that should receive low-stock alerts?");
    if (isLikelyEmail(recipient)) break;
    console.log(`"${recipient}" is not a valid email address — please enter it again.`);
  }

  // Email sending settings (optional). Live sending needs both a Resend API key and a sender
  // address — if the key is left empty, explain that only preview (dry-run) is available and
  // do not ask for the sender address. If a key is given but no sender address, sending would
  // fail, so in that case the sender address is required.
  const resendApiKeyRaw = (
    await ask(
      "Resend API key for sending email (starts with re_, issued at resend.com > API Keys)? " +
        "Leave empty to only preview (dry-run) for now and fill the sending settings in .env later",
    )
  ).trim();
  let mailFrom: string | undefined;
  if (resendApiKeyRaw !== "") {
    for (;;) {
      mailFrom = await askRequired(
        ask,
        "Sender email address (an address on a domain verified in Resend, e.g. alerts@yourdomain.com)?",
      );
      if (isLikelyEmail(mailFrom)) break;
      console.log(`"${mailFrom}" is not a valid email address — please enter it again.`);
    }
  }

  const businessTimezone = await askTimezone(ask, existing.timezone);

  return {
    mode,
    businessTimezone,
    storeName,
    watchDir,
    snapshotDir,
    snapshotFileName: existing.snapshotFileName ?? branchSnapshotFileName(storeName, newSuffix()),
    defaultLowStockThreshold,
    recipient,
    ...(databaseUrl !== undefined ? { databaseUrl } : {}),
    ...(resendApiKeyRaw !== "" ? { resendApiKey: resendApiKeyRaw } : {}),
    ...(mailFrom !== undefined ? { mailFrom } : {}),
  };
}

// ── .env merge (preserves existing content, only updates/adds managed keys) ─

/**
 * If a line for a key in `updates` already exists, replace its value; otherwise append it at the
 * end of the file. `undefined` leaves the key alone and `null` removes its lines.
 */
export function mergeEnvFile(
  existing: string,
  updates: Record<string, string | null | undefined>,
): string {
  const existingLines = existing.split("\n").filter((line) => {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    return key === undefined || updates[key] !== null;
  });
  const keysHandled = new Set<string>();

  const updatedLines = existingLines.map((line) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!match) return line;
    const key = match[1]!;
    if (!(key in updates)) return line;
    keysHandled.add(key);
    const value = updates[key];
    return value === undefined || value === null ? line : `${key}=${formatEnvValue(value)}`;
  });

  const toAppend = Object.entries(updates).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" && !keysHandled.has(entry[0]),
  );
  if (toAppend.length === 0) return updatedLines.join("\n");

  const isBlankFile = updatedLines.length === 1 && updatedLines[0] === "";
  const header = isBlankFile ? [] : updatedLines;
  const appendedLines = toAppend.map(([key, value]) => `${key}=${formatEnvValue(value)}`);
  return (
    [
      ...header,
      ...(header.length > 0 ? [""] : []),
      "# --- added by onboarding (npm run onboard) ---",
      ...appendedLines,
    ].join("\n") + "\n"
  );
}

/** Converts answers into the key=value map managed in .env (see mergeEnvFile for undefined/null). */
export function envUpdatesFor(answers: OnboardAnswers): Record<string, string | null | undefined> {
  const shared: Record<string, string | null | undefined> = {
    CSV_MODE: answers.mode,
    DATABASE_URL: answers.databaseUrl,
    BUSINESS_TIMEZONE: answers.businessTimezone,
  };
  if (answers.mode === "consolidated") {
    return { ...shared, CSV_COLLECT_DIR: answers.collectDir };
  }
  return {
    ...shared,
    CSV_WATCH_DIR: answers.watchDir,
    CSV_SNAPSHOT_DIR: answers.snapshotDir,
    CSV_SNAPSHOT_FILE_NAME: answers.snapshotFileName,
    CSV_DEFAULT_LOW_STOCK_THRESHOLD: String(answers.defaultLowStockThreshold),
    REPORT_RECIPIENT: answers.recipient,
    // Empty → undefined → mergeEnvFile leaves any existing line untouched (preserves values already filled in).
    RESEND_API_KEY: answers.resendApiKey,
    MAIL_FROM: answers.mailFrom,
  };
}

// ── Example template file (branch mode) ─────────────────────────────────────

/** Placeholder store name for the example template when onboarding is not used (e.g. tests). */
export const DEFAULT_EXAMPLE_STORE_NAME = "Main Store";

/** One-row example CSV in exactly the SPEC §12 fixed template header/format — reuses the T19
 * export as is. `storeName` is the onboarding answer; product name/SKU stay placeholders because
 * products are per-row data the user fills in. */
export function buildExampleTemplateCsv(
  now: Date = new Date(),
  storeName: string = DEFAULT_EXAMPLE_STORE_NAME,
): string {
  return exportSnapshotCsv({
    inventory: [{ storeId: storeName, variantId: "SKU-EXAMPLE", inStock: "10", updatedAt: now }],
    products: [
      {
        variantId: "SKU-EXAMPLE",
        itemId: "SKU-EXAMPLE",
        name: "Example Product",
        sku: "SKU-EXAMPLE",
        category: null,
        lowStockThreshold: "5",
      },
    ],
    salesPeriodAgg: [],
  });
}

/**
 * Puts the example template into the watch folder only when there is no inventory file yet. The
 * scan reads the newest file, so adding (or overwriting) one next to real data would replace the
 * inventory with the example. Returns the created path, or null when nothing was written.
 */
export async function writeExampleTemplate(
  watchDir: string,
  storeName: string,
  now: Date = new Date(),
): Promise<string | null> {
  await mkdir(watchDir, { recursive: true });
  const entries = await readdir(watchDir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && /\.(csv|xlsx)$/i.test(e.name))) return null;
  const templatePath = path.join(watchDir, EXAMPLE_TEMPLATE_FILE_NAME);
  await writeFile(templatePath, buildExampleTemplateCsv(now, storeName), {
    encoding: "utf8",
    flag: "wx",
  });
  return templatePath;
}

// ── CLI entry point ─────────────────────────────────────────────────────────

const ENV_PATH = ".env";
const EXAMPLE_TEMPLATE_FILE_NAME = "template-example.csv";

async function readExistingEnv(): Promise<string> {
  try {
    return await readFile(ENV_PATH, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return "";
    throw err;
  }
}

/**
 * Writes `.env` atomically with 0o600 permissions (SEC-005, TASKS T32) — it holds sensitive
 * data such as DATABASE_URL and email addresses, so only the owner may read/write it.
 * `writeFileAtomic` creates a fresh temp file as 0o600 and then replaces via rename, so even
 * if the existing `.env` had looser permissions (e.g. 0o644 created by umask), after the
 * rename it always carries the new inode's permissions (0o600) — every onboarding run is
 * itself the fix, with no separate "check and repair existing file permissions" step
 * (rename(2) replaces the old inode at the target path with a completely new inode — the old
 * file's permissions do not carry over). Kept separate from `main()` so it can be tested
 * directly without a real readline.
 */
export async function writeEnvFile(envPath: string, content: string): Promise<void> {
  await writeFileAtomic(envPath, content, { mode: 0o600 });
}

/**
 * Builds an `AskFn` that pulls one line at a time from `rl`'s async iterator instead of
 * calling `rl.question()` repeatedly.
 *
 * Found during work (QA-001 tarball smoke test, `scripts/verifyPack.ts`) — with piped
 * non-interactive input (`printf "a\nb\nc" | retail-mcp-onboard`, the usual way for CI/script
 * onboarding), calling `readline/promises`' `rl.question()` several times in sequence means
 * **only the first question receives an answer and the following ones hang forever** — when
 * stdin is not a TTY, the remaining lines already sitting in the pipe are consumed before
 * `question()` registers its next listener; this is known Node behaviour (when a person types
 * line by line in a terminal each line arrives late, so the problem never shows — and the
 * unit tests of `collectOnboardAnswers` inject `ask()` without going through a real
 * `readline`, which hid this defect). Explicitly pulling one line at a time from the async
 * iterator is safe for both TTY and pipes — the same mechanism as the `for await...of rl`
 * consumption pattern recommended by the official Node docs.
 */
function createReadlineAsk(rl: ReturnType<typeof createInterface>): AskFn {
  const lines = rl[Symbol.asyncIterator]();
  return async (question) => {
    process.stdout.write(`${question}: `);
    const { value, done } = await lines.next();
    return done || value === undefined ? "" : value;
  };
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ask = createReadlineAsk(rl);
    const existingEnv = await readExistingEnv();
    const existing = existingSettings(existingEnv);
    const answers = await collectOnboardAnswers(ask, existing);
    const merged = mergeEnvFile(existingEnv, envUpdatesFor(answers));
    await writeEnvFile(ENV_PATH, merged);
    console.log(`Settings saved to ${ENV_PATH} (permissions 0600).`);

    if (answers.mode === "branch") {
      const templatePath = await writeExampleTemplate(answers.watchDir, answers.storeName);
      console.log(
        templatePath === null
          ? `${answers.watchDir} already holds an inventory file, so no example template was added.`
          : `Created an example template file: ${templatePath}\n` +
              "Open this file and fill it with your real inventory data, or replace it with a file in the same format.",
      );
    }

    if (answers.mode === "branch") {
      console.log(`This branch writes its snapshot as ${answers.snapshotFileName}.`);
      if (existing.usesDefaultSnapshotName) {
        console.log(
          "Earlier scans wrote snapshot.csv. Delete that old file from the snapshot and collection " +
            "folders, and update any script that copies it.",
        );
      }
    }

    // Both installed users (npm bin) and repository developers (npm run) read this, so both commands are listed.
    const hasSending = answers.mode === "branch" && answers.resendApiKey !== undefined;
    console.log(
      [
        "Onboarding complete.",
        "Next: run `retail-mcp-scan` (in the repository: `npm run agent:folder-scan`) once from the same folder and check the result.",
        "  The default is preview (SEND_MODE=dry_run), so no email is sent — the result is only printed to the screen.",
        hasSending
          ? "To enable live sending, set SEND_MODE to live in .env, run `retail-mcp-scan --confirm` manually once to verify delivery, and then register it for automatic runs (cron)."
          : 'To enable live sending, fill RESEND_API_KEY and MAIL_FROM in .env, set SEND_MODE to live, and run `retail-mcp-scan --confirm` manually once to verify delivery (README "5. Enable email sending").',
      ].join("\n"),
    );
  } finally {
    rl.close();
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
