#!/usr/bin/env node
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { log, logError } from "./logger.js";
import { createToolRegistry } from "./registry.js";
import {
  createMcpServer,
  startHttpTransport,
  startStdioTransport,
  type HttpHandle,
} from "./server.js";
import { Workspace } from "./workspace.js";

async function run(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    logError("error", err);
    process.stderr.write(
      "Failed to load configuration. See .env.example / config.example.json for required values.\n",
    );
    process.exit(1);
  }

  let workspace: Workspace;
  try {
    workspace = new Workspace(config.workspaceRoot);
  } catch (err) {
    logError("error", err);
    process.exit(1);
  }

  // One shared tool registry (and workspace) behind any number of transports.
  const registry = createToolRegistry(workspace);
  log("mcp server initialized", { workspaceRoot: workspace.root, transport: config.transport });

  // Each transport needs its own McpServer instance (a single McpServer binds
  // exactly one transport), but they all share the same tool registry. For the
  // HTTP transport, the session manager creates one McpServer per MCP session.
  const servers: McpServer[] = [];
  let http: HttpHandle | null = null;

  if (config.transport === "stdio" || config.transport === "both") {
    const server = createMcpServer(registry);
    servers.push(server);
    await startStdioTransport(server);
  }

  if (config.transport === "http" || config.transport === "both") {
    http = await startHttpTransport(registry, config);
  }

  const shutdown = async () => {
    if (http) await http.close().catch(() => {});
    for (const server of servers) await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

run().catch((err) => {
  logError("error", err);
  process.exit(1);
});
