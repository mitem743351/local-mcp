import { z } from "zod";
import { describe, expect, it } from "vitest";
import {
  buildContinuation,
  buildSystemPrompt,
  parseModelResponse,
  parseToolCalls,
  renderToolDefinitions,
  serializeToolResult,
} from "../src/protocol.js";

describe("parseToolCalls", () => {
  it("parses a valid call with an id", () => {
    const calls = parseToolCalls(
      '<tool_call>{"id":"call_1","name":"read_file","arguments":{"path":"a.ts"}}</tool_call>',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: "call_1", name: "read_file", arguments: { path: "a.ts" } });
    expect(calls[0]?.error).toBeUndefined();
  });

  it("tolerates whitespace and multiline JSON", () => {
    const text = [
      "<tool_call>",
      "  {",
      '    "id": "call_1",',
      '    "name": "write_file",',
      '    "arguments": { "path": "x.txt", "content": "hi\\n" }',
      "  }",
      "</tool_call>",
    ].join("\n");
    const calls = parseToolCalls(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("write_file");
    expect((calls[0]?.arguments as { content: string }).content).toBe("hi\n");
  });

  it("parses multiple tool calls", () => {
    const text = [
      '<tool_call>{"id":"call_1","name":"list_files","arguments":{}}</tool_call>',
      '<tool_call>{"id":"call_2","name":"read_file","arguments":{"path":"b.ts"}}</tool_call>',
    ].join("\n");
    expect(parseToolCalls(text)).toHaveLength(2);
  });

  it("returns an error for malformed JSON instead of throwing", () => {
    const calls = parseToolCalls("<tool_call>not json</tool_call>");
    expect(calls[0]?.error).toMatch(/invalid JSON/);
  });

  it("returns an error for a missing name", () => {
    const calls = parseToolCalls('<tool_call>{"arguments":{}}</tool_call>');
    expect(calls[0]?.error).toMatch(/missing "name"/);
  });

  it("returns an error for non-object arguments", () => {
    const calls = parseToolCalls('<tool_call>{"name":"read_file","arguments":[1,2]}</tool_call>');
    expect(calls[0]?.error).toMatch(/"arguments" must be a JSON object/);
  });

  it("assigns a fallback id when one is missing", () => {
    const calls = parseToolCalls('<tool_call>{"name":"list_files","arguments":{}}</tool_call>');
    expect(calls[0]?.id).toBe("call_1");
  });
});

describe("parseModelResponse", () => {
  it("treats text without tool calls as a final answer", () => {
    expect(parseModelResponse("all done")).toEqual({ type: "final", content: "all done" });
  });

  it("treats text with tool calls as a tool_call turn", () => {
    const res = parseModelResponse('<tool_call>{"name":"list_files","arguments":{}}</tool_call>');
    expect(res.type).toBe("tool_call");
    if (res.type === "tool_call") expect(res.toolCalls).toHaveLength(1);
  });
});

describe("serialization", () => {
  it("serializes a success result with id/name/result", () => {
    const out = serializeToolResult({ id: "call_1", name: "read_file", result: "hello" });
    expect(out).toContain("<tool_result>");
    expect(out).toContain('"id": "call_1"');
    expect(out).toContain('"result": "hello"');
  });

  it("serializes an error result with id/name/error", () => {
    const out = serializeToolResult({ id: "call_1", name: "read_file", result: null, error: "nope" });
    expect(out).toContain('"error": "nope"');
    expect(out).not.toContain('"result"');
  });

  it("buildContinuation includes every result block", () => {
    const out = buildContinuation([
      { id: "call_1", name: "read_file", result: "a" },
      { id: "call_2", name: "write_file", result: "b" },
    ]);
    expect(out.match(/<tool_result>/g)).toHaveLength(2);
  });
});

describe("tool rendering", () => {
  it("renders a deterministic tool definition block", () => {
    const out = renderToolDefinitions([
      {
        name: "read_file",
        description: "Read a file.",
        inputSchema: z.object({ path: z.string(), count: z.number().optional() }),
      },
    ]);
    expect(out).toContain("read_file");
    expect(out).toContain('"path": "string"');
    expect(out).toContain('"count": "number?"');
  });

  it("buildSystemPrompt includes instructions and tools", () => {
    const out = buildSystemPrompt([
      { name: "list_files", description: "List files.", inputSchema: z.object({}) },
    ]);
    expect(out).toContain("You are a coding agent");
    expect(out).toContain("Available tools:");
    expect(out).toContain("list_files");
    expect(out).toContain("<tool_call>");
    expect(out).not.toContain("MCP"); // the model must not be told it speaks MCP
  });
});
