#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Brain } from "./brain.js";
import { PlaywrightChatbotAdapter } from "./chatbot.js";
import { loadConfig } from "./config.js";
import { log, logError } from "./logger.js";
import { Session } from "./session.js";
import {
  executeTool,
  ListFilesArgs,
  ReadFileArgs,
  SearchFilesArgs,
  WriteFileArgs,
  type ToolResult,
} from "./tools.js";
import { Workspace } from "./workspace.js";

/** Convert an internal ToolResult into an MCP tool result. */
function toMcpResult(result: ToolResult) {
  const text = result.ok ? result.result ?? "" : result.error ?? "unknown error";
  return { content: [{ type: "text" as const, text }], isError: !result.ok };
}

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

  const session = new Session();
  log("session created", { sessionId: session.id, workspaceRoot: workspace.root });

  const chatbot = new PlaywrightChatbotAdapter({
    url: config.chatbotUrl,
    profileDir: config.playwrightProfileDir,
    headless: config.headless,
    timeoutMs: config.timeoutMs,
    selectors: config.selectors,
  });

  const brain = new Brain(chatbot, workspace, session);

  const server = new McpServer({
    name: "local-mcp-web-agent",
    version: "0.1.0",
  });

  // Main entry point: coordinate the whole interaction via the brain.
  server.registerTool(
    "ask",
    {
      title: "Ask the coding agent",
      description:
        "Send a coding/task request to the web chatbot, which can inspect and " +
        "modify the configured workspace through MCP tools.",
      inputSchema: { task: z.string().describe("The coding task to perform.") },
    },
    async ({ task }) => {
      try {
        const answer = await brain.ask(task);
        return { content: [{ type: "text" as const, text: answer }] };
      } catch (err) {
        logError("error", err, { sessionId: session.id });
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text" as const, text: message }], isError: true };
      }
    },
  );

  // Direct workspace tools (also usable by the chatbot via the brain).
  server.registerTool(
    "list_files",
    {
      title: "List files",
      description: "List files and directories inside the configured workspace.",
      inputSchema: ListFilesArgs.shape,
    },
    async (args) => toMcpResult(executeTool("list_files", args, workspace)),
  );

  server.registerTool(
    "read_file",
    {
      title: "Read file",
      description: "Return the contents of a file inside the configured workspace.",
      inputSchema: ReadFileArgs.shape,
    },
    async (args) => toMcpResult(executeTool("read_file", args, workspace)),
  );

  server.registerTool(
    "write_file",
    {
      title: "Write file",
      description: "Write a file inside the configured workspace.",
      inputSchema: WriteFileArgs.shape,
    },
    async (args) => toMcpResult(executeTool("write_file", args, workspace)),
  );

  server.registerTool(
    "search_files",
    {
      title: "Search files",
      description: "Search for text within files inside the configured workspace.",
      inputSchema: SearchFilesArgs.shape,
    },
    async (args) => toMcpResult(executeTool("search_files", args, workspace)),
  );

  // Keep the browser closed on clean shutdown.
  const shutdown = async () => {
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
