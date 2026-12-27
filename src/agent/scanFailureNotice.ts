/**
 * Email for a branch scan that failed before it could send its report (SPEC §18, DESIGN §12.3) —
 * otherwise a rejected inventory file looks to the owner exactly like "nothing is low on stock".
 *
 * The same failure of the same file is emailed once per `FAILURE_WINDOW_MS`; a different one goes
 * out at once. The record is a small JSON file, not `sync_state`, because the database may be what
 * failed; `sync_state` is only the fallback when the file cannot be written. Nothing here throws: the caller's original error must stay the one that is reported.
 *
 * Callers decide whether this run may send at all (guardrail 1: live && --confirm).
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../adapters/atomicFile.js";
import { describeError } from "../core/describeError.js";
import type { Clock, NotificationProvider, Warehouse } from "../core/types.js";

export const DEFAULT_FAILURE_STATE_PATH = ".retail-mcp/scan-failures.json";

/** Shorter than a day for the same reason as the daily digest window (a slightly early cron). */
const FAILURE_WINDOW_MS = 22 * 60 * 60 * 1000;
const MAX_REASON_LINES = 21;
const MAX_REASON_CHARS = 4000;

export interface ScanFailureDeps {
  clock: Clock;
  notificationProvider: NotificationProvider;
  /** Used only for the audit log, after the email — absent when the database could not be opened. */
  warehouse?: Warehouse;
}

export interface ScanFailure {
  error: unknown;
  recipient: string;
  watchDir: string;
  runId: string;
  statePath: string;
  sourceFile?: string;
  fileHash?: string;
}

interface SentRecord {
  fingerprint: string;
  sentAt: string;
}

type FailureState = Record<string, SentRecord[]>;

/** Credentials in a connection URL never belong in an email. */
function reasonOf(error: unknown): string {
  return describeError(error).replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/]+@/gi, "$1***@");
}

/** A file with thousands of bad rows still makes a readable email: the first rows are enough. */
function shorten(reason: string): string {
  const lines = reason.split("\n");
  const kept = lines.slice(0, MAX_REASON_LINES).join("\n").slice(0, MAX_REASON_CHARS);
  return kept === reason
    ? reason
    : `${kept}\n… (shortened; run the scan by hand to see the whole message)`;
}

async function fileIdentity(failure: ScanFailure): Promise<string> {
  if (failure.fileHash !== undefined) return failure.fileHash;
  if (failure.sourceFile === undefined) return "";
  try {
    const info = await stat(failure.sourceFile);
    return `${path.basename(failure.sourceFile)}:${info.size}:${info.mtimeMs}`;
  } catch {
    return path.basename(failure.sourceFile);
  }
}

/** Numbers (process ids, times, temp file names) differ between runs of one and the same failure —
 * and for one and the same file content, so do not tell two real failures apart. */
async function fingerprintOf(failure: ScanFailure): Promise<string> {
  const stable = reasonOf(failure.error)
    .replace(/\.tmp-[\w-]+/g, ".tmp")
    .replace(/\d+/g, "#");
  return createHash("sha256")
    .update(`${await fileIdentity(failure)}\n${stable}`)
    .digest("hex");
}

function parseState(raw: string | null): FailureState {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const state: FailureState = {};
    for (const [key, records] of Object.entries(parsed)) {
      if (!Array.isArray(records)) continue;
      state[key] = records.filter(
        (r): r is SentRecord =>
          typeof (r as SentRecord | null)?.fingerprint === "string" &&
          typeof (r as SentRecord).sentAt === "string",
      );
    }
    return state;
  } catch {
    return {};
  }
}

const cursorKey = (watchDir: string): string => `scan_failure:${watchDir}`;

/** A missing or damaged record means "nothing sent yet": a repeated email beats a lost one. */
async function readRecords(
  statePath: string,
  key: string,
  warehouse: Warehouse | undefined,
): Promise<{ state: FailureState; records: SentRecord[] }> {
  const state = parseState(await readFile(statePath, "utf8").catch(() => null));
  const fromDb = warehouse
    ? parseState(await warehouse.getCursor(cursorKey(key)).catch(() => null))
    : {};
  return { state, records: [...(state[key] ?? []), ...(fromDb[key] ?? [])] };
}

