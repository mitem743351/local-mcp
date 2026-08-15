import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiServer, type ApiServer } from "../src/api/server.js";
import { parseModelResponse, type ModelAdapter, type ModelRequest, type ModelResponse } from "../src/protocol.js";
import { Runtime } from "../src/runtime.js";
import type { Config } from "../src/config.js";

/**
 * A scripted mock model. Each call consumes the next queued response (parsed
 * through the real protocol parser), so the full Brain -> model -> tool loop is
 * exercised without a browser.
 */
class MockModel implements ModelAdapter {
  calls = 0;
  connected = false;
  constructor(private responses: (string | ModelResponse)[]) {}
  async connect(): Promise<void> {
    this.connected = true;
  }
  async send(_request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    const next = this.responses.shift();
    if (next === undefined) return { type: "final", content: "done" };
    return typeof next === "string" ? parseModelResponse(next) : next;
  }
  async close(): Promise<void> {}
}

function toolCall(json: string): string {
  return `<tool_call>${json}</tool_call>`;
}

const BASE_CONFIG = {
  chatbotUrl: "https://mock.invalid",
  modelId: "qwen-web",
  apiKey: "local",
  allowNoAuth: false,
  openaiCompatEnabled: true,
  openaiCompatHost: "127.0.0.1",
  openaiCompatPort: 0,
} as unknown as Config;

let root: string;
let api: ApiServer;
let base: string;

async function startApi(overrides: Partial<Config> = {}, modelFactory?: () => ModelAdapter) {
  const config = { ...BASE_CONFIG, workspaceRoot: root, ...overrides } as Config;
  const runtime = new Runtime({ config, modelFactory });
  api = createApiServer({ config, runtime });
  await api.start();
  base = `http://127.0.0.1:${api.address().port}`;
}

async function postCompletion(
  body: unknown,
  opts: { sessionId?: string; apiKey?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.apiKey !== undefined) headers.Authorization = `Bearer ${opts.apiKey}`;
  if (opts.sessionId) headers["X-Session-ID"] = opts.sessionId;
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-api-test-"));
});

afterEach(async () => {
  await api?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("GET /health", () => {
  it("returns ok without auth", async () => {
    await startApi();
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });
});

describe("GET /v1/models", () => {
  it("returns the configured model", async () => {
    await startApi();
    const res = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer local" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { id: string }[] };
    expect(body.data).toEqual([
      expect.objectContaining({ id: "qwen-web", object: "model", owned_by: "local-mcp" }),
    ]);
  });
});

describe("authentication", () => {
  it("rejects a missing key", async () => {
    await startApi();
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(401);
  });

  it("rejects an invalid key", async () => {
    await startApi();
    const res = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer wrong" } });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_api_key");
  });

  it("accepts the configured key", async () => {
    await startApi();
    const res = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer local" } });
    expect(res.status).toBe(200);
  });

  it("allows unauthenticated access when allowNoAuth is set", async () => {
    await startApi({ apiKey: undefined, allowNoAuth: true });
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
  });
});

describe("POST /v1/chat/completions (basic)", () => {
  it("returns an OpenAI-shaped completion", async () => {
    await startApi({}, () => new MockModel(["hello from the model"]));
    const res = await postCompletion(
      { model: "qwen-web", messages: [{ role: "user", content: "hi" }] },
      { apiKey: "local" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      object: string;
      model: string;
      choices: { message: { role: string; content: string }; finish_reason: string }[];
    };
    expect(body.object).toBe("chat.completion");
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(body.model).toBe("qwen-web");
    expect(body.choices[0]?.message.content).toBe("hello from the model");
    expect(body.choices[0]?.message.role).toBe("assistant");
    expect(body.choices[0]?.finish_reason).toBe("stop");
  });

  it("returns an OpenAI error for an unknown model", async () => {
    await startApi({}, () => new MockModel([]));
    const res = await postCompletion(
      { model: "gpt-4", messages: [{ role: "user", content: "hi" }] },
      { apiKey: "local" },
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; type: string } };
    expect(body.error.code).toBe("model_not_found");
    expect(body.error.type).toBe("model_not_found");
  });

  it("rejects a request with no user message", async () => {
    await startApi({}, () => new MockModel([]));
    const res = await postCompletion(
      { model: "qwen-web", messages: [{ role: "system", content: "you are x" }] },
      { apiKey: "local" },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("no_user_message");
  });
});

describe("session continuity", () => {
  it("reuses the same Brain session for the same X-Session-ID", async () => {
    const models: MockModel[] = [];
    await startApi({}, () => {
      const m = new MockModel(["first answer", "second answer"]);
      models.push(m);
      return m;
    });

    const r1 = await postCompletion(
      { model: "qwen-web", messages: [{ role: "user", content: "one" }] },
      { apiKey: "local", sessionId: "abc" },
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-session-id")).toBe("abc");

    const r2 = await postCompletion(
      { model: "qwen-web", messages: [{ role: "user", content: "two" }] },
      { apiKey: "local", sessionId: "abc" },
    );
    expect(r2.status).toBe(200);

    // One model instance served both requests.
    expect(models).toHaveLength(1);
    expect(models[0]?.calls).toBe(2);

    // A different session id creates a new conversation.
    const r3 = await postCompletion(
      { model: "qwen-web", messages: [{ role: "user", content: "three" }] },
      { apiKey: "local", sessionId: "other" },
    );
    expect(r3.status).toBe(200);
    expect(models).toHaveLength(2);
  });

  it("uses a single default session without X-Session-ID", async () => {
    const models: MockModel[] = [];
    await startApi({}, () => {
      const m = new MockModel(["a", "b"]);
      models.push(m);
      return m;
    });
    await postCompletion({ model: "qwen-web", messages: [{ role: "user", content: "1" }] }, { apiKey: "local" });
    await postCompletion({ model: "qwen-web", messages: [{ role: "user", content: "2" }] }, { apiKey: "local" });
    expect(models).toHaveLength(1);
    expect(models[0]?.calls).toBe(2);
  });
});

describe("streaming", () => {
  it("produces SSE chunks and a [DONE] terminator", async () => {
    await startApi({}, () => new MockModel(["streamed answer"]));
    const res = await postCompletion(
      { model: "qwen-web", messages: [{ role: "user", content: "hi" }], stream: true },
      { apiKey: "local" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("data: [DONE]");
    expect(text).toContain('"delta":{"role":"assistant"');
    expect(text).toContain("streamed answer");
    expect(text).toContain('"finish_reason":"stop"');
  });
});

describe("Brain tool loop through the API", () => {
  it("runs read_file -> write_file -> final via the Brain + registry", async () => {
    fs.writeFileSync(path.join(root, "a.txt"), "original\n");

    const model = new MockModel([
      toolCall('{"id":"call_1","name":"read_file","arguments":{"path":"a.txt"}}'),
      toolCall('{"id":"call_2","name":"write_file","arguments":{"path":"b.txt","content":"from brain"}}'),
      "tool loop complete",
    ]);

    await startApi({}, () => model);

    const res = await postCompletion(
      { model: "qwen-web", messages: [{ role: "user", content: "inspect and fix a.txt" }] },
      { apiKey: "local" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe("tool loop complete");

    // The write went through the Brain's registry to the real workspace.
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("from brain");
  });
});
