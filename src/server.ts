import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { log } from "./logger.js";
import type { ToolRegistry } from "./registry.js";

export const SERVER_NAME = "local-mcp";
export const SERVER_VERSION = "0.2.0";

/**
 * Build the MCP server, registering every tool in the registry as a real MCP
 * tool. ChatGPT (or any MCP client) discovers these via `tools/list` and calls
 * them via `tools/call` — no custom protocol.
 */
export function createMcpServer(registry: ToolRegistry): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  for (const tool of registry.list()) {
    server.registerTool(
      tool.name,
      {
        title: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema.shape,
      },
      async (args) => {
        try {
          const result = await registry.execute(tool.name, args);
          return { content: [{ type: "text" as const, text: String(result) }] };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text" as const, text: message }], isError: true };
        }
      },
    );
  }

  return server;
}

/** Start serving the MCP server over stdio (local MCP clients). */
export async function startStdioTransport(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("mcp stdio ready", {});
}

/**
 * Start serving the MCP server over the standard Streamable HTTP transport
 * (remote MCP clients / ChatGPT). Optionally protected by a bearer token.
 */
export async function startHttpTransport(server: McpServer, config: Config): Promise<HttpHandle> {
  // Stateful transport: the server issues a session id per client, so a single
  // transport instance can serve many sequential requests (required by the
  // Streamable HTTP spec; the client echoes back mcp-session-id).
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);

  const httpServer = http.createServer((req, res) => {
    handleHttp(req, res, config, transport).catch(() => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal server error" }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.httpPort, config.httpHost, () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : config.httpPort;
  log("mcp http ready", { host: config.httpHost, port, auth: config.apiKey ? "bearer" : "none" });

  return {
    port,
    async close() {
      await transport.close().catch(() => {});
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

export interface HttpHandle {
  port: number;
  close(): Promise<void>;
}

async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  transport: StreamableHTTPServerTransport,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  // Lightweight reachability check (used to verify a tunnel before ChatGPT).
  if (req.method === "GET" && path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", name: SERVER_NAME }));
    return;
  }

  if (path !== "/mcp") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }

  // Authentication (HTTP transport only — stdio is a local process).
  if (!authorized(req, config)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized: missing or invalid bearer token" }));
    return;
  }

  await transport.handleRequest(req, res);
}

function authorized(req: IncomingMessage, config: Config): boolean {
  if (config.apiKey) {
    return req.headers.authorization === `Bearer ${config.apiKey}`;
  }
  return config.allowUnauthenticated;
}
