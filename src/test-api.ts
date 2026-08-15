#!/usr/bin/env node
/**
 * Deterministic smoke test for the OpenAI-compatible HTTP API, using a mock
 * ModelAdapter (no real chatbot / browser). Run via `npm run test:api`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApiServer } from "./api/server.js";
import { Runtime } from "./runtime.js";
import type { ModelAdapter, ModelRequest, ModelResponse } from "./protocol.js";

/** A mock model that always answers with a fixed string. */
class MockModel implements ModelAdapter {
  async connect(): Promise<void> {}
  async send(_request: ModelRequest): Promise<ModelResponse> {
    return { type: "final", content: "MCP_API_OK" };
  }
  async close(): Promise<void> {}
}

async function main(): Promise<void> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-api-"));
  const config = {
    chatbotUrl: "https://mock.invalid",
    workspaceRoot,
    modelId: "qwen-web",
    apiKey: "local",
    allowNoAuth: false,
    openaiCompatEnabled: true,
    openaiCompatHost: "127.0.0.1",
    openaiCompatPort: 0, // ephemeral
  } as Parameters<typeof createApiServer>[0]["config"];

  const runtime = new Runtime({ config, modelFactory: () => new MockModel() });
  const api = createApiServer({ config, runtime });
  await api.start();
  const { port } = api.address();
  const base = `http://127.0.0.1:${port}`;

  let failures = 0;
  const check = (name: string, ok: boolean, detail: string) => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failures += 1;
  };

  try {
    // /health
    const health = await fetch(`${base}/health`);
    const healthBody = (await health.json()) as { status?: string };
    check("/health", health.status === 200 && healthBody.status === "ok", `status=${health.status}`);

    // /v1/models (with auth)
    const models = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer local" } });
    const modelsBody = (await models.json()) as { data?: { id?: string }[] };
    check(
      "/v1/models",
      models.status === 200 && modelsBody.data?.[0]?.id === "qwen-web",
      `status=${models.status}`,
    );

    // auth rejected
    const noAuth = await fetch(`${base}/v1/models`);
    check("/v1/models (no auth)", noAuth.status === 401, `status=${noAuth.status}`);

    // chat completion (non-stream)
    const completion = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer local", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen-web",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
    });
    const completionBody = (await completion.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    check(
      "/v1/chat/completions",
      completion.status === 200 && completionBody.choices?.[0]?.message?.content === "MCP_API_OK",
      `status=${completion.status}`,
    );

    // streaming
    const stream = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer local", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen-web",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    });
    const streamText = await stream.text();
    check(
      "/v1/chat/completions (stream)",
      stream.status === 200 && streamText.includes("data: [DONE]") && streamText.includes("MCP_API_OK"),
      `status=${stream.status}`,
    );

    // unknown model
    const unknown = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer local", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
    });
    const unknownBody = (await unknown.json()) as { error?: { code?: string } };
    check(
      "/v1/chat/completions (unknown model)",
      unknown.status === 404 && unknownBody.error?.code === "model_not_found",
      `status=${unknown.status}`,
    );
  } finally {
    await api.close();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }

  console.log(failures === 0 ? "\nAll API smoke tests passed." : `\n${failures} API smoke test(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("API smoke test failed:", err);
  process.exit(1);
});
