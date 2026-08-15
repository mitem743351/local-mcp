import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { z } from "zod";

// Load a local .env file if present. Values already set in the real
// environment take precedence (dotenv does not override by default).
loadEnv();

export const TransportSchema = z.enum(["stdio", "http", "both"]);

export const ConfigSchema = z.object({
  /** Absolute path to the single project directory the server may access. */
  workspaceRoot: z.string().min(1, "WORKSPACE_ROOT is required"),
  /** Which MCP transport(s) to serve: stdio (local clients), http (remote
   *  MCP / ChatGPT), or both. */
  transport: TransportSchema.default("stdio"),
  /** Bind address for the HTTP MCP transport (loopback by default). */
  httpHost: z.string().default("127.0.0.1"),
  /** Port for the HTTP MCP transport. */
  httpPort: z.number().int().positive().default(8080),
  /** Optional bearer token required on the HTTP transport. When unset the HTTP
   *  transport refuses remote connections unless explicitly enabled below. */
  apiKey: z.string().optional(),
  /** Allow unauthenticated HTTP access when no API key is set (local only). */
  allowUnauthenticated: z.boolean().default(false),
});

export type Config = z.infer<typeof ConfigSchema>;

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

  const filePath = process.env.CONFIG_FILE ?? path.resolve(process.cwd(), "config.json");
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

  pick("workspaceRoot", process.env.WORKSPACE_ROOT);
  pick("transport", process.env.MCP_TRANSPORT);
  pick("httpHost", process.env.MCP_HTTP_HOST);
  pick("httpPort", envNumber("MCP_HTTP_PORT"));
  pick("apiKey", process.env.MCP_API_KEY);
  pick("allowUnauthenticated", envBoolean("MCP_ALLOW_UNAUTHENTICATED"));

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
