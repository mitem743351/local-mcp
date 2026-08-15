import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain } from "../src/brain.js";
import {
  parseModelResponse,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from "../src/protocol.js";
import { createToolRegistry } from "../src/registry.js";
import { Session } from "../src/session.js";
import { Workspace } from "../src/workspace.js";

/**
 * A scripted in-memory model that implements ModelAdapter. It records every
 * request and returns queued responses (raw text is run through the real
 * parser, so the full protocol path is exercised).
 */
class FakeModel implements ModelAdapter {
  requests: ModelRequest[] = [];
  private responses: (string | ModelResponse)[] = [];
  connected = false;

  constructor(responses: (string | ModelResponse)[]) {
    this.responses = responses;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async send(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (next === undefined) return { type: "final", content: "done" };
    if (typeof next === "string") return parseModelResponse(next);
    return next;
  }

  async close(): Promise<void> {}
}

function toolCall(json: string): string {
  return `<tool_call>${json}</tool_call>`;
}

let root: string;
let ws: Workspace;
let registry: ReturnType<typeof createToolRegistry>;
let session: Session;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-brain-"));
  ws = new Workspace(root);
  registry = createToolRegistry(ws);
  session = new Session();
  fs.writeFileSync(path.join(root, "auth.ts"), "export const auth = true;\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function brainWith(model: ModelAdapter): Brain {
  return new Brain(model, registry, session);
}

describe("Brain.ask", () => {
  // Test A — final response
  it("returns the final answer when the model answers without tools", async () => {
    const model = new FakeModel(["The answer is 42."]);
    const result = await brainWith(model).ask("what is the answer");

    expect(result.status).toBe("completed");
    expect(result.answer).toBe("The answer is 42.");
    // The first request injects system context + tool definitions.
    expect(model.requests[0]?.system).toContain("You are a coding agent");
    expect(model.requests[0]?.system).toContain("Available tools:");
    expect(model.requests[0]?.task).toBe("what is the answer");
  });

  // Test B — one tool call
  it("executes a single read_file call and returns the result to the model", async () => {
    const model = new FakeModel([
      toolCall('{"id":"call_1","name":"read_file","arguments":{"path":"auth.ts"}}'),
      "read complete",
    ]);
    const result = await brainWith(model).ask("read auth.ts");

    expect(result.status).toBe("completed");
    expect(result.answer).toBe("read complete");
    expect(model.requests).toHaveLength(2);
    // The tool result was fed back to the model.
    expect(model.requests[1]?.task).toContain('"id": "call_1"');
    expect(model.requests[1]?.task).toContain("auth = true");
    // No system re-injection on the second turn.
    expect(model.requests[1]?.system).toBe("");
  });

  // Test C — multi-step loop (list -> search -> write -> final)
  it("runs a multi-step read/search/write loop before the final answer", async () => {
    fs.writeFileSync(path.join(root, "note.txt"), "the bug is here\n");
    const model = new FakeModel([
      toolCall('{"id":"call_1","name":"list_files","arguments":{}}'),
      toolCall('{"id":"call_2","name":"search_files","arguments":{"query":"bug"}}'),
      toolCall('{"id":"call_3","name":"write_file","arguments":{"path":"fix.txt","content":"fixed"}}'),
      "all done",
    ]);
    const result = await brainWith(model).ask("fix the bug");

    expect(result.status).toBe("completed");
    expect(result.answer).toBe("all done");
    expect(model.requests).toHaveLength(4);
    // The write actually happened, via the Brain's registry.
    expect(ws.readFile("fix.txt")).toBe("fixed");
    // Search result flowed through the loop.
    expect(model.requests[2]?.task).toContain("bug");
  });

  // Test D — unknown tool
  it("returns a controlled error for an unknown tool", async () => {
    const model = new FakeModel([
      toolCall('{"id":"call_1","name":"does_not_exist","arguments":{}}'),
      "handled",
    ]);
    const result = await brainWith(model).ask("do it");

    expect(result.status).toBe("completed");
    expect(model.requests[1]?.task).toContain("unknown tool: does_not_exist");
  });

  // Test E — invalid arguments
  it("rejects invalid tool arguments with a controlled error", async () => {
    const model = new FakeModel([
      toolCall('{"id":"call_1","name":"read_file","arguments":{"path":123}}'),
      "handled",
    ]);
    const result = await brainWith(model).ask("read");

    expect(result.status).toBe("completed");
    expect(model.requests[1]?.task).toContain("invalid arguments");
  });

  // Test F — tool-loop limit
  it("stops after MAX_TOOL_ROUNDS and reports max_tool_rounds_exceeded", async () => {
    const infiniteToolCalls = Array(Brain.MAX_TOOL_ROUNDS + 5).fill(
      toolCall('{"id":"call_1","name":"list_files","arguments":{}}'),
    );
    const model = new FakeModel(infiniteToolCalls);
    const result = await brainWith(model).ask("loop forever");

    expect(result.status).toBe("max_tool_rounds_exceeded");
    expect(result.error).toMatch(/max_tool_rounds_exceeded/);
    expect(model.requests).toHaveLength(Brain.MAX_TOOL_ROUNDS);
  });

  // Test G — workspace escape (path traversal) stays blocked
  it("keeps workspace escape blocked even when the model tries", async () => {
    const model = new FakeModel([
      toolCall('{"id":"call_1","name":"read_file","arguments":{"path":"../outside.ts"}}'),
      "blocked",
    ]);
    const result = await brainWith(model).ask("escape");

    expect(result.status).toBe("completed");
    expect(model.requests[1]?.task).toContain("path traversal");
    // The model never obtained a raw filesystem handle — the Brain mediated.
    expect(model.requests).toHaveLength(2);
  });

  it("keeps one conversation across consecutive asks (same session)", async () => {
    const model = new FakeModel([
      toolCall('{"id":"call_1","name":"read_file","arguments":{"path":"auth.ts"}}'),
      "first done",
      "second done", // second ask answers directly, reusing the conversation
    ]);
    const brain = brainWith(model);

    const first = await brain.ask("inspect auth");
    expect(first.status).toBe("completed");
    expect(model.requests[0]?.system).toContain("You are a coding agent");

    const second = await brain.ask("now summarize");
    expect(second.status).toBe("completed");
    expect(second.answer).toBe("second done");
    // Second ask does NOT re-inject the system context.
    expect(model.requests[2]?.system).toBe("");
  });
});
