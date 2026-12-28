import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createRetailMcpServer } from "../src/server.js";

const manifest = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));

describe("MCP server version", () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "retail-mcp-version-"));
    vi.stubEnv("RETAIL_MCP_DATA_DIR", dataDir);
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("BUSINESS_TIMEZONE", "Asia/Manila");
    vi.stubEnv("SYNC_TOOL_ENABLED", "false");
    vi.stubEnv("EXPLORE_SQL_ENABLED", "false");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("is the version in package.json", async () => {
    const { server, close } = await createRetailMcpServer();
    const client = new Client({ name: "version-test", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      expect(client.getServerVersion()?.version).toBe(manifest.version);
    } finally {
      await client.close();
      await close();
    }
  });
});
