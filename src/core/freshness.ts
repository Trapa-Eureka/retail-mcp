/**
 * Data freshness judgement — pure function (SPEC §9 "every query and report includes the last
 * successful sync time. A stale warning is attached when the allowed freshness threshold is
 * exceeded"). `buildReorderReport()` in `agent/reorder.ts` (the report) and the query tools in
 * `mcp/tools.ts` share this single function — the "same core function" principle (SPEC §3-4)
 * applied to freshness as well. No external IO: the caller passes the value it already fetched with
 * `Warehouse.getSyncState()`.
 */
import type { SyncStateRow } from "./types.js";

export const DEFAULT_STALE_THRESHOLD_HOURS = 24;

const POS_RESOURCES = ["receipts", "inventory"];

/**
 * sync_state rows the CSV/Excel folder scan writes, one per store in the loaded file:
 * `lastSyncedAt` = the scan time, `cursor` = the file's modification time (ISO).
 */
export const CSV_STORE_RESOURCE_PREFIX = "csv_store:";

export interface FreshnessResult {
  /**
   * The oldest (= least fresh) last-sync time among the relevant resources. If any relevant
   * resource has never been synced (null), the whole value is null — partial values are never
   * presented as fresh.
   */
  dataLastSyncedAt: Date | null;
  warnings: string[];
}

/**
 * Builds dataLastSyncedAt and stale warnings from the sync state of the resources in `resources`.
 * A database fed only by the CSV/Excel channel never has POS resources, so it is judged by the
 * per-store file scans instead (narrowed to `storeId` when given).
 * @param staleThresholdHours Default DEFAULT_STALE_THRESHOLD_HOURS (24). The caller adjusts it via env (STALE_THRESHOLD_HOURS).
 */
export function computeFreshness(
  syncState: SyncStateRow[],
  resources: string[],
  now: Date,
  staleThresholdHours: number = DEFAULT_STALE_THRESHOLD_HOURS,
  storeId?: string,
): FreshnessResult {
  const posInUse = syncState.some((s) => POS_RESOURCES.includes(s.resource));
  if (!posInUse && syncState.some((s) => s.resource.startsWith(CSV_STORE_RESOURCE_PREFIX))) {
    return computeFileFreshness(syncState, now, staleThresholdHours, storeId);
  }

  const warnings: string[] = [];
  const staleThresholdMs = staleThresholdHours * 60 * 60 * 1000;
  let dataLastSyncedAt: Date | null = null;
  let anyMissing = false;

  for (const resource of resources) {
    const state = syncState.find((s) => s.resource === resource);
    if (!state || state.lastSyncedAt === null) {
      anyMissing = true;
      warnings.push(`Resource "${resource}" has never been synced.`);
      continue;
    }
    if (dataLastSyncedAt === null || state.lastSyncedAt < dataLastSyncedAt) {
      dataLastSyncedAt = state.lastSyncedAt;
    }
    if (now.getTime() - state.lastSyncedAt.getTime() > staleThresholdMs) {
      warnings.push(
        `"${resource}" data has not been refreshed for more than ${staleThresholdHours} hour(s)` +
          ` (last synced: ${state.lastSyncedAt.toISOString()}) — it may be stale.`,
      );
    }
  }

  return { dataLastSyncedAt: anyMissing ? null : dataLastSyncedAt, warnings };
}

function computeFileFreshness(
  syncState: SyncStateRow[],
  now: Date,
  staleThresholdHours: number,
  storeId: string | undefined,
): FreshnessResult {
  const staleThresholdMs = staleThresholdHours * 60 * 60 * 1000;
  const rows = syncState.filter((s) =>
    storeId === undefined
      ? s.resource.startsWith(CSV_STORE_RESOURCE_PREFIX)
      : s.resource === `${CSV_STORE_RESOURCE_PREFIX}${storeId}`,
  );
  if (rows.length === 0) {
    return {
      dataLastSyncedAt: null,
      warnings: [`Store "${storeId}" has no recorded file scan.`],
    };
  }

  const warnings: string[] = [];
  let dataLastSyncedAt: Date | null = null;
  let anyMissing = false;
  for (const row of rows) {
    const store = row.resource.slice(CSV_STORE_RESOURCE_PREFIX.length);
    const scannedAt = row.lastSyncedAt;
    if (scannedAt === null) {
      anyMissing = true;
      warnings.push(`Store "${store}" has no recorded file scan.`);
      continue;
    }
    if (dataLastSyncedAt === null || scannedAt < dataLastSyncedAt) dataLastSyncedAt = scannedAt;
    const fileModifiedAt = row.cursor === null ? NaN : Date.parse(row.cursor);
    if (now.getTime() - scannedAt.getTime() > staleThresholdMs) {
      warnings.push(
        `Store "${store}" has not been scanned for more than ${staleThresholdHours} hour(s)` +
          ` (last scan: ${scannedAt.toISOString()}) — the data may be stale.`,
      );
    } else if (now.getTime() - fileModifiedAt > staleThresholdMs) {
      // Scanning an old file again does not make its numbers newer.
      warnings.push(
        `Store "${store}" was scanned recently, but its file has not been modified for more than ` +
          `${staleThresholdHours} hour(s) (file time: ${new Date(fileModifiedAt).toISOString()})` +
          " — the data may be stale.",
      );
    }
  }
  return { dataLastSyncedAt: anyMissing ? null : dataLastSyncedAt, warnings };
}
