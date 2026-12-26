/**
 * Branch snapshot file names. Every branch needs its own, or files copied into one collection
 * folder overwrite each other (SPEC §12 "multi-store head-office consolidated view").
 */

/** Used when CSV_SNAPSHOT_FILE_NAME is not set (installations from before the setting existed). */
export const DEFAULT_SNAPSHOT_FILE_NAME = "snapshot.csv";

const MAX_SLUG_CHARS = 40;

/**
 * `snapshot-<store>-<suffix>.csv`. The suffix keeps two branches apart even when both kept the
 * same store name during onboarding.
 */
export function branchSnapshotFileName(storeName: string, suffix: string): string {
  const slug = Array.from(
    storeName
      .normalize("NFC")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-"),
  )
    .slice(0, MAX_SLUG_CHARS)
    .join("")
    .replace(/^-+|-+$/g, "");
  return ["snapshot", slug, suffix].filter((part) => part !== "").join("-") + ".csv";
}

/** A bare `.csv` file name — HQ mode only picks up `.csv`/`.xlsx` directly in the folder. */
export function assertSnapshotFileName(name: string): void {
  if (/[/\\]/.test(name) || name.startsWith(".") || !/\.csv$/i.test(name)) {
    throw new Error(
      `Invalid snapshot file name: "${name}". Set CSV_SNAPSHOT_FILE_NAME to a plain file name ` +
        "ending in .csv, such as snapshot-downtown.csv (no folders).",
    );
  }
}
