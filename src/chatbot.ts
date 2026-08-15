import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { SelectorConfig } from "./config.js";
import {
  parseModelResponse,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from "./protocol.js";

export interface ChatbotOptions {
  url: string;
  profileDir: string;
  headless: boolean;
  timeoutMs: number;
  selectors: SelectorConfig;
}

/**
 * Playwright-based model adapter. This is the ONLY place that knows about the
 * browser: launch, DOM selectors, waits, and response extraction. It presents a
 * model-like abstraction (`ModelAdapter`) to the Brain and translates the raw
 * assistant text into a structured `ModelResponse`.
 */
export class PlaywrightChatbotAdapter implements ModelAdapter {
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(private readonly options: ChatbotOptions) {}

  async connect(): Promise<void> {
    if (this.page) return;

    const profileDir = path.resolve(this.options.profileDir);
    fs.mkdirSync(profileDir, { recursive: true });

    try {
      this.context = await chromium.launchPersistentContext(profileDir, {
        headless: this.options.headless,
        viewport: { width: 1280, height: 900 },
      });
    } catch (err) {
      throw new Error(`browser startup failed: ${(err as Error).message}`);
    }

    // Reuse an already-open tab when the browser was launched with a saved
    // session, otherwise open a fresh page on the chatbot URL.
    this.page = this.context.pages()[0] ?? (await this.context.newPage());

    try {
      await this.page.goto(this.options.url, {
        waitUntil: "domcontentloaded",
        timeout: this.options.timeoutMs,
      });
    } catch (err) {
      throw new Error(`chatbot page unavailable at ${this.options.url}: ${(err as Error).message}`);
    }
  }

  /** Render a ModelRequest into a single chat message and send it. */
  async send(request: ModelRequest): Promise<ModelResponse> {
    const text = await this.sendRawMessage(renderMessage(request));
    return parseModelResponse(text);
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    this.page = null;
  }

  private async sendRawMessage(message: string): Promise<string> {
    if (!this.page) throw new Error("chatbot is not connected; call connect() first");

    const s = this.options.selectors;

    const input = this.page.locator(s.input).first();
    await input.waitFor({ state: "visible", timeout: this.options.timeoutMs }).catch(() => {
      throw new Error(`chatbot input not found (selector: ${s.input})`);
    });

    await input.click();
    await input.fill(message);

    const before = await this.countAssistantMessages();

    if (s.submitButton) {
      await this.page.locator(s.submitButton).first().click();
    } else if (s.submitWithEnter) {
      await input.press("Enter");
    } else {
      throw new Error("no submit mechanism configured (set submitButton or submitWithEnter)");
    }

    await this.waitForResponse(before);
    return this.extractAssistantText();
  }

  private async countAssistantMessages(): Promise<number> {
    if (!this.page) return 0;
    return this.page.locator(this.options.selectors.assistantMessage).count();
  }

  /**
   * Wait until the assistant has started answering and then finished.
   *
   * Two complementary signals are used, in order of reliability:
   *  1. A "stop generating" control (if configured) is visible while the bot
   *     is typing and disappears when done.
   *  2. Otherwise the last assistant message text must remain unchanged for
   *     `idleMs`.
   */
  private async waitForResponse(beforeCount: number): Promise<void> {
    const page = this.page!;
    const { assistantMessage, stopGenerating, idleMs } = this.options.selectors;
    const timeout = this.options.timeoutMs;

    // 1. Wait for a response to begin.
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const count = await page.locator(assistantMessage).count();
      const generating = stopGenerating ? (await page.locator(stopGenerating).count()) > 0 : false;
      if (count > beforeCount || generating) break;
      await page.waitForTimeout(250);
    }

    // 2. If a stop control exists, wait for it to disappear.
    if (stopGenerating) {
      const stop = page.locator(stopGenerating);
      try {
        await stop
          .waitFor({ state: "visible", timeout: timeout - (Date.now() - start) })
          .catch(() => {});
        await stop
          .waitFor({ state: "detached", timeout: timeout })
          .catch(() => {
            // Fall through to the idle check below if it never detaches.
          });
      } catch {
        // ignore; idle check below is the final guard
      }
    }

    // 3. Wait for the last assistant message to stop changing.
    let last = "";
    let stableFor = 0;
    const idleStart = Date.now();
    while (Date.now() - idleStart < timeout) {
      const text = await this.extractAssistantText().catch(() => "");
      if (text === last) {
        stableFor += 250;
        if (stableFor >= idleMs) break;
      } else {
        last = text;
        stableFor = 0;
      }
      await page.waitForTimeout(250);
    }

    if (Date.now() - idleStart >= timeout && last === "") {
      throw new Error("chatbot response timeout: no assistant response received");
    }
  }

  private async extractAssistantText(): Promise<string> {
    const page = this.page!;
    const messages = page.locator(this.options.selectors.assistantMessage);
    const count = await messages.count();
    if (count === 0) return "";
    const text = await messages.nth(count - 1).innerText();
    return text.trim();
  }
}

/** Render a ModelRequest into the plain-text message typed into the chatbox. */
function renderMessage(request: ModelRequest): string {
  const parts: string[] = [];
  if (request.system.trim() !== "") parts.push(request.system);
  parts.push(request.task);
  return parts.join("\n\n---\n\n");
}
