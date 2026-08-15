import { describe, expect, it } from "vitest";
import {
  ChatbotError,
  classifyReadiness,
  PlaywrightChatbotAdapter,
  updateStability,
  type BrowserDriver,
  type ChatbotOptions,
} from "../src/chatbot.js";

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
 * A fake browser that streams assistant replies chunk-by-chunk and toggles a
 * "generating" state, modelling a real chatbot closely enough to test the
 * adapter's readiness + completion-detection logic.
 */
class FakeBrowserDriver implements BrowserDriver {
  urlValue = "https://mock.local";
  inputVisible = true;
  authVisible = false;
  closed = false;
  autoRespond = true;
  messages: string[] = [];
  generating = false;
  submitted: string[] = [];

  private nextChunks: string[] = [];
  private pending: string[] = [];
  private chunksPerPoll = 1;

  queueReply(chunks: string[]): void {
    this.nextChunks = chunks;
  }

  private tick(): void {
    if (!this.generating) return;
    for (let i = 0; i < this.chunksPerPoll && this.pending.length > 0; i++) {
      this.messages[this.messages.length - 1] += this.pending.shift()!;
    }
    if (this.pending.length === 0) this.generating = false;
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.messages = [];
    this.generating = false;
    this.pending = [];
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
    this.tick();
    return this.messages.length;
  }
  async assistantTextAt(index: number): Promise<string> {
    this.tick();
    return this.messages[index] ?? "";
  }
  async isGenerating(): Promise<boolean> {
    this.tick();
    return this.generating;
  }
  async fillInput(): Promise<void> {}
  async submit(): Promise<void> {
    if (!this.autoRespond) return; // never respond
    this.messages.push("");
    this.generating = true;
    this.pending = [...this.nextChunks];
    this.nextChunks = [];
  }
  async saveDiagnostics(): Promise<void> {}
}

/** Scripted driver that plays the read → write → final tool loop. */
class ScriptedBrowserDriver extends FakeBrowserDriver {
  private lastInput = "";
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
    this.generating = false;
    this.pending = [];
  }
}

describe("classifyReadiness", () => {
  it("returns READY when the input is visible", () => {
    expect(classifyReadiness({ url: "https://x", inputVisible: true, authVisible: false }, {})).toBe(
      "READY",
    );
  });

  it("returns AUTH_REQUIRED when the auth indicator is visible", () => {
    expect(
      classifyReadiness({ url: "https://x", inputVisible: false, authVisible: true }, {}),
    ).toBe("AUTH_REQUIRED");
  });

  it("returns AUTH_REQUIRED when the URL matches the auth pattern", () => {
    expect(
      classifyReadiness(
        { url: "https://x/login", inputVisible: false, authVisible: false },
        { authUrlPattern: "/login" },
      ),
    ).toBe("AUTH_REQUIRED");
  });

  it("returns INPUT_NOT_FOUND when no input and no auth", () => {
    expect(
      classifyReadiness({ url: "https://x", inputVisible: false, authVisible: false }, {}),
    ).toBe("INPUT_NOT_FOUND");
  });

  it("returns PAGE_ERROR for an empty/about URL", () => {
    expect(classifyReadiness({ url: "", inputVisible: false, authVisible: false }, {})).toBe(
      "PAGE_ERROR",
    );
    expect(
      classifyReadiness({ url: "about:blank", inputVisible: false, authVisible: false }, {}),
    ).toBe("PAGE_ERROR");
  });
});

describe("updateStability", () => {
  it("resets when text changes", () => {
    expect(updateStability("a", "b", 100, 10, 50)).toEqual({ stableMs: 0, done: false });
  });

  it("accumulates and completes when stable past the idle window", () => {
    expect(updateStability("a", "a", 40, 10, 50)).toEqual({ stableMs: 50, done: true });
    expect(updateStability("a", "a", 30, 10, 50)).toEqual({ stableMs: 40, done: false });
  });
});

