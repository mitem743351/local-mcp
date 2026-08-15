import { ChatbotError } from "../chatbot.js";
import type { AskResult } from "../brain.js";

/**
 * OpenAI-compatible error translation. The HTTP layer never returns raw stack
 * traces; the underlying error is logged and mapped to a stable
 * `{ error: { message, type, code } }` body.
 */
export type ApiErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "model_not_found"
  | "model_unavailable"
  | "model_timeout"
  | "server_error";

export class ApiError extends Error {
  readonly type: ApiErrorType;
  readonly code: string;
  readonly status: number;

  constructor(type: ApiErrorType, code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.type = type;
    this.code = code;
    this.status = status;
  }
}

export interface OpenAIErrorBody {
  error: { message: string; type: string; code: string };
}

export function apiErrorBody(err: ApiError): OpenAIErrorBody {
  return { error: { message: err.message, type: err.type, code: err.code } };
}

/** Map a chatbot (browser) error to an OpenAI-style API error. */
export function fromChatbotError(err: ChatbotError): ApiError {
  switch (err.code) {
    case "CHATBOT_AUTH_REQUIRED":
      return new ApiError("model_unavailable", err.code, err.message, 502);
    case "CHATBOT_RESPONSE_TIMEOUT":
      return new ApiError("model_timeout", err.code, err.message, 504);
    case "CHATBOT_BROWSER_START_FAILED":
    case "CHATBOT_NAVIGATION_FAILED":
    case "CHATBOT_PAGE_NOT_READY":
    case "CHATBOT_INPUT_NOT_FOUND":
    case "CHATBOT_SUBMIT_FAILED":
    case "CHATBOT_RESPONSE_NOT_FOUND":
    case "CHATBOT_PAGE_CLOSED":
    case "CHATBOT_INVALID_RESPONSE":
      return new ApiError("model_unavailable", err.code, err.message, 502);
    default:
      return new ApiError("server_error", "INTERNAL", err.message, 500);
  }
}

/** Translate a Brain AskResult (non-completed status) into an API error. */
export function fromAskResult(result: AskResult): ApiError {
  if (result.status === "max_tool_rounds_exceeded") {
    return new ApiError(
      "server_error",
      "MAX_TOOL_ROUNDS_EXCEEDED",
      result.error ?? "the model exceeded the maximum tool rounds",
      500,
    );
  }
  return new ApiError(
    "model_unavailable",
    "BRAIN_ERROR",
    result.error ?? "the brain failed to produce an answer",
    502,
  );
}

/** Generic last-resort mapping. */
export function fromUnknown(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof ChatbotError) return fromChatbotError(err);
  const message = err instanceof Error ? err.message : String(err);
  return new ApiError("server_error", "INTERNAL", message, 500);
}
