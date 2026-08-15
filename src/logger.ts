/**
 * Minimal structured logging. Logs go to stderr so the stdio MCP transport on
 * stdout stays clean. Never logs secrets or file contents.
 */
type Level = "info" | "error";

function write(level: Level, event: string, fields: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  process.stderr.write(`${line}\n`);
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  write("info", event, fields);
}

export function logError(event: string, err: unknown, fields: Record<string, unknown> = {}): void {
  write("error", event, { ...fields, message: err instanceof Error ? err.message : String(err) });
}
