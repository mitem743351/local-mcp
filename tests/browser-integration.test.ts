import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain } from "../src/brain.js";
import { PlaywrightChatbotAdapter, type BrowserDriver, type ChatbotOptions } from "../src/chatbot.js";
import { createToolRegistry } from "../src/registry.js";
import { Session } from "../src/session.js";
import { Workspace } from "../src/workspace.js";

const baseOptions: ChatbotOptions = {
  url: "https://mock.local",
  profileDir: "/tmp/mock-profile",
  headless: true,
  timeoutMs: 2000,
  responseTimeoutMs: 2000,
  idleTimeoutMs: 40,
  pollIntervalMs: 5,
  debug: false,
  debugDir: "./.debug",
  selectors: {
    input: "textarea",
    submitWithEnter: true,
    assistantMessage: "[data-message-author-role='assistant']",
    authIndicator: "input[type='password']",
  },
};

/**
 * A scripted in-memory browser that plays the full tool loop:
 *   request -> tool_call(read_file) -> tool_result -> tool_call(write_file)
 *   -> tool_result -> final answer.
 * It models the mock-chatbot.html behaviour and is the closest automated
 * approximation of a real chatbot available without an account.
 */
class ScriptedBrowserDriver implements BrowserDriver {
  urlValue = "https://mock.local";
  inputVisible = true;
  authVisible = false;
  closed = false;
  messages: string[] = [];
  generating = false;
  private lastInput = "";

  async connect(): Promise<void> {
    this.closed = false;
    this.messages = [];
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  isClosed(): boolean {
    return this.closed;
  }
  async url(): Promise<string> {
    return this.urlValue;
  }
  async isInputVisible(): Promise<boolean> {
    return this.inputVisible;
  }
  async isAuthVisible(): Promise<boolean> {
    return this.authVisible;
  }
  async assistantCount(): Promise<number> {
    return this.messages.length;
  }
  async assistantTextAt(index: number): Promise<string> {
    return this.messages[index] ?? "";
  }
  async isGenerating(): Promise<boolean> {
    return this.generating;
  }
  async fillInput(text: string): Promise<void> {
    this.lastInput = text;
  }
  async submit(): Promise<void> {
    const text = this.lastInput;
    let reply: string;
    if (text.includes("You are a coding agent")) {
      reply = '<tool_call>\n{"id":"call_1","name":"read_file","arguments":{"path":"demo.txt"}}\n</tool_call>';
    } else if (text.includes("<tool_result>") && text.includes("read_file")) {
      reply = '<tool_call>\n{"id":"call_2","name":"write_file","arguments":{"path":"demo.txt","content":"fixed by agent"}}\n</tool_call>';
    } else if (text.includes("<tool_result>") && text.includes("write_file")) {
      reply = "Done. I read and rewrote demo.txt.";
    } else {
      reply = "done";
    }
    this.messages.push(reply);
  }
  async saveDiagnostics(): Promise<void> {}
}

let root: string;
let ws: Workspace;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-browser-int-"));
  ws = new Workspace(root);
  fs.writeFileSync(path.join(root, "demo.txt"), "original content\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("mock-browser tool loop (via Brain + PlaywrightChatbotAdapter)", () => {
  it("completes request -> read_file -> tool_result -> write_file -> final", async () => {
    const driver = new ScriptedBrowserDriver();
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    const brain = new Brain(adapter, createToolRegistry(ws), new Session());

    const result = await brain.ask("Inspect and fix demo.txt");

    expect(result.status).toBe("completed");
    expect(result.answer).toBe("Done. I read and rewrote demo.txt.");
    // The write went through the Brain's registry to the real (temp) workspace.
    expect(ws.readFile("demo.txt")).toBe("fixed by agent");
  });
});
