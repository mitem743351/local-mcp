import { z } from "zod";
import { Workspace, type SearchMatch, type WorkspaceEntry } from "./workspace.js";

/**
 * Tool definitions shared by the MCP surface (index.ts) and the brain's
 * internal dispatcher. Keeping the schemas in one place guarantees the
 * chatbot's structured tool requests and the MCP tools validate identically.
 */

export const ListFilesArgs = z.object({
  path: z.string().optional().describe("Relative directory inside the workspace."),
});

export const ReadFileArgs = z.object({
  path: z.string().describe("Relative path to a file inside the workspace."),
});

export const WriteFileArgs = z.object({
  path: z.string().describe("Relative path to a file inside the workspace."),
  content: z.string().describe("Full contents to write."),
});

export const SearchFilesArgs = z.object({
  query: z.string().describe("Text to search for."),
  path: z.string().optional().describe("Relative directory to search."),
});

export const TOOL_SCHEMAS = {
  list_files: ListFilesArgs,
  read_file: ReadFileArgs,
  write_file: WriteFileArgs,
  search_files: SearchFilesArgs,
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;
export const TOOL_NAMES = Object.keys(TOOL_SCHEMAS) as ToolName[];

/** Result of executing a tool, in a shape suitable for the chatbot and MCP. */
export interface ToolResult {
  name: string;
  ok: boolean;
  /** Human-readable success output or empty on failure. */
  result?: string;
  /** Error message when `ok` is false. */
  error?: string;
}

/**
 * Validate and execute a tool by name. Returns a ToolResult rather than
 * throwing, so the brain can feed errors back to the chatbot as a normal
 * tool result and let it self-correct.
 */
export function executeTool(
  name: string,
  args: unknown,
  workspace: Workspace,
): ToolResult {
  const schema = TOOL_SCHEMAS[name as ToolName];
  if (!schema) {
    return { name, ok: false, error: `unknown tool: ${name}` };
  }

  let parsed: z.infer<(typeof schema)>;
  try {
    parsed = schema.parse(args);
  } catch (err) {
    const message = err instanceof z.ZodError ? err.issues.map((i) => i.message).join("; ") : (err as Error).message;
    return { name, ok: false, error: `invalid arguments: ${message}` };
  }

  try {
    switch (name as ToolName) {
      case "list_files": {
        const args = parsed as z.infer<typeof ListFilesArgs>;
        const entries = workspace.list(args.path);
        return { name, ok: true, result: formatEntries(entries) };
      }
      case "read_file": {
        const args = parsed as z.infer<typeof ReadFileArgs>;
        const content = workspace.readFile(args.path);
        return { name, ok: true, result: content };
      }
      case "write_file": {
        const args = parsed as z.infer<typeof WriteFileArgs>;
        workspace.writeFile(args.path, args.content);
        return { name, ok: true, result: `wrote ${args.path} (${args.content.length} characters)` };
      }
      case "search_files": {
        const args = parsed as z.infer<typeof SearchFilesArgs>;
        const matches = workspace.search(args.query, args.path);
        return { name, ok: true, result: formatMatches(matches, args.query) };
      }
      default:
        return { name, ok: false, error: `unknown tool: ${name}` };
    }
  } catch (err) {
    return { name, ok: false, error: (err as Error).message };
  }
}

function formatEntries(entries: WorkspaceEntry[]): string {
  if (entries.length === 0) return "(empty directory)";
  return entries.map((e) => `${e.type === "directory" ? "[dir]" : "[file]"} ${e.name}`).join("\n");
}

function formatMatches(matches: SearchMatch[], query: string): string {
  if (matches.length === 0) return `no matches for "${query}"`;
  const lines = matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
  if (matches.length >= 500) lines.push("... (results truncated)");
  return lines.join("\n");
}
