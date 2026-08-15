import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { Config, SelectorConfig } from "./config.js";
import { log } from "./logger.js";
import {
  parseModelResponse,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from "./protocol.js";

/**
 * A clear, categorized error for every browser failure. The Brain (and the MCP
 * surface) surface `code` + `message`; the raw Playwright exception is kept on
 * `cause` for debug logging and never exposed as the primary MCP response.
 */
export type ChatbotErrorCode =
  | "CHATBOT_BROWSER_START_FAILED"
  | "CHATBOT_NAVIGATION_FAILED"
  | "CHATBOT_AUTH_REQUIRED"
  | "CHATBOT_PAGE_NOT_READY"
  | "CHATBOT_INPUT_NOT_FOUND"
  | "CHATBOT_SUBMIT_FAILED"
  | "CHATBOT_RESPONSE_TIMEOUT"
  | "CHATBOT_RESPONSE_NOT_FOUND"
  | "CHATBOT_PAGE_CLOSED"
  | "CHATBOT_INVALID_RESPONSE";

export class ChatbotError extends Error {
  readonly code: ChatbotErrorCode;
  readonly cause?: unknown;

  constructor(code: ChatbotErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "ChatbotError";
    this.code = code;
    this.cause = cause;
  }
}

export type ReadinessState = "READY" | "AUTH_REQUIRED" | "PAGE_ERROR" | "INPUT_NOT_FOUND";

/** Adapter configuration. */
export interface ChatbotOptions {
  url: string;
  profileDir: string;
  headless: boolean;
  /** Navigation / page-load timeout (ms). */
  timeoutMs: number;
  /** How long to wait for a complete assistant response (ms). */
  responseTimeoutMs: number;
  /** Idle window used to decide generation has finished (ms). */
  idleTimeoutMs: number;
  /** Poll interval for DOM observations (ms). Small in tests. */
  pollIntervalMs?: number;
  /** Enable diagnostic logging + debug artifacts. */
  debug: boolean;
  /** Directory for debug artifacts. */
  debugDir: string;
  /** Optional regex matched against the page URL to detect an auth redirect. */
  authUrlPattern?: string;
  selectors: SelectorConfig;
}

const DEFAULT_POLL_INTERVAL_MS = 250;

/** Build the adapter options object from a parsed Config (single source of truth). */
export function chatbotOptionsFromConfig(config: Config): ChatbotOptions {
  return {
    url: config.chatbotUrl,
    profileDir: config.playwrightProfileDir,
    headless: config.headless,
    timeoutMs: config.timeoutMs,
    responseTimeoutMs: config.responseTimeoutMs,
    idleTimeoutMs: config.idleTimeoutMs,
    debug: config.debug,
    debugDir: config.debugDir,
    authUrlPattern: config.authUrlPattern,
    selectors: config.selectors,
  };
}

/**
 * A thin wrapper over the browser so the orchestration logic can be unit-tested
 * without a real browser. The Playwright implementation (and only it) contains
 * selectors / DOM queries. It never touches the workspace filesystem.
 */
export interface BrowserDriver {
  connect(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  url(): Promise<string>;
  isInputVisible(): Promise<boolean>;
  isAuthVisible(): Promise<boolean>;
  assistantCount(): Promise<number>;
  assistantTextAt(index: number): Promise<string>;
  isGenerating(): Promise<boolean>;
  fillInput(text: string): Promise<void>;
  submit(): Promise<void>;
  saveDiagnostics(dir: string, name: string): Promise<void>;
}

/**
 * Playwright-based model adapter. Presents a model-like abstraction
 * (`ModelAdapter`) to the Brain: it reliably transmits a model request and
 * returns the model's completed response text. All browser/DOM specifics live
 * here (and in `PlaywrightBrowserDriver`).
 */
export class PlaywrightChatbotAdapter implements ModelAdapter {
  private readonly driver: BrowserDriver;
  private ready = false;
  private recoveryAttempted = false;

  constructor(private readonly options: ChatbotOptions, driver?: BrowserDriver) {
    this.driver = driver ?? new PlaywrightBrowserDriver(options);
  }

  private get pollIntervalMs(): number {
    return this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  /**
   * Establish a deterministic usable state: launch, load CHATBOT_URL, wait for
   * readiness, then verify the expected chatbot UI exists.
   */
  async connect(): Promise<void> {
    if (this.ready) return;

    try {
      await this.driver.connect();
    } catch (err) {
      if (err instanceof ChatbotError) throw err;
      throw new ChatbotError(
        "CHATBOT_BROWSER_START_FAILED",
        `browser startup failed: ${(err as Error).message}`,
        err,
      );
    }
    this.debug("browser started", {});
    this.debug("page loaded", { url: await this.driver.url().catch(() => "") });

    const readiness = await this.checkReadiness();
    if (readiness !== "READY") throw this.readinessError(readiness);

    this.debug("chatbot ready", {});
    this.ready = true;
    this.recoveryAttempted = false;
  }

  async send(request: ModelRequest): Promise<ModelResponse> {
    const text = await this.sendRawMessage(renderMessage(request));
    this.debug("response extracted", { length: text.length });
    return parseModelResponse(text);
  }

  async close(): Promise<void> {
    this.ready = false;
    await this.driver.close();
  }

  // -- internals ------------------------------------------------------------

  private async checkReadiness(): Promise<ReadinessState> {
    const url = await this.driver.url().catch(() => "");
    const inputVisible = await this.driver.isInputVisible().catch(() => false);
    const authVisible = await this.driver.isAuthVisible().catch(() => false);
    return classifyReadiness({ url, inputVisible, authVisible }, this.options);
  }

  private readinessError(state: Exclude<ReadinessState, "READY">): ChatbotError {
    switch (state) {
      case "AUTH_REQUIRED":
        this.debug("authentication detected", {});
        return new ChatbotError(
          "CHATBOT_AUTH_REQUIRED",
          "authentication required: log in to the chatbot manually. " +
            "Start with CHATBOT_HEADLESS=false, sign in once in the opened browser, " +
            "then restart using the same PLAYWRIGHT_PROFILE_DIR.",
        );
      case "PAGE_ERROR":
        return new ChatbotError(
          "CHATBOT_PAGE_NOT_READY",
          "the chatbot page did not load correctly.",
        );
      case "INPUT_NOT_FOUND":
        return new ChatbotError(
          "CHATBOT_INPUT_NOT_FOUND",
          `chatbot input not found (selector: ${this.options.selectors.input}). ` +
            "Adjust CHATBOT_INPUT_SELECTOR for your chatbot.",
        );
    }
  }

  private sendRawMessage(message: string): Promise<string> {
    this.ensureReady();
    return this.sendWithRecovery(message);
  }

  private async sendWithRecovery(message: string): Promise<string> {
    try {
      return await this.sendOnce(message);
    } catch (err) {
      if (this.shouldRecover(err)) {
        this.recoveryAttempted = true;
        this.debug("recovery", { error: err instanceof Error ? err.message : String(err) });
        await this.saveDiagnostics("recovery");
        try {
          await this.recover();
          return await this.sendOnce(message);
        } catch (recoveryErr) {
          await this.saveDiagnostics("recovery_failed");
          throw recoveryErr;
        }
      }
      await this.saveDiagnostics("send_failed");
      throw err;
    }
  }

  private shouldRecover(err: unknown): boolean {
    if (this.recoveryAttempted) return false;
    if (!(err instanceof ChatbotError)) return false;
    return [
      "CHATBOT_PAGE_CLOSED",
      "CHATBOT_PAGE_NOT_READY",
      "CHATBOT_INPUT_NOT_FOUND",
    ].includes(err.code);
  }

  /** Reload/reconnect once and verify readiness again. */
  private async recover(): Promise<void> {
    this.ready = false;
    await this.driver.close().catch(() => {});
    await this.driver.connect();
    const readiness = await this.checkReadiness();
    if (readiness !== "READY") throw this.readinessError(readiness);
    this.ready = true;
  }

  private ensureReady(): void {
    if (!this.ready) {
      throw new ChatbotError("CHATBOT_PAGE_NOT_READY", "chatbot is not connected; call connect() first.");
    }
  }

  private async sendOnce(message: string): Promise<string> {
    if (this.driver.isClosed()) {
      throw new ChatbotError("CHATBOT_PAGE_CLOSED", "the chatbot page was closed.");
    }

    const inputVisible = await this.driver.isInputVisible().catch(() => false);
    if (!inputVisible) {
      const readiness = await this.checkReadiness();
      if (readiness === "AUTH_REQUIRED") {
        throw new ChatbotError("CHATBOT_AUTH_REQUIRED", "authentication required: log in to the chatbot manually.");
      }
      throw new ChatbotError(
        "CHATBOT_INPUT_NOT_FOUND",
        `chatbot input not found (selector: ${this.options.selectors.input}).`,
      );
    }
    this.debug("input detected", {});

    // Capture the current assistant state so we can identify the NEW response.
    const beforeCount = await this.driver.assistantCount();

    try {
      await this.driver.fillInput(message);
      await this.driver.submit();
    } catch (err) {
      throw new ChatbotError(
        "CHATBOT_SUBMIT_FAILED",
        `failed to submit the message: ${(err as Error).message}`,
        err,
      );
    }
    this.debug("request submitted", {});

    return this.waitForCompletedResponse(beforeCount);
  }

  /**
   * Identify the response produced by the current request (a new assistant
   * message appended after `beforeCount`), wait for generation to finish, and
   * return its final text.
   */
  private async waitForCompletedResponse(beforeCount: number): Promise<string> {
    const pollMs = this.pollIntervalMs;
    const responseTimeoutMs = this.options.responseTimeoutMs;
    const idleMs = this.options.idleTimeoutMs;

    // Phase 1: wait for a new assistant message to appear.
    let targetIndex = -1;
    const start = Date.now();
    while (Date.now() - start < responseTimeoutMs) {
      this.assertOpen();
      const count = await this.driver.assistantCount();
      if (count > beforeCount) {
        targetIndex = count - 1;
        break;
      }
      await sleep(pollMs);
    }

    if (targetIndex === -1) {
      throw new ChatbotError(
        "CHATBOT_RESPONSE_TIMEOUT",
        `no assistant response detected within ${responseTimeoutMs}ms.`,
      );
    }
    this.debug("assistant response detected", { index: targetIndex });

    // Phase 2: wait for generation to finish (stop control gone + idle window).
    let lastText = "";
    let stableMs = 0;
    const completeStart = Date.now();
    while (Date.now() - completeStart < responseTimeoutMs) {
      this.assertOpen();
      const text = (await this.driver.assistantTextAt(targetIndex).catch(() => "")).trim();
      const generating = await this.driver.isGenerating().catch(() => false);
      if (generating) {
        lastText = text;
        stableMs = 0;
        await sleep(pollMs);
        continue;
      }
      const state = updateStability(text, lastText, stableMs, pollMs, idleMs);
      lastText = text;
      stableMs = state.stableMs;
      if (state.done) break;
      await sleep(pollMs);
    }

    const finalText = (await this.driver.assistantTextAt(targetIndex).catch(() => "")).trim();
    if (finalText === "") {
      throw new ChatbotError("CHATBOT_RESPONSE_NOT_FOUND", "assistant response was empty.");
    }
    this.debug("response completed", { length: finalText.length });
    return finalText;
  }

  private assertOpen(): void {
    if (this.driver.isClosed()) {
      throw new ChatbotError("CHATBOT_PAGE_CLOSED", "the chatbot page was closed.");
    }
  }

  private async saveDiagnostics(name: string): Promise<void> {
    if (!this.options.debug) return;
    try {
      await this.driver.saveDiagnostics(this.options.debugDir, name);
    } catch {
      /* diagnostics are best-effort */
    }
  }

  private debug(event: string, fields: Record<string, unknown> = {}): void {
    if (!this.options.debug) return;
    log(`chatbot:${event}`, fields);
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without a browser)
// ---------------------------------------------------------------------------

/** Classify the page into a readiness state from an abstract snapshot. */
export function classifyReadiness(
  state: { url: string; inputVisible: boolean; authVisible: boolean },
  options: { authUrlPattern?: string },
): ReadinessState {
  if (!state.url || state.url.startsWith("about:")) return "PAGE_ERROR";
  if (state.inputVisible) return "READY";
  if (state.authVisible) return "AUTH_REQUIRED";
  if (options.authUrlPattern && matchesPattern(state.url, options.authUrlPattern)) {
    return "AUTH_REQUIRED";
  }
  return "INPUT_NOT_FOUND";
}

function matchesPattern(url: string, pattern: string): boolean {
  try {
    return new RegExp(pattern).test(url);
  } catch {
    return false;
  }
}

export interface StabilityResult {
  stableMs: number;
  done: boolean;
}

/** Advance the idle-stability state machine used for completion detection. */
export function updateStability(
  text: string,
  prevText: string,
  stableMs: number,
  pollMs: number,
  idleMs: number,
): StabilityResult {
  if (text !== prevText) return { stableMs: 0, done: false };
  const next = stableMs + pollMs;
  return { stableMs: next, done: next >= idleMs };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Render a ModelRequest into the plain-text message typed into the chatbox. */
function renderMessage(request: ModelRequest): string {
  const parts: string[] = [];
  if (request.system.trim() !== "") parts.push(request.system);
  parts.push(request.task);
  return parts.join("\n\n---\n\n");
}

// ---------------------------------------------------------------------------
// Playwright driver
// ---------------------------------------------------------------------------

class PlaywrightBrowserDriver implements BrowserDriver {
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(private readonly options: ChatbotOptions) {}

  async connect(): Promise<void> {
    if (this.page) return;

    // Persistent profile: never delete or recreate an existing profile dir.
    const profileDir = path.resolve(this.options.profileDir);
    fs.mkdirSync(profileDir, { recursive: true });

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        headless: this.options.headless,
        viewport: { width: 1280, height: 900 },
      });
    } catch (err) {
      throw new ChatbotError(
        "CHATBOT_BROWSER_START_FAILED",
        `browser startup failed: ${(err as Error).message}`,
        err,
      );
    }
    this.context = context;
    this.page = context.pages()[0] ?? (await context.newPage());

    try {
      await this.page.goto(this.options.url, {
        waitUntil: "domcontentloaded",
        timeout: this.options.timeoutMs,
      });
    } catch (err) {
      throw new ChatbotError(
        "CHATBOT_NAVIGATION_FAILED",
        `navigation to ${this.options.url} failed: ${(err as Error).message}`,
        err,
      );
    }
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    this.page = null;
  }

  isClosed(): boolean {
    return this.page === null || this.page.isClosed();
  }

  async url(): Promise<string> {
    return this.page?.url() ?? "";
  }

  async isInputVisible(): Promise<boolean> {
    if (!this.page) return false;
    return this.page.locator(this.options.selectors.input).first().isVisible().catch(() => false);
  }

  async isAuthVisible(): Promise<boolean> {
    if (!this.page) return false;
    const sel = this.options.selectors.authIndicator;
    if (!sel) return false;
    return this.page.locator(sel).first().isVisible().catch(() => false);
  }

  async assistantCount(): Promise<number> {
    if (!this.page) return 0;
    return this.page.locator(this.options.selectors.assistantMessage).count();
  }

  async assistantTextAt(index: number): Promise<string> {
    if (!this.page) return "";
    const locator = this.page.locator(this.options.selectors.assistantMessage).nth(index);
    return (await locator.innerText().catch(() => "")).trim();
  }

  async isGenerating(): Promise<boolean> {
    if (!this.page) return false;
    const sel = this.options.selectors.stopGenerating;
    if (!sel) return false;
    return this.page.locator(sel).first().isVisible().catch(() => false);
  }

  async fillInput(text: string): Promise<void> {
    const page = this.page;
    if (!page) throw new Error("no page");
    const input = page.locator(this.options.selectors.input).first();
    await input.click();
    await input.fill(text);
  }

  async submit(): Promise<void> {
    const page = this.page;
    if (!page) throw new Error("no page");
    const s = this.options.selectors;
    if (s.submitButton) {
      await page.locator(s.submitButton).first().click();
    } else if (s.submitWithEnter) {
      await page.locator(s.input).first().press("Enter");
    } else {
      throw new Error("no submit mechanism configured (set submitButton or submitWithEnter)");
    }
  }

  async saveDiagnostics(dir: string, name: string): Promise<void> {
    const page = this.page;
    if (!page) return;
    const target = path.resolve(dir);
    fs.mkdirSync(target, { recursive: true });
    const safe = name.replace(/[^a-zA-Z0-9_-]+/g, "_");
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const base = `${safe}_${ts}`;
    await page
      .screenshot({ path: path.join(target, `${base}.png`), fullPage: false })
      .catch(() => {});
    const html = await page.content().catch(() => "");
    if (html) fs.writeFileSync(path.join(target, `${base}.html`), html);
  }
}
