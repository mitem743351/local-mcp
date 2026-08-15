import type { ChatbotAdapter } from "./chatbot.js";
import { Session } from "./session.js";
import { executeTool, TOOL_NAMES, type ToolResult } from "./tools.js";
import { Workspace } from "./workspace.js";
import { log, logError } from "./logger.js";

/**
 * The central control layer. It coordinates the loop between the MCP request,
 * the web chatbot, and the local workspace.
 *
 *   MCP request -> brain -> chatbot -> tool request -> workspace
 *                      ^                                |
 *                      +-------- tool result <----------+
 */
export class Brain {
  private systemPromptInjected = false;

  constructor(
    private readonly chatbot: ChatbotAdapter,
    private readonly workspace: Workspace,
    private readonly session: Session,
  ) {}

  /** Maximum number of chatbot round-trips before we give up (safety valve). */
  static readonly MAX_TURNS = 25;

  /**
   * Run a task end-to-end: inject instructions (once), then alternate between
   * sending the chatbot messages and executing any tool requests it emits,
   * until it produces a final answer with no tool calls.
   */
  async ask(task: string): Promise<string> {
    this.session.taskCount += 1;
    log("task received", { sessionId: this.session.id, task });

    await this.ensureConnected();

    let message: string;
    if (!this.systemPromptInjected) {
      message = `${SYSTEM_PROMPT}\n\n---\n\nTask: ${task}`;
      this.systemPromptInjected = true;
    } else {
      message = task;
    }

    for (let turn = 1; turn <= Brain.MAX_TURNS; turn++) {
      log("chatbot request sent", { sessionId: this.session.id, turn });
      const response = await this.chatbot.sendMessage(message).catch((err) => {
        throw new Error(`chatbot request failed: ${(err as Error).message}`);
      });
      log("chatbot response received", { sessionId: this.session.id, turn, length: response.length });

      const calls = parseToolCalls(response);
      if (calls.length === 0) {
        log("task completed", { sessionId: this.session.id, turns: turn });
        return response;
      }

      const results = calls.map((call) => this.handleToolCall(call));
      message = formatToolResults(results);
    }

    const err = new Error(`exceeded ${Brain.MAX_TURNS} chatbot round-trips; aborting`);
    logError("error", err);
    throw err;
  }

  async close(): Promise<void> {
    await this.chatbot.close();
    this.session.connected = false;
  }

  private async ensureConnected(): Promise<void> {
    if (this.session.connected) return;
    log("connecting to chatbot", {});
    await this.chatbot.connect();
    this.session.connected = true;
  }

  private handleToolCall(call: ParsedToolCall): ToolResult {
    if (!call.ok) {
      logError("error", new Error(`malformed tool request: ${call.error}`), {});
      return {
        name: call.name || "(unknown)",
        ok: false,
        error: `malformed tool request: ${call.error}. ${TOOL_USAGE_HINT}`,
      };
    }

    log("tool requested", { tool: call.name, arguments: call.arguments });
    const result = executeTool(call.name, call.arguments, this.workspace);
    log("tool executed", { tool: call.name, ok: result.ok });
    return result;
  }
}

interface ParsedToolCall {
  ok: boolean;
  name: string;
  arguments: unknown;
  error?: string;
}

/**
 * Extract `<tool_call>…</tool_call>` blocks from chatbot output. A small,
 * regex-based parser — intentionally not a full JSON schema framework.
 */
export function parseToolCalls(text: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const regex = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = (match[1] ?? "").trim();
    try {
      const parsed = JSON.parse(raw) as { name?: unknown; arguments?: unknown };
      const name = typeof parsed.name === "string" ? parsed.name : "";
      const args = parsed.arguments ?? {};
      if (name === "") {
        calls.push({ ok: false, name: "", arguments: args, error: "missing \"name\" field" });
      } else if (typeof args !== "object" || args === null || Array.isArray(args)) {
        calls.push({ ok: false, name, arguments: args, error: "\"arguments\" must be a JSON object" });
      } else {
        calls.push({ ok: true, name, arguments: args });
      }
    } catch (err) {
      calls.push({
        ok: false,
        name: "",
        arguments: {},
        error: `invalid JSON: ${(err as Error).message}`,
      });
    }
  }
  return calls;
}

/** Serialize tool results back to the chatbot in a parseable block. */
export function formatToolResults(results: ToolResult[]): string {
  const blocks = results
    .map((r) => JSON.stringify(r, null, 2))
    .map((json) => `<tool_result>\n${json}\n</tool_result>`)
    .join("\n\n");
  return (
    "Here are the results of your tool requests. Continue based on this output, " +
    `and use further tool requests if you need more information.\n\n${blocks}`
  );
}

const TOOL_USAGE_HINT =
  "Use exactly <tool_call>{ \"name\": \"...\", \"arguments\": { ... } }</tool_call>.";

const SYSTEM_PROMPT = `You are a coding agent operating through a local MCP controller.

You do not directly access the user's filesystem.

You have access to project tools through the controller:

- list_files
- read_file
- write_file
- search_files

When you need information or need to modify files, request the appropriate tool.

Inspect the existing project before making changes.

Do not invent file contents.

Do not claim that a file was modified unless the controller confirms the write operation.

Do not claim tests passed because you reasoned they should pass; testing is not available yet.

When the task is complete, provide a concise summary of what you changed.

For tool requests, use exactly:

<tool_call>
{
  "name": "TOOL_NAME",
  "arguments": { ... }
}
</tool_call>

Do not put normal explanatory text inside the tool_call block.

The controller will respond with tool results in <tool_result>...</tool_result> blocks.

Tool arguments:
- list_files: { "path": "optional relative path" }
- read_file: { "path": "relative path" }
- write_file: { "path": "relative path", "content": "full file contents" }
- search_files: { "query": "text", "path": "optional relative path" }

Available tools: ${TOOL_NAMES.join(", ")}.`;