describe("ChatbotError", () => {
  it("carries a code and message", () => {
    const err = new ChatbotError("CHATBOT_AUTH_REQUIRED", "please log in");
    expect(err.code).toBe("CHATBOT_AUTH_REQUIRED");
    expect(err.message).toBe("please log in");
    expect(err).toBeInstanceOf(Error);
  });
});

describe("PlaywrightChatbotAdapter.connect (readiness)", () => {
  it("throws CHATBOT_AUTH_REQUIRED when auth is detected", async () => {
    const driver = new FakeBrowserDriver();
    driver.inputVisible = false;
    driver.authVisible = true;
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await expect(adapter.connect()).rejects.toThrowError(
      expect.objectContaining({ code: "CHATBOT_AUTH_REQUIRED" }),
    );
  });

  it("throws CHATBOT_INPUT_NOT_FOUND when input is missing", async () => {
    const driver = new FakeBrowserDriver();
    driver.inputVisible = false;
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await expect(adapter.connect()).rejects.toThrowError(
      expect.objectContaining({ code: "CHATBOT_INPUT_NOT_FOUND" }),
    );
  });

  it("throws CHATBOT_PAGE_NOT_READY on an empty page URL", async () => {
    const driver = new FakeBrowserDriver();
    driver.urlValue = "";
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await expect(adapter.connect()).rejects.toThrowError(
      expect.objectContaining({ code: "CHATBOT_PAGE_NOT_READY" }),
    );
  });

  it("marks ready on a healthy page", async () => {
    const adapter = new PlaywrightChatbotAdapter(baseOptions, new FakeBrowserDriver());
    await expect(adapter.connect()).resolves.toBeUndefined();
  });
});

describe("PlaywrightChatbotAdapter.send (response detection)", () => {
  it("waits for a streaming response and extracts the complete text", async () => {
    const driver = new FakeBrowserDriver();
    driver.queueReply(["hel", "lo ", "wor", "ld"]);
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await adapter.connect();

    const response = await adapter.send({ system: "", task: "hi", tools: [] });
    expect(response).toEqual({ type: "final", content: "hello world" });
  });

  it("parses a tool-call response into a structured ModelResponse", async () => {
    const driver = new FakeBrowserDriver();
    driver.queueReply(['<tool_call>{"id":"call_1","name":"read_file","arguments":{"path":"a.ts"}}</tool_call>']);
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await adapter.connect();

    const response = await adapter.send({ system: "", task: "hi", tools: [] });
    expect(response.type).toBe("tool_call");
    if (response.type === "tool_call") {
      expect(response.toolCalls).toHaveLength(1);
      expect(response.toolCalls[0]?.name).toBe("read_file");
    }
  });

  it("throws CHATBOT_RESPONSE_TIMEOUT when no response appears", async () => {
    const driver = new FakeBrowserDriver();
    driver.autoRespond = false;
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await adapter.connect();
    await expect(adapter.send({ system: "", task: "hi", tools: [] })).rejects.toThrowError(
      expect.objectContaining({ code: "CHATBOT_RESPONSE_TIMEOUT" }),
    );
  });

  it("throws CHATBOT_RESPONSE_NOT_FOUND for an empty response", async () => {
    const driver = new FakeBrowserDriver();
    driver.queueReply([""]);
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await adapter.connect();
    await expect(adapter.send({ system: "", task: "hi", tools: [] })).rejects.toThrowError(
      expect.objectContaining({ code: "CHATBOT_RESPONSE_NOT_FOUND" }),
    );
  });

  it("recovers once when the page closes mid-request", async () => {
    const driver = new FakeBrowserDriver();
    const adapter = new PlaywrightChatbotAdapter(baseOptions, driver);
    await adapter.connect();

    driver.closed = true; // simulate the page closing
    driver.queueReply(["recovered"]);
    const response = await adapter.send({ system: "", task: "hi", tools: [] });
    expect(response).toEqual({ type: "final", content: "recovered" });
  });
});
