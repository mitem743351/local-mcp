import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-stdio-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("stdio transport", () => {
  it("serves tools/list and tools/call over stdio", async () => {
    const transport = new StdioClientTransport({
      command: tsxBin,
      args: [path.join(repoRoot, "src", "index.ts")],
      cwd: repoRoot,
      env: {
        ...process.env,
        WORKSPACE_ROOT: root,
        MCP_TRANSPORT: "stdio",
      },
      stderr: "inherit",
    });

    const client = new Client({ name: "stdio-test-client", version: "1.0.0" });
    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "list_files",
      "read_file",
      "search_files",
      "write_file",
    ]);

    await client.callTool({ name: "write_file", arguments: { path: "a.txt", content: "ok" } });
    const read = await client.callTool({ name: "read_file", arguments: { path: "a.txt" } });
    expect((read.content as { text: string }[])[0]?.text).toBe("ok");

    const traversal = await client.callTool({ name: "read_file", arguments: { path: "../x" } });
    expect(traversal.isError).toBe(true);

    await client.close();
  }, 30_000);
});
