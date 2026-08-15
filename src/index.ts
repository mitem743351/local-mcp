#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createApiServer, type ApiServer } from "./api/server.js";
import { loadConfig } from "./config.js";
import { log, logError } from "./logger.js";
import { Runtime } from "./runtime.js";
import { Session } from "./session.js";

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

  let runtime: Runtime;
  try {
    runtime = new Runtime({ config });
  } catch (err) {
    logError("error", err);
    process.exit(1);
  }

  const session = new Session();
  log("session created", { sessionId: session.id, workspaceRoot: runtime.workspace.root });

  const { brain } = runtime.createBrain(session);
  const registry = runtime.registry;

  const server = new McpServer({
    name: "local-mcp-web-agent",
    version: "0.1.0",
  });

  // Primary agent interface: the Brain orchestrates everything.
  server.registerTool(
    "ask",
    {
      title: "Ask the coding agent",
      description:
        "Send a coding/task request to the underlying model, which can inspect " +
        "and modify the configured workspace through the Brain's tool registry.",
      inputSchema: { task: z.string().describe("The coding task to perform.") },
    },
    async ({ task }) => {
      const result = await brain.ask(task);
      const text = result.answer || result.error || "";
      return {
        content: [{ type: "text" as const, text }],
        isError: result.status !== "completed",
      };
    },
  );

  // Direct workspace tools (backward compatible), sourced from the SAME
  // canonical registry — no duplicated definitions.
  for (const tool of registry.list()) {
    server.registerTool(
      tool.name,
      {
        title: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema.shape,
      },
      async (args: Record<string, unknown>) => {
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

  // Optional OpenAI-compatible HTTP API (same Brain, same runtime).
  let api: ApiServer | null = null;
  if (config.openaiCompatEnabled) {
    api = createApiServer({ config, runtime });
    await api.start();
  }

  // Keep the browser and API closed on clean shutdown.
  const shutdown = async () => {
    if (api) await api.close().catch(() => {});
    await brain.close().catch(() => {});
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("MCP server ready", { sessionId: session.id });
}

run().catch((err) => {
  logError("error", err);
  process.exit(1);
});
