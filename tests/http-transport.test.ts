import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createToolRegistry } from "../src/registry.js";
import { createMcpServer, startHttpTransport, type HttpHandle } from "../src/server.js";
import { Workspace } from "../src/workspace.js";
import type { Config } from "../src/config.js";

let root: string;
let handle: HttpHandle;
let server: ReturnType<typeof createMcpServer>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-http-"));
});

afterEach(async () => {
  await handle?.close().catch(() => {});
  await server?.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

async function start(overrides: Partial<Config> = {}): Promise<number> {
  const config = {
    workspaceRoot: root,
    transport: "http",
    httpHost: "127.0.0.1",
    httpPort: 0, // ephemeral
    apiKey: "secret",
    allowUnauthenticated: false,
    ...overrides,
  } as Config;

  const registry = createToolRegistry(new Workspace(root));
  server = createMcpServer(registry);
  handle = await startHttpTransport(server, config);
  return handle.port;
}

function connectClient(port: number, apiKey?: string): Promise<Client> {
  const headers: Record<string, string> = {};
  if (apiKey !== undefined) headers.Authorization = `Bearer ${apiKey}`;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers },
  });
  const client = new Client({ name: "http-test-client", version: "1.0.0" });
  return client.connect(transport).then(() => client);
}

describe("Streamable HTTP transport", () => {
  it("serves tool discovery and tool calls over HTTP", async () => {
    const port = await start();
    const client = await connectClient(port, "secret");

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "list_files",
      "read_file",
      "search_files",
      "write_file",
    ]);

    fs.writeFileSync(path.join(root, "x.txt"), "hello");
    const result = await client.callTool({ name: "read_file", arguments: { path: "x.txt" } });
    expect(result.isError).toBeFalsy();
    expect((result.content as { text: string }[])[0]?.text).toBe("hello");

    await client.close();
  });

  it("serves /health", async () => {
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("rejects requests without a bearer token", async () => {
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it("allows unauthenticated access only when explicitly enabled", async () => {
    const port = await start({ apiKey: undefined, allowUnauthenticated: true });
    const client = await connectClient(port);
    const tools = await client.listTools();
    expect(tools.tools.length).toBe(4);
    await client.close();
  });
});
