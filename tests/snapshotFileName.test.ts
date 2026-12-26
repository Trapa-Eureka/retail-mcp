import { describe, expect, it } from "vitest";
import { assertSnapshotFileName, branchSnapshotFileName } from "../src/core/snapshotFileName.js";

describe("branchSnapshotFileName", () => {
  it("differs between stores, and between branches that share a store name", () => {
    expect(branchSnapshotFileName("Downtown Store", "a1")).toBe("snapshot-downtown-store-a1.csv");
    expect(branchSnapshotFileName("Main Store", "a1")).not.toBe(
      branchSnapshotFileName("Main Store", "b2"),
    );
  });

  it.each(["강남점", "a/../b", "  ", "x".repeat(300), "Tindahan ni Aling Niña"])(
    "always yields a usable file name (%s)",
    (store) => {
      const name = branchSnapshotFileName(store, "a1");
      expect(() => assertSnapshotFileName(name)).not.toThrow();
      expect(Buffer.byteLength(name)).toBeLessThan(200);
    },
  );

  it("keeps non-Latin store names readable", () => {
    expect(branchSnapshotFileName("강남점", "a1")).toBe("snapshot-강남점-a1.csv");
  });

  it.each(["../snapshot.csv", "a\\b.csv", ".hidden.csv", "snapshot.txt"])("rejects %s", (name) => {
    expect(() => assertSnapshotFileName(name)).toThrow(/CSV_SNAPSHOT_FILE_NAME/);
  });
});
