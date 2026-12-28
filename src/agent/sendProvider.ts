/**
 * Picks the notification provider for one CLI run — shared by `agent/reorder.ts` and
 * `agent/folderScan.ts`.
 *
 * The real provider (which demands RESEND_API_KEY/MAIL_FROM) is built only when this run can
 * actually send (guardrail 1), so that a preview works before sending is set up. A live run still
 * fails if the settings are missing.
 */
import { createResendEmailProvider } from "../adapters/resendProvider.js";
import type { NotificationProvider } from "../core/types.js";

export function createProviderFor(
  sendMode: "dry_run" | "live",
  confirm: boolean,
): NotificationProvider {
  if (sendMode === "live" && confirm) return createResendEmailProvider();
  return {
    channel: "email",
    send: () => Promise.reject(new Error("Sending is disabled in a preview (dry-run) run.")),
  };
}