/** To the file; if it cannot be written (permissions, full disk), to the database instead. */
async function writeRecords(
  statePath: string,
  key: string,
  state: FailureState,
  records: SentRecord[],
  now: Date,
  warehouse: Warehouse | undefined,
): Promise<void> {
  try {
    await mkdir(path.dirname(path.resolve(statePath)), { recursive: true });
    await writeFileAtomic(statePath, JSON.stringify({ ...state, [key]: records }));
  } catch (fileError) {
    try {
      if (!warehouse) throw fileError;
      await warehouse.setCursor(cursorKey(key), JSON.stringify({ [key]: records }), now);
    } catch {
      console.error(
        `Could not record the failure email in ${statePath} (${describeError(fileError)}), so the ` +
          "same failure will be emailed again on the next run. Make that folder writable.",
      );
    }
  }
}

async function logAttempt(
  warehouse: Warehouse,
  entry: { recipient: string; subject: string; now: Date },
  outcome: {
    status: "sent" | "failed" | "unknown";
    messageId: string | null;
    error: string | null;
  },
): Promise<void> {
  // Its own run_id: the scan's run_id must stay free for the report after the file is fixed.
  const base = {
    runId: `scan-failure-${randomUUID()}`,
    sentAt: entry.now,
    recipient: entry.recipient,
    subject: entry.subject,
    suggestionCount: 0,
    dryRun: false,
  };
  try {
    await warehouse.logAgentSend({ ...base, status: "sending", messageId: null, errorCode: null });
    await warehouse.logAgentSend({
      ...base,
      status: outcome.status,
      messageId: outcome.messageId,
      errorCode: outcome.error,
    });
  } catch (err) {
    console.warn(`Could not log the scan failure email: ${describeError(err)}`);
  }
}

export async function notifyScanFailure(
  deps: ScanFailureDeps,
  failure: ScanFailure,
): Promise<void> {
  try {
    const now = deps.clock.now();
    const key = failure.watchDir === "" ? "" : path.resolve(failure.watchDir);
    const fingerprint = await fingerprintOf(failure);
    const { state, records } = await readRecords(failure.statePath, key, deps.warehouse);
    const recent = records.filter(
      (r) => now.getTime() - new Date(r.sentAt).getTime() < FAILURE_WINDOW_MS,
    );
    if (recent.some((r) => r.fingerprint === fingerprint)) {
      console.error(
        "This scan failure was already emailed within the last day; not sending again.",
      );
      return;
    }

    const fileName =
      failure.sourceFile !== undefined ? path.basename(failure.sourceFile) : undefined;
    const subject = `Folder scan failed${fileName !== undefined ? ` — ${fileName}` : ""}`;
    const text = [
      `Folder scan failed at ${now.toISOString()} (run_id ${failure.runId})`,
      failure.sourceFile !== undefined
        ? `File: ${failure.sourceFile}`
        : `Watch folder: ${failure.watchDir || "(not set)"}`,
      "",
      'No low stock report was sent for this run, so do not read the silence as "nothing is low".',
      "",
      "Reason:",
      shorten(reasonOf(failure.error)),
      "",
      "Fix the cause; the next scan tries again. This same failure is not emailed again for about a day.",
    ].join("\n");

    const remember = (): Promise<void> =>
      writeRecords(
        failure.statePath,
        key,
        state,
        [...recent, { fingerprint, sentAt: now.toISOString() }],
        now,
        deps.warehouse,
      );
    const entry = { recipient: failure.recipient, subject, now };

    try {
      const sent = await deps.notificationProvider.send({
        to: failure.recipient,
        subject,
        text,
        idempotencyKey: `scan-failure-${randomUUID()}`,
      });
      await remember();
      if (deps.warehouse) {
        await logAttempt(deps.warehouse, entry, {
          status: "sent",
          messageId: sent.messageId,
          error: null,
        });
      }
    } catch (err) {
      // "Unknown whether it went out" counts as sent, so the once-a-day limit holds.
      const ambiguous = err instanceof Error && err.name === "AmbiguousSendError";
      if (ambiguous) await remember();
      if (deps.warehouse) {
        await logAttempt(deps.warehouse, entry, {
          status: ambiguous ? "unknown" : "failed",
          messageId: null,
          error: err instanceof Error ? err.name : "UnknownError",
        });
      }
      throw err;
    }
  } catch (err) {
    console.error(`Could not email the scan failure: ${describeError(err)}`);
  }
}
