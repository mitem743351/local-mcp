import { describe, expect, it } from "vitest";
import { ConfigSchema, SelectorConfigSchema } from "../src/config.js";

describe("SelectorConfigSchema (browser selectors)", () => {
  it("provides defaults for input, submit, assistant, and auth selectors", () => {
    const s = SelectorConfigSchema.parse({});
    expect(s.input).toBe("textarea, div[contenteditable='true']");
    expect(s.submitWithEnter).toBe(true);
    expect(s.assistantMessage).toContain("assistant");
    expect(s.authIndicator).toBe("input[type='password']");
  });

  it("allows overriding selectors", () => {
    const s = SelectorConfigSchema.parse({ input: "#prompt", stopGenerating: "#stop" });
    expect(s.input).toBe("#prompt");
    expect(s.stopGenerating).toBe("#stop");
  });
});

describe("ConfigSchema (browser configuration)", () => {
  it("fills response/idle/debug defaults", () => {
    const c = ConfigSchema.parse({ chatbotUrl: "https://x", workspaceRoot: "/w" });
    expect(c.timeoutMs).toBe(120_000);
    expect(c.responseTimeoutMs).toBe(120_000);
    expect(c.idleTimeoutMs).toBe(3_000);
    expect(c.debug).toBe(false);
    expect(c.debugDir).toBe("./.debug");
    expect(c.headless).toBe(true);
    expect(c.playwrightProfileDir).toBe("./browser-profile");
  });

  it("rejects config missing chatbotUrl", () => {
    expect(() => ConfigSchema.parse({ workspaceRoot: "/w" })).toThrow();
  });

  it("rejects config missing workspaceRoot", () => {
    expect(() => ConfigSchema.parse({ chatbotUrl: "https://x" })).toThrow();
  });
});
