/**
 * What both send agents do when a send, or the bookkeeping around it, fails.
 *
 * `reportSendFailure` puts the run_id of a failed send on screen (stderr) and in the structured log (stdout), so a
 * person can retry with `--run-id` — shared by `agent/reorder.ts` and `agent/folderScan.ts`.
 * The error itself is rethrown by the caller and printed by the CLI.
 */
import { logStructured } from "../adapters/structuredLog.js";
import { describeError } from "../core/describeError.js";
import { DEDUPE_SAFETY_MARGIN_MS } from "../core/sendRetryPolicy.js";

/**
 * Runs one bookkeeping write that follows a send attempt. Its failure is printed and returned
 * instead of thrown, so it cannot replace the send error or skip the writes after it.
 */
export async function tryRecord(
  what: string,
  write: () => Promise<void>,
): Promise<{ error: unknown } | null> {
  try {
    await write();
    return null;
  } catch (error) {
    console.error(`Could not record ${what}: ${describeError(error)}`);
    return { error };
  }
}

export interface SendFailure {
  command: "retail-mcp-reorder" | "retail-mcp-scan";
  runId: string;
  /** True when the provider had already accepted the email and only a later step failed. */
  accepted: boolean;
  /** True when it is unknown whether the email went out. */
  ambiguous: boolean;
  dedupeTtlMs: number | undefined;
}

export function reportSendFailure(failure: SendFailure): void {
  const { command, runId, accepted, ambiguous, dedupeTtlMs } = failure;
  const retry = `${command} --confirm --run-id=${runId}`;
  const window =
    dedupeTtlMs === undefined
      ? ""
      : ` (within ${(dedupeTtlMs - DEDUPE_SAFETY_MARGIN_MS) / (60 * 60 * 1000)} hours of the first attempt)`;

  let advice: string;
  if (accepted) {
    advice =
      "The email was accepted by the provider, but a later step failed. Do not run it again to " +
      "resend; a later scheduled run may send the same content again.";
  } else if (ambiguous) {
    advice =
      "It is unknown whether the email went out. Check the provider dashboard; if it did not, " +
      `run again with the same run_id${window}: ${retry}`;
  } else {
    advice = `Fix the cause below, then run again with the same run_id: ${retry}`;
  }
  console.error(`Send step failed — run_id=${runId}. ${advice}`);
  logStructured({
    event: "send_failed",
    runId,
    status: accepted ? "accepted" : ambiguous ? "unknown" : "failed",
  });
}
