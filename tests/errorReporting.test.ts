import { describe, expect, it, vi } from "vitest";

// Node reports a refused connection to a multi-address host (localhost) like this: empty message.
const refused = Object.assign(
  new AggregateError([new Error("connect ECONNREFUSED 127.0.0.1:5432")], ""),
  { code: "ECONNREFUSED" },
);

vi.mock("../src/adapters/migratePg.js", () => ({
  checkPendingMigrationsForDatabaseUrl: () => Promise.reject(refused),
  applyMigrationsToDatabaseUrl: () => Promise.reject(refused),
}));

const { main } = await import("../src/cli/migrate.js");
const { ensureNetworkMigrationsApplied } = await import("../src/adapters/warehouseFactory.js");

describe("a database that cannot be reached is reported, not printed as a blank line", () => {
  it.each([[[]], [["--confirm"]]])("retail-mcp-migrate %j", async (argv) => {
    vi.stubEnv("DATABASE_URL", "postgres://localhost:5432/shop");
    vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(main(argv)).rejects.toThrow(/localhost:5432\/shop.*ECONNREFUSED/);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it("the startup schema check of the server and agents", async () => {
    const handle = {
      kind: "pg",
      connectionProvider: { acquire: () => Promise.reject(refused) },
    } as unknown as Parameters<typeof ensureNetworkMigrationsApplied>[0];
    await expect(ensureNetworkMigrationsApplied(handle)).rejects.toThrow(
      /DATABASE_URL.*ECONNREFUSED/,
    );
  });
});
