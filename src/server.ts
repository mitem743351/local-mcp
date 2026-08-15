import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { log, logError } from "./logger.js";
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
 * A single MCP session: its own Streamable HTTP transport and its own McpServer
 * (MCP protocol/session state is per-client), both backed by the shared tool
 * registry.
 */
interface HttpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

export interface HttpHandle {
  port: number;
  close(): Promise<void>;
}

/**
 * Start the remote MCP server over Streamable HTTP.
 *
 * Each MCP client gets its own session (transport + McpServer), keyed by the
 * `Mcp-Session-Id` the transport issues. A single global stateful transport is
 * NOT used: that would reject a second `initialize` with "Server already
 * initialized", breaking ChatGPT reconnect.
 *
 *   /mcp
 *    |
 *    +-- Session A (transport A + server A)
 *    +-- Session B (transport B + server B)
 *    |        ...
 *    +-- all share one ToolRegistry -> Workspace
 */
export async function startHttpTransport(registry: ToolRegistry, config: Config): Promise<HttpHandle> {
  const sessions = new Map<string, HttpSession>();

  async function newSession(): Promise<HttpSession> {
    const server = createMcpServer(registry);
    const session: HttpSession = { transport: null as unknown as StreamableHTTPServerTransport, server };

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // Fired (awaited) during `handleRequest` for an `initialize` request,
      // before the response is returned to the client.
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, session);
        log("mcp session initialized", { sessionId });
      },
      // Fired when a session is terminated (DELETE), or on close.
      onsessionclosed: (sessionId) => {
        sessions.delete(sessionId);
        log("mcp session closed", { sessionId });
      },
    });

    session.transport = transport;
    await server.connect(transport);
    return session;
  }

  const httpServer = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      logError("mcp http error", err, {});
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal server error" }));
      } else {
        res.end();
      }
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    // Lightweight reachability check. Never creates an MCP session.
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", name: SERVER_NAME, sessions: sessions.size }));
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

    const sessionId = headerValue(req.headers["mcp-session-id"]);
    log("mcp http request", { method: req.method ?? "GET", sessionId: sessionId ?? "(none)" });

    // Terminate an existing session (Streamable HTTP DELETE).
    if (req.method === "DELETE") {
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session) {
        return sendInvalidSession(res, sessionId);
      }
      await session.transport.handleRequest(req, res);
      return;
    }

    // No session id → an `initialize` request (a brand-new client). Create a
    // fresh session and route it. The transport issues the session id and
    // `onsessioninitialized` registers it in the map.
    if (!sessionId) {
      const session = await newSession();
      await session.transport.handleRequest(req, res);
      if (!session.transport.sessionId) {
        // A sessionless request that was not a valid initialize (the transport
        // rejected it). Discard the unused session.
        await session.server.close().catch(() => {});
      }
      return;
    }

    // Existing session → route to its transport. Never create a new one.
    const session = sessions.get(sessionId);
    if (!session) {
      log("mcp invalid session", { sessionId });
      return sendInvalidSession(res, sessionId);
    }

    log("mcp session request", { sessionId });
    await session.transport.handleRequest(req, res);
  }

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
      const all = [...sessions.values()];
      for (const session of all) {
        await session.server.close().catch(() => {});
      }
      sessions.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function sendInvalidSession(res: ServerResponse, sessionId: string | undefined): void {
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    }),
  );
}

function authorized(req: IncomingMessage, config: Config): boolean {
  if (config.apiKey) {
    return req.headers.authorization === `Bearer ${config.apiKey}`;
  }
  return config.allowUnauthenticated;
}
