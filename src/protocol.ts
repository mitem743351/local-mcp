import { z } from "zod";

/**
 * The *internal model protocol* — the structured contract between the Brain and
 * a model backend (the web chatbot). This is NOT MCP: the Brain translates MCP
 * requests into this protocol and back. The model never speaks MCP and never
 * sees MCP concepts; it only sees tool definitions, tool calls, and results.
 */

/** A model-facing projection of a tool: no execution capability, just enough
 *  to describe it to the model. */
export interface ModelToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
}

/** A single turn sent to the model. */
export interface ModelRequest {
  /** Stable instructions + tool definitions. Empty after the first turn. */
  system: string;
  /** The current user task, or a continuation with tool results. */
  task: string;
  /** Structured tool definitions (structured form of what `system` renders). */
  tools: ModelToolDefinition[];
}

/** A tool call extracted from the model's output. */
export interface ModelToolCall {
  id: string;
  name: string;
  arguments: unknown;
  /** Present when the call could not be parsed into a valid request. */
  error?: string;
}

/** The result of executing (or failing to execute) a tool call. */
export interface ModelToolResult {
  id: string;
  name: string;
  result: unknown;
  error?: string;
}

/** The model's response to a turn: either a final answer or tool calls. */
export type ModelResponse =
  | { type: "final"; content: string }
  | { type: "tool_call"; toolCalls: ModelToolCall[] };

/**
 * The adapter abstraction the Brain depends on. The Brain only knows how to
 * send a structured request and receive a structured response; all
 * browser/DOM specifics live inside the adapter implementation.
 */
export interface ModelAdapter {
  connect(): Promise<void>;
  send(request: ModelRequest): Promise<ModelResponse>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse a model's text output into a structured response. Text with no
 * `<tool_call>` blocks is a final answer; otherwise it is a tool_call turn.
 */
export function parseModelResponse(text: string): ModelResponse {
  const toolCalls = parseToolCalls(text);
  if (toolCalls.length === 0) return { type: "final", content: text };
  return { type: "tool_call", toolCalls };
}

/**
 * Extract `<tool_call>…</tool_call>` blocks. Robust to whitespace differences,
 * multiline JSON, and multiple blocks. Malformed blocks are returned with an
 * `error` field (and empty name/arguments) rather than throwing, so the Brain
 * can feed a controlled error back to the model.
 */
export function parseToolCalls(text: string): ModelToolCall[] {
  const calls: ModelToolCall[] = [];
  const regex = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = regex.exec(text)) !== null) {
    index += 1;
    calls.push(parseToolCallBlock((match[1] ?? "").trim(), index));
  }
  return calls;
}

function parseToolCallBlock(raw: string, fallbackIndex: number): ModelToolCall {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      id: `call_${fallbackIndex}`,
      name: "",
      arguments: {},
      error: `invalid JSON: ${(err as Error).message}`,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { id: `call_${fallbackIndex}`, name: "", arguments: {}, error: "tool call must be a JSON object" };
  }

  const obj = parsed as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (name === "") {
    return { id: stringId(obj.id, fallbackIndex), name: "", arguments: {}, error: 'missing "name" field' };
  }

  const args = obj.arguments ?? {};
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { id: stringId(obj.id, fallbackIndex), name, arguments: {}, error: '"arguments" must be a JSON object' };
  }

  return { id: stringId(obj.id, fallbackIndex), name, arguments: args };
}

function stringId(value: unknown, fallbackIndex: number): string {
  return typeof value === "string" && value !== "" ? value : `call_${fallbackIndex}`;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/** Serialize a single tool result into a `<tool_result>` block for the model. */
export function serializeToolResult(result: ModelToolResult): string {
  const payload: Record<string, unknown> = { id: result.id, name: result.name };
  if (result.error !== undefined) payload.error = result.error;
  else payload.result = result.result;
  return `<tool_result>\n${JSON.stringify(payload, null, 2)}\n</tool_result>`;
}

/** Build the follow-up message asking the model to continue after tool results. */
export function buildContinuation(results: ModelToolResult[]): string {
  const blocks = results.map(serializeToolResult).join("\n\n");
  return (
    "Here are the results of your tool requests. Continue based on this output, " +
    "and request more tools if you still need information.\n\n" +
    blocks
  );
}

// ---------------------------------------------------------------------------
// System prompt + tool rendering
// ---------------------------------------------------------------------------

const SYSTEM_PROLOGUE = `You are a coding agent operating through a controller that mediates all file access.

You do not directly access the user's filesystem.

You interact with the workspace only through tool requests. The controller executes each request and returns a result.

When you need information or need to modify files, request the appropriate tool.

Inspect the existing project before making changes.

Do not invent file contents.

Do not claim that a file was modified unless the controller confirms the write operation.

Do not claim tests passed because you reasoned they should pass; testing is not available yet.

When the task is complete, provide a concise summary of what you changed.`;

const SYSTEM_EPILOGUE = `To request a tool, emit one JSON object per tool, in exactly this form:

<tool_call>
{
  "id": "call_1",
  "name": "TOOL_NAME",
  "arguments": { ... }
}
</tool_call>

You may emit multiple <tool_call> blocks if you need several results at once.

Do not put normal explanatory text inside the <tool_call> block.

The controller responds with tool results in <tool_result>...</tool_result> blocks. Continue until the task is complete, then reply in plain text.`;

/** Build the full system prompt, including a deterministic tool listing. */
export function buildSystemPrompt(definitions: ModelToolDefinition[]): string {
  return `${SYSTEM_PROLOGUE}

Available tools:

${renderToolDefinitions(definitions)}

${SYSTEM_EPILOGUE}`;
}

/** Render tool definitions in the deterministic text format shown to the model. */
export function renderToolDefinitions(definitions: ModelToolDefinition[]): string {
  return definitions
    .map((d) => `${d.name}\nDescription: ${d.description}\nArguments:\n${describeSchema(d.inputSchema)}`)
    .join("\n\n");
}

function describeSchema(schema: z.ZodTypeAny): string {
  return JSON.stringify(shapeToJson(schema), null, 2);
}

function shapeToJson(schema: z.ZodTypeAny): unknown {
  if (schema instanceof z.ZodOptional) {
    const inner = shapeToJson(schema.unwrap());
    return typeof inner === "string" ? `${inner}?` : inner;
  }
  if (schema instanceof z.ZodObject) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema.shape)) {
      out[key] = shapeToJson(value as z.ZodTypeAny);
    }
    return out;
  }
  if (schema instanceof z.ZodString) return "string";
  if (schema instanceof z.ZodNumber) return "number";
  if (schema instanceof z.ZodBoolean) return "boolean";
  if (schema instanceof z.ZodArray) return "array";
  return "unknown";
}
