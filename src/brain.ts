import { log, logError } from "./logger.js";
import {
  buildContinuation,
  buildSystemPrompt,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCall,
  type ModelToolResult,
} from "./protocol.js";
import type { ToolRegistry } from "./registry.js";
import { Session } from "./session.js";

export type AskStatus = "completed" | "max_tool_rounds_exceeded" | "error";

export interface AskResult {
  status: AskStatus;
  answer: string;
  error?: string;
}

/**
 * The MCP Brain — the central control layer.
 *
 * It independently owns:
 *   - the local workspace (via the tool registry)
 *   - tool definitions and tool execution
 *   - session state
 *   - model interaction and orchestration
 *
 * The model (web chatbot) is only a backend. It receives a ModelRequest and
 * returns a ModelResponse; it never touches MCP or the filesystem directly.
 *
 *   ask(task)
 *     → build model request (system + tool definitions)
 *     → send to model
 *     → parse model response
 *       ├─ final        → return answer
 *       └─ tool_call(s) → validate → execute via registry → send results → repeat
 */
export class Brain {
  /** Maximum number of tool round-trips before we give up (safety valve). */
  static readonly MAX_TOOL_ROUNDS = 20;

  constructor(
    private readonly model: ModelAdapter,
    private readonly registry: ToolRegistry,
    private readonly session: Session,
  ) {}

  async ask(task: string): Promise<AskResult> {
    this.session.taskCount += 1;
    log("task_received", { sessionId: this.session.id, task });

    await this.ensureConnected();

    let request = this.buildRequest(task);

    for (let round = 1; round <= Brain.MAX_TOOL_ROUNDS; round++) {
      log("model_request", { sessionId: this.session.id, round });

      let response: ModelResponse;
      try {
        response = await this.model.send(request);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logError("error", err, { sessionId: this.session.id, round });
        return { status: "error", answer: "", error: `model request failed: ${message}` };
      }
      log("model_response", { sessionId: this.session.id, round, type: response.type });

      if (response.type === "final") {
        log("task_completed", { sessionId: this.session.id, rounds: round });
        return { status: "completed", answer: response.content };
      }

      const results: ModelToolResult[] = [];
      for (const call of response.toolCalls) {
        results.push(call.error ? this.toolCallError(call) : await this.executeToolCall(call));
      }

      request = { system: "", task: buildContinuation(results), tools: [] };
    }

    const message =
      `max_tool_rounds_exceeded: model did not produce a final answer within ` +
      `${Brain.MAX_TOOL_ROUNDS} tool rounds`;
    logError("max_tool_rounds_exceeded", new Error(message), { sessionId: this.session.id });
    return { status: "max_tool_rounds_exceeded", answer: "", error: message };
  }

  async close(): Promise<void> {
    await this.model.close();
    this.session.connected = false;
  }

  /** Inject the system context (with tool definitions) on the first turn only. */
  private buildRequest(task: string): ModelRequest {
    if (!this.session.contextInjected) {
      this.session.contextInjected = true;
      const tools = this.registry.definitions();
      return { system: buildSystemPrompt(tools), task, tools };
    }
    return { system: "", task, tools: [] };
  }

  private async ensureConnected(): Promise<void> {
    if (this.session.connected) return;
    log("connecting to model", { sessionId: this.session.id });
    await this.model.connect();
    this.session.connected = true;
  }

  /** Convert a malformed tool call into a controlled error result. */
  private toolCallError(call: ModelToolCall): ModelToolResult {
    log("tool_call", {
      sessionId: this.session.id,
      toolCallId: call.id,
      tool: call.name || "(unknown)",
      malformed: true,
    });
    this.session.recordToolCall({
      toolCallId: call.id,
      tool: call.name || "(unknown)",
      status: "error",
    });
    return { id: call.id, name: call.name, result: null, error: `malformed tool request: ${call.error}` };
  }

  /** Validate + execute a tool call through the registry. */
  private async executeToolCall(call: ModelToolCall): Promise<ModelToolResult> {
    log("tool_call", { sessionId: this.session.id, toolCallId: call.id, tool: call.name });
    try {
      const result = await this.registry.execute(call.name, call.arguments);
      this.session.recordToolCall({ toolCallId: call.id, tool: call.name, status: "success" });
      log("tool_result", { sessionId: this.session.id, toolCallId: call.id, tool: call.name, ok: true });
      return { id: call.id, name: call.name, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.session.recordToolCall({ toolCallId: call.id, tool: call.name, status: "error" });
      log("tool_result", { sessionId: this.session.id, toolCallId: call.id, tool: call.name, ok: false });
      return { id: call.id, name: call.name, result: null, error: message };
    }
  }
}
