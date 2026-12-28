import { describe, expect, it } from "vitest";
import { unknownStoreMessage } from "../src/core/unknownStore.js";

describe("unknownStoreMessage", () => {
  it("says to load data when there is no store at all", () => {
    expect(unknownStoreMessage("x", [])).toContain("No stores are registered yet");
  });

  it("lists at most 30 ids and counts the rest", () => {
    const stores = Array.from({ length: 33 }, (_, i) => ({ id: `s${i}` }));
    const message = unknownStoreMessage("x", stores);
    expect(message).toContain('"s29" (and 3 more).');
    expect(message).not.toContain('"s30"');
  });
});
