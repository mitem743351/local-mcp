import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createToolRegistry } from "../src/registry.js";
import { startHttpTransport, type HttpHandle } from "../src/server.js";
import { Workspace } from "../src/workspace.js";
import type { Config } from "../src/config.js";

let root: string;
let handle: HttpHandle;
let port: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-http-"));
});

afterEach(async () => {
  await handle?.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

async function start(overrides: Partial<Config> = {}): Promise<void> {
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
  handle = await startHttpTransport(registry, config);
  port = handle.port;
}

function connectClient(apiKey = "secret"): Promise<Client> {
  const headers: Record<string, string> = {};
  if (apiKey !== undefined) headers.Authorization = `Bearer ${apiKey}`;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers },
  });
  const client = new Client({ name: "http-test-client", version: "1.0.0" });
  return client.connect(transport).then(() => client);
}

/** Raw POST to /mcp with an optional session id. Authenticates as "secret" unless `noAuth` is set. */
async function post(
  body: unknown,
  opts: { sessionId?: string; noAuth?: boolean } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (!opts.noAuth) headers.Authorization = "Bearer secret";
  if (opts.sessionId !== undefined) headers["Mcp-Session-Id"] = opts.sessionId;
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
};

describe("GET /health", () => {
  it("returns ok and does not create a session", async () => {
    await start();
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; sessions: number };
    expect(body.status).toBe("ok");
    expect(body.sessions).toBe(0);
  });
});

describe("authentication", () => {
  it("rejects requests without a bearer token", async () => {
    await start();
    const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { noAuth: true });
    expect(res.status).toBe(401);
  });

  it("accepts the configured token", async () => {
    await start();
    const res = await post(INITIALIZE);
    expect(res.status).toBe(200);
  });
});

describe("session lifecycle", () => {
  it("Test A — first initialization returns 200 and a session id", async () => {
    await start();
    const res = await post(INITIALIZE);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeTruthy();
  });

  it("Test C — a second independent initialization returns a different session id", async () => {
    await start();
    const first = await post(INITIALIZE);
    const second = await post(INITIALIZE);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const idA = first.headers.get("mcp-session-id");
    const idB = second.headers.get("mcp-session-id");
    expect(idA).toBeTruthy();
    expect(idB).toBeTruthy();
    expect(idA).not.toBe(idB);
  });

  it("Test F — an unknown session id returns 404", async () => {
    await start();
    const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: "does-not-exist" });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32001);
  });

  it("Test E — DELETE terminates a session, then re-initialize succeeds", async () => {
    await start();
    const init = await post(INITIALIZE);
    const id = init.headers.get("mcp-session-id")!;
    expect(id).toBeTruthy();

    const del = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "DELETE",
      headers: { Authorization: "Bearer secret", "Mcp-Session-Id": id, Accept: "application/json, text/event-stream" },
    });
    expect(del.status).toBe(200);

    // The session is gone: using the old id now fails.
    const stale = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: id });
    expect(stale.status).toBe(404);

    // A brand-new initialize still works.
    const reinit = await post(INITIALIZE);
    expect(reinit.status).toBe(200);
    expect(reinit.headers.get("mcp-session-id")).toBeTruthy();
  });
});

describe("Test B — tools/list through a real MCP client (session reuse)", () => {
  it("discovers tools and calls read_file", async () => {
    await start();
    fs.writeFileSync(path.join(root, "x.txt"), "hello");

    const client = await connectClient();
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "list_files",
      "read_file",
      "search_files",
      "write_file",
    ]);

    const result = await client.callTool({ name: "read_file", arguments: { path: "x.txt" } });
    expect(result.isError).toBeFalsy();
    expect((result.content as { text: string }[])[0]?.text).toBe("hello");

    await client.close();
  });
});

describe("Test D — two simultaneous sessions", () => {
  it("both sessions can discover tools and read files independently", async () => {
    await start();
    fs.writeFileSync(path.join(root, "a.txt"), "aaa");
    fs.writeFileSync(path.join(root, "b.txt"), "bbb");

    const clientA = await connectClient();
    const clientB = await connectClient();

    const toolsA = await clientA.listTools();
    const toolsB = await clientB.listTools();
    expect(toolsA.tools.length).toBe(4);
    expect(toolsB.tools.length).toBe(4);

    const readA = await clientA.callTool({ name: "read_file", arguments: { path: "a.txt" } });
    const readB = await clientB.callTool({ name: "read_file", arguments: { path: "b.txt" } });
    expect((readA.content as { text: string }[])[0]?.text).toBe("aaa");
    expect((readB.content as { text: string }[])[0]?.text).toBe("bbb");

    await clientA.close();
    await clientB.close();
  });
});

describe("Test G — write isolation", () => {
  it("two sessions write/read without cross-talk", async () => {
    await start();
    const clientA = await connectClient();
    const clientB = await connectClient();

    await clientA.callTool({ name: "write_file", arguments: { path: "from-a.txt", content: "A" } });
    await clientB.callTool({ name: "write_file", arguments: { path: "from-b.txt", content: "B" } });

    // Both files land in the SAME shared workspace (shared ToolRegistry).
    expect(fs.readFileSync(path.join(root, "from-a.txt"), "utf8")).toBe("A");
    expect(fs.readFileSync(path.join(root, "from-b.txt"), "utf8")).toBe("B");

    // MCP state is not shared: each client sees its own session, but the
    // workspace tools behave identically for both.
    const readA = await clientA.callTool({ name: "read_file", arguments: { path: "from-a.txt" } });
    const readB = await clientB.callTool({ name: "read_file", arguments: { path: "from-b.txt" } });
    expect((readA.content as { text: string }[])[0]?.text).toBe("A");
    expect((readB.content as { text: string }[])[0]?.text).toBe("B");

    await clientA.close();
    await clientB.close();
  });
});

describe("Test E — reconnect (initialize again on the same endpoint)", () => {
  it("a fresh client can initialize after a previous client disconnected", async () => {
    await start();

    const first = await connectClient();
    await first.listTools();
    await first.close();

    // Reconnect: a brand-new initialize on the same /mcp endpoint.
    const second = await connectClient();
    const tools = await second.listTools();
    expect(tools.tools.length).toBe(4);
    await second.close();
  });
});
