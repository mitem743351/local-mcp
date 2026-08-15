import { randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";

/**
 * OpenAI-compatible message handling: translate an OpenAI request into the
 * Brain's task-oriented interaction and translate Brain results back into
 * OpenAI responses. This is a thin adapter — the Brain knows nothing about HTTP
 * or OpenAI shapes.
 */

export type OpenAIRole = "system" | "user" | "assistant" | "tool" | "function";

export interface OpenAIMessage {
  role: OpenAIRole;
  content: unknown;
  name?: string;
}

export interface ChatCompletionRequest {
  model?: string;
  messages?: unknown;
  stream?: unknown;
  temperature?: unknown;
  max_tokens?: unknown;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: {
    index: number;
    message: { role: "assistant"; content: string };
    finish_reason: "stop";
  }[];
}

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: { index: number; delta: Record<string, unknown>; finish_reason: string | null }[];
}

/**
 * Extract the user task from OpenAI messages.
 *
 * The last `user` message is the task. Prior messages (and any `system`
 * message) are intentionally NOT forwarded verbatim: conversation continuity
 * is carried by the persistent web-chatbot conversation within a session, and
 * the Brain's own system/tool prompt remains authoritative. A user-supplied
 * `system` message never overrides it.
 */
export function messagesToTask(messages: OpenAIMessage[]): string {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ApiError("invalid_request_error", "invalid_messages", "messages must be a non-empty array", 400);
  }
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  if (!lastUser) {
    throw new ApiError(
      "invalid_request_error",
      "no_user_message",
      "messages must include at least one user message",
      400,
    );
  }
  const text = contentToText(lastUser.content);
  if (text.trim() === "") {
    throw new ApiError("invalid_request_error", "empty_user_message", "user message content is empty", 400);
  }
  return text;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) return String((part as { text: unknown }).text);
        return "";
      })
      .join("");
  }
  return "";
}

/** Validate the request shape and model id. Returns the resolved model id. */
export function validateRequest(
  body: ChatCompletionRequest,
  configuredModelId: string,
): { task: string; stream: boolean } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError("invalid_request_error", "invalid_request", "request body must be a JSON object", 400);
  }

  const model = body.model;
  if (model !== undefined && model !== configuredModelId) {
    throw new ApiError(
      "model_not_found",
      "model_not_found",
      `model '${String(model)}' is not available (configured model: '${configuredModelId}')`,
      404,
    );
  }

  const messages = (Array.isArray(body.messages) ? body.messages : []) as OpenAIMessage[];
  const task = messagesToTask(messages);
  const stream = body.stream === true;

  return { task, stream };
}

export function newCompletionId(): string {
  return `chatcmpl-${randomUUID().replace(/-/g, "")}`;
}

export function buildCompletion(modelId: string, content: string): ChatCompletionResponse {
  return {
    id: newCompletionId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  };
}

export function buildChunk(
  id: string,
  modelId: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
): ChatCompletionChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}
