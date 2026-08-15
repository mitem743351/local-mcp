import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain, formatToolResults, parseToolCalls } from "../src/brain.js";
import type { ChatbotAdapter } from "../src/chatbot.js";
import { Session } from "../src/session.js";
import { Workspace } from "../src/workspace.js";

/** A scripted in-memory chatbot that mimics the web adapter's contract. */
class FakeChatbot implements ChatbotAdapter {
  messages: string[] = [];
  private responses: string[] = [];
  connected = false;

  constructor(responses: string[]) {
    this.responses = responses;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async sendMessage(message: string): Promise<string> {
    this.messages.push(message);
    return this.responses.shift() ?? "done";
  }

  async close(): Promise<void> {}
}

describe("parseToolCalls", () => {
  it("parses a valid tool call", () => {
    const text = '<tool_call>\n{"name":"read_file","arguments":{"path":"a.ts"}}\n</tool_call>';
    const calls = parseToolCalls(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.ok).toBe(true);
    expect(calls[0]?.name).toBe("read_file");
    expect(calls[0]?.arguments).toEqual({ path: "a.ts" });
  });

  it("parses multiple tool calls", () => {
    const text = [
      '<tool_call>{"name":"list_files","arguments":{}}</tool_call>',
      '<tool_call>{"name":"read_file","arguments":{"path":"b.ts"}}</tool_call>',
    ].join("\n");
    expect(parseToolCalls(text)).toHaveLength(2);
  });

  it("flags malformed JSON", () => {
    const calls = parseToolCalls("<tool_call>not json</tool_call>");
    expect(calls[0]?.ok).toBe(false);
    expect(calls[0]?.error).toMatch(/invalid JSON/);
  });

  it("flags missing name", () => {
    const calls = parseToolCalls('<tool_call>{"arguments":{}}</tool_call>');
    expect(calls[0]?.ok).toBe(false);
    expect(calls[0]?.error).toMatch(/missing "name"/);
  });

  it("returns empty when no tool calls present", () => {
    expect(parseToolCalls("just a normal answer")).toHaveLength(0);
  });
});

describe("formatToolResults", () => {
  it("wraps results in tool_result blocks", () => {
    const out = formatToolResults([{ name: "read_file", ok: true, result: "hello" }]);
    expect(out).toContain("<tool_result>");
    expect(out).toContain('"name": "read_file"');
    expect(out).toContain('"result": "hello"');
  });
});

describe("Brain.ask", () => {
  let root: string;
  let ws: Workspace;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-brain-"));
    ws = new Workspace(root);
    fs.writeFileSync(path.join(root, "auth.ts"), "export const auth = true;\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("runs the full read -> write -> final-answer loop", async () => {
    const chatbot = new FakeChatbot([
      // First response: request a read.
      '<tool_call>{"name":"read_file","arguments":{"path":"auth.ts"}}</tool_call>',
      // Second response: request a write based on what it read.
      '<tool_call>{"name":"write_file","arguments":{"path":"auth.ts","content":"export const auth = false;\\n"}}</tool_call>',
      // Third response: final answer.
      "I fixed the authentication flag in auth.ts.",
    ]);
    const brain = new Brain(chatbot, ws, new Session());

    const answer = await brain.ask("Fix the auth flag");

    expect(answer).toBe("I fixed the authentication flag in auth.ts.");
    expect(chatbot.messages).toHaveLength(3);
    // The first message contains the system prompt plus the task.
    expect(chatbot.messages[0]).toContain("You are a coding agent");
    expect(chatbot.messages[0]).toContain("Fix the auth flag");
    // The second message carries the tool result.
    expect(chatbot.messages[1]).toContain("auth = true");
    // The file was actually written.
    expect(ws.readFile("auth.ts")).toBe("export const auth = false;\n");
  });

  it("feeds tool errors back to the chatbot instead of crashing", async () => {
    const chatbot = new FakeChatbot([
      '<tool_call>{"name":"read_file","arguments":{"path":"../outside.ts"}}</tool_call>',
      "I could not access that file.",
    ]);
    const brain = new Brain(chatbot, ws, new Session());

    const answer = await brain.ask("Read outside");
    expect(answer).toBe("I could not access that file.");
    expect(chatbot.messages[1]).toContain("path traversal");
  });

  it("returns immediately when the chatbot answers without tools", async () => {
    const chatbot = new FakeChatbot(["Nothing to do."]);
    const brain = new Brain(chatbot, ws, new Session());
    expect(await brain.ask("ping")).toBe("Nothing to do.");
  });
});
