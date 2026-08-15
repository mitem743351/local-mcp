import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createToolRegistry } from "../src/registry.js";
import { createMcpServer } from "../src/server.js";
import { Workspace } from "../src/workspace.js";

let root: string;
let client: Client;
let server: ReturnType<typeof createMcpServer>;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-server-"));
  const workspace = new Workspace(root);
  const registry = createToolRegistry(workspace);
  server = createMcpServer(registry);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
});

afterEach(async () => {
  await client.close().catch(() => {});
  await server.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

describe("tool discovery (tools/list)", () => {
  it("advertises exactly the four workspace tools", async () => {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual(["list_files", "read_file", "search_files", "write_file"]);
  });
});

describe("read_file", () => {
  it("returns file contents", async () => {
    fs.writeFileSync(path.join(root, "README.md"), "# Hello\n");
    const result = await client.callTool({ name: "read_file", arguments: { path: "README.md" } });
    expect(result.isError).toBeFalsy();
    expect(extractText(result)).toBe("# Hello\n");
  });
});

describe("write_file", () => {
  it("writes a file that can then be read back", async () => {
    const result = await client.callTool({
      name: "write_file",
      arguments: { path: "out.txt", content: "MCP_CHATGPT_OK" },
    });
    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(root, "out.txt"), "utf8")).toBe("MCP_CHATGPT_OK");
  });
});

describe("list_files", () => {
  it("lists files and directories", async () => {
    fs.writeFileSync(path.join(root, "a.txt"), "a");
    fs.mkdirSync(path.join(root, "sub"));
    const result = await client.callTool({ name: "list_files", arguments: {} });
    expect(result.isError).toBeFalsy();
    const listing = extractText(result);
    expect(listing).toContain("[dir] sub");
    expect(listing).toContain("[file] a.txt");
  });
});

describe("search_files", () => {
  it("finds matching lines", async () => {
    fs.writeFileSync(path.join(root, "one.ts"), "const x = 1;\nfunction foo() {}\n");
    const result = await client.callTool({ name: "search_files", arguments: { query: "foo" } });
    expect(result.isError).toBeFalsy();
    expect(extractText(result)).toContain("one.ts:2");
  });
});

describe("security", () => {
  it("rejects path traversal", async () => {
    const result = await client.callTool({ name: "read_file", arguments: { path: "../secret.txt" } });
    expect(result.isError).toBe(true);
    expect(extractText(result)).toContain("path traversal");
  });

  it("rejects absolute paths", async () => {
    const result = await client.callTool({ name: "read_file", arguments: { path: "/etc/passwd" } });
    expect(result.isError).toBe(true);
  });

  it("rejects symlink escapes", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-out-"));
    try {
      fs.symlinkSync(outside, path.join(root, "link"));
      const result = await client.callTool({ name: "read_file", arguments: { path: "link/secret.txt" } });
      expect(result.isError).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("invalid arguments", () => {
  it("returns a proper MCP error for a bad argument type", async () => {
    const result = await client.callTool({ name: "read_file", arguments: { path: 123 } });
    expect(result.isError).toBe(true);
    expect(extractText(result)).toMatch(/validation|invalid/i);
  });

  it("returns a proper MCP error for a missing file", async () => {
    const result = await client.callTool({ name: "read_file", arguments: { path: "nope.txt" } });
    expect(result.isError).toBe(true);
    expect(extractText(result)).toContain("does not exist");
  });
});

function extractText(result: { content: unknown }): string {
  const content = result.content as { type: string; text: string }[];
  return content.map((c) => c.text).join("");
}
