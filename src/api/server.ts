import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Config } from "../config.js";
import { log, logError } from "../logger.js";
import type { Runtime } from "../runtime.js";
import {
  ApiError,
  apiErrorBody,
  fromAskResult,
  fromUnknown,
} from "./errors.js";
import {
  buildChunk,
  buildCompletion,
  newCompletionId,
  validateRequest,
  type ChatCompletionRequest,
} from "./openai.js";
import { DEFAULT_SESSION_ID, SessionManager } from "./sessions.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

export interface ApiServer {
  start(): Promise<void>;
  address(): { host: string; port: number };
  close(): Promise<void>;
}

/**
 * The OpenAI-compatible HTTP API. A thin layer: HTTP route -> validation ->
 * session resolution -> Brain -> response conversion. It contains no
 * Playwright, filesystem, or orchestration logic.
 */
export function createApiServer(options: { config: Config; runtime: Runtime }): ApiServer {
  const { config, runtime } = options;
  const sessions = new SessionManager(runtime);

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const apiErr = fromUnknown(err);
      logError("api error", err, { path: req.url, code: apiErr.code });
      writeJson(res, apiErr.status, apiErrorBody(apiErr));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";

    // Lightweight process health check (unauthenticated, no chatbot work).
    if (method === "GET" && path === "/health") {
      writeJson(res, 200, {
        status: "ok",
        mcp: "ready",
        api: "ready",
        chatbot: sessions.size() > 0 ? "connected" : "disconnected",
      });
      return;
    }

    // Everything under /v1 requires authentication.
    requireAuth(req, config);

    if (method === "GET" && path === "/v1/models") {
      writeJson(res, 200, {
        object: "list",
        data: [
          {
            id: config.modelId,
            object: "model",
            created: 0,
            owned_by: "local-mcp",
          },
        ],
      });
      return;
    }

    if (method === "POST" && path === "/v1/chat/completions") {
      await handleChatCompletions(req, res);
      return;
    }

    writeJson(res, 404, apiErrorBody(new ApiError("invalid_request_error", "not_found", `no route for ${method} ${path}`, 404)));
  }

  async function handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readJsonBody(req);
    const { task, stream } = validateRequest(raw as ChatCompletionRequest, config.modelId);

    const sessionId = sessionIdFrom(req);
    const apiSession = sessions.resolve(sessionId);
    res.setHeader("X-Session-ID", sessionId);

    let result;
    try {
      result = await apiSession.brain.ask(task);
    } catch (err) {
      throw fromUnknown(err);
    }

    if (result.status !== "completed") {
      throw fromAskResult(result);
    }

    if (stream) {
      writeSseCompletion(res, config.modelId, result.answer);
    } else {
      writeJson(res, 200, buildCompletion(config.modelId, result.answer));
    }
  }

  return {
    async start(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.openaiCompatPort, config.openaiCompatHost, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : config.openaiCompatPort;
      log("openai api started", { host: config.openaiCompatHost, port, model: config.modelId });
    },
    address() {
      const addr = server.address();
      return {
        host: config.openaiCompatHost,
        port: typeof addr === "object" && addr ? addr.port : config.openaiCompatPort,
      };
    },
    async close(): Promise<void> {
      await sessions.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// --- helpers ----------------------------------------------------------------

function sessionIdFrom(req: IncomingMessage): string {
  const header = req.headers["x-session-id"];
  if (typeof header === "string" && header.trim() !== "") return header.trim();
  return DEFAULT_SESSION_ID;
}

function requireAuth(req: IncomingMessage, config: Config): void {
  if (config.apiKey) {
    const header = req.headers.authorization ?? "";
    if (header !== `Bearer ${config.apiKey}`) {
      throw new ApiError("authentication_error", "invalid_api_key", "invalid or missing API key", 401);
    }
    return;
  }
  if (!config.allowNoAuth) {
    throw new ApiError(
      "authentication_error",
      "auth_not_configured",
      "API key is not configured. Set API_KEY (or OPENAI_COMPAT_ALLOW_NO_AUTH=true for local-only access).",
      401,
    );
  }
  // No API key + allowNoAuth => unauthenticated local access.
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new ApiError("invalid_request_error", "body_too_large", "request body too large", 413));
        req.destroy();
        return;
      }
      data += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (data.trim() === "") return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new ApiError("invalid_request_error", "invalid_json", "request body is not valid JSON", 400));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new ApiError("invalid_request_error", "read_error", `failed to read request body: ${err.message}`, 400));
    });
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * Compatibility streaming: the adapter returns a complete ModelResponse, so we
 * emit the answer as a small number of SSE chunks (role, content, finish) —
 * NOT fake token-by-token streaming.
 */
function writeSseCompletion(res: ServerResponse, modelId: string, content: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const id = newCompletionId();
  const write = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  write(buildChunk(id, modelId, { role: "assistant", content: "" }, null));
  write(buildChunk(id, modelId, { content }, null));
  write(buildChunk(id, modelId, {}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
}
