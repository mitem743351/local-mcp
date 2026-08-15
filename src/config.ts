import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { z } from "zod";

// Load a local .env file if present. Values already set in the real
// environment take precedence (dotenv does not override by default).
loadEnv();

/**
 * Selectors used to drive the web chatbot. Every chatbot has different DOM,
 * so these are configurable. Defaults target a generic ChatGPT-style layout.
 */
export const SelectorConfigSchema = z.object({
  /** Where the user types their message. */
  input: z.string().default("textarea, div[contenteditable='true']"),
  /** Optional button to click to submit (instead of pressing Enter). */
  submitButton: z.string().optional(),
  /** Press Enter to submit when no submit button is configured. */
  submitWithEnter: z.boolean().default(true),
  /** Selector matching assistant message bubbles. */
  assistantMessage: z.string().default("[data-message-author-role='assistant']"),
  /** Optional "stop generating" control: visible while the bot is typing. */
  stopGenerating: z.string().optional(),
  /** Selector whose presence indicates a login/authentication screen. */
  authIndicator: z.string().default("input[type='password']"),
});

export const ConfigSchema = z.object({
  /** URL of the web chatbot to drive. */
  chatbotUrl: z.string().min(1, "CHATBOT_URL is required"),
  /** Directory for the persistent Playwright browser profile (auth lives here). */
  playwrightProfileDir: z.string().default("./browser-profile"),
  /** Absolute path to the project the agent is allowed to modify. */
  workspaceRoot: z.string().min(1, "WORKSPACE_ROOT is required"),
  /** Run the browser headless. Turn off for interactive authentication. */
  headless: z.boolean().default(true),
  /** Navigation / page-load timeout (ms). */
  timeoutMs: z.number().positive().default(120_000),
  /** How long to wait for a complete assistant response (ms). */
  responseTimeoutMs: z.number().positive().default(120_000),
  /** Idle window used to decide generation has finished (ms). */
  idleTimeoutMs: z.number().positive().default(3_000),
  /** Enable diagnostic logging + debug artifacts (screenshots/html). */
  debug: z.boolean().default(false),
  /** Directory for debug artifacts (only written on failure, when debug is on). */
  debugDir: z.string().default("./.debug"),
  /** Optional regex matched against the page URL to detect an auth redirect. */
  authUrlPattern: z.string().optional(),
  selectors: SelectorConfigSchema.default({}),
  // --- OpenAI-compatible HTTP API -------------------------------------------
  /** Serve an OpenAI-compatible HTTP API alongside MCP. */
  openaiCompatEnabled: z.boolean().default(false),
  /** Bind address for the HTTP API (127.0.0.1 by default). */
  openaiCompatHost: z.string().default("127.0.0.1"),
  /** Port for the HTTP API. */
  openaiCompatPort: z.number().int().positive().default(8080),
  /** Model id advertised by /v1/models and accepted by /v1/chat/completions. */
  modelId: z.string().default("qwen-web"),
  /** Bearer token required to call the API. Unauthenticated local access only
   *  when unset AND allowNoAuth is true. */
  apiKey: z.string().optional(),
  /** Allow unauthenticated local access when no API_KEY is configured. */
  allowNoAuth: z.boolean().default(false),
});

export type Config = z.infer<typeof ConfigSchema>;
export type SelectorConfig = z.infer<typeof SelectorConfigSchema>;

function envBoolean(name: string): boolean | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Build the raw config object from a JSON file + environment variables.
 * Precedence: environment variables > config file > defaults.
 */
function collectRaw(): Record<string, unknown> {
  let fileConfig: Record<string, unknown> = {};

  const filePath =
    process.env.CONFIG_FILE ?? path.resolve(process.cwd(), "config.json");
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileConfig = parsed as Record<string, unknown>;
      }
    } catch (err) {
      throw new Error(`Failed to parse config file ${filePath}: ${(err as Error).message}`);
    }
  }

  const raw: Record<string, unknown> = { ...fileConfig };

  const pick = (key: string, value: unknown) => {
    if (value !== undefined) raw[key] = value;
  };

  pick("chatbotUrl", process.env.CHATBOT_URL);
  pick("playwrightProfileDir", process.env.PLAYWRIGHT_PROFILE_DIR);
  pick("workspaceRoot", process.env.WORKSPACE_ROOT);
  pick("headless", envBoolean("CHATBOT_HEADLESS"));
  pick("timeoutMs", envNumber("CHATBOT_TIMEOUT_MS"));
  pick("responseTimeoutMs", envNumber("CHATBOT_RESPONSE_TIMEOUT_MS"));
  pick("idleTimeoutMs", envNumber("CHATBOT_IDLE_TIMEOUT_MS"));
  pick("debug", envBoolean("DEBUG_CHATBOT"));
  pick("debugDir", process.env.DEBUG_DIR);
  pick("authUrlPattern", process.env.CHATBOT_AUTH_URL_PATTERN);

  pick("openaiCompatEnabled", envBoolean("OPENAI_COMPAT_ENABLED"));
  pick("openaiCompatHost", process.env.OPENAI_COMPAT_HOST);
  pick("openaiCompatPort", envNumber("OPENAI_COMPAT_PORT"));
  pick("modelId", process.env.MODEL_ID);
  pick("apiKey", process.env.API_KEY);
  pick("allowNoAuth", envBoolean("OPENAI_COMPAT_ALLOW_NO_AUTH"));

  const selectors = (raw.selectors ?? {}) as Record<string, unknown>;
  pick("selectors", {
    ...selectors,
    input: process.env.CHATBOT_INPUT_SELECTOR ?? selectors.input,
    submitButton: process.env.CHATBOT_SUBMIT_SELECTOR ?? selectors.submitButton,
    assistantMessage:
      process.env.CHATBOT_ASSISTANT_SELECTOR ?? selectors.assistantMessage,
    stopGenerating:
      process.env.CHATBOT_STOP_SELECTOR ?? selectors.stopGenerating,
    authIndicator:
      process.env.CHATBOT_AUTH_INDICATOR_SELECTOR ?? selectors.authIndicator,
  });

  // Backward compatibility: an older config.json may set "selectors.idleMs".
  // Treat it as the new top-level idleTimeoutMs when no explicit value exists.
  if (raw.idleTimeoutMs === undefined) {
    const legacyIdle = (selectors as Record<string, unknown>).idleMs;
    if (typeof legacyIdle === "number" && legacyIdle > 0) {
      raw.idleTimeoutMs = legacyIdle;
    }
  }

  return raw;
}

export function loadConfig(): Config {
  const parsed = ConfigSchema.safeParse(collectRaw());
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
