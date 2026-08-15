import { z } from "zod";
import { Workspace, type SearchMatch, type WorkspaceEntry } from "./workspace.js";

/**
 * A canonical tool owned by the MCP server. One definition drives the MCP tool
 * schema (inputSchema.shape), validation (safeParse), and execution (execute).
 */
export interface AgentTool {
  name: string;
  description: string;
  inputSchema: z.ZodObject<Record<string, z.ZodTypeAny>>;
  // `args` has already been validated by the registry before execution.
  execute(args: any): unknown | Promise<unknown>;
}

/** The MCP server's tool registry: the capability boundary of the system. */
export class ToolRegistry {
  private tools = new Map<string, AgentTool>();

  register(tool: AgentTool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`duplicate tool registration: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  list(): AgentTool[] {
    return [...this.tools.values()];
  }

  /**
   * Validate and execute a tool call by name. Throws on unknown tool, invalid
   * arguments, or execution failure; callers translate that into an MCP error.
   */
  async execute(name: string, rawArgs: unknown): Promise<unknown> {
    const tool = this.get(name);
    if (!tool) throw new Error(`unknown tool: ${name}`);

    const parsed = tool.inputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new Error(`invalid arguments: ${formatZodIssues(parsed.error)}`);
    }

    return tool.execute(parsed.data);
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((i) => i.message).join("; ");
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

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

/** Build the canonical registry for this server. */
export function createToolRegistry(workspace: Workspace): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register({
    name: "list_files",
    description: "List files and directories in the workspace.",
    inputSchema: ListFilesArgs,
    execute: (args) => formatEntries(workspace.list(args.path)),
  });

  registry.register({
    name: "read_file",
    description: "Read a file.",
    inputSchema: ReadFileArgs,
    execute: (args) => workspace.readFile(args.path),
  });

  registry.register({
    name: "write_file",
    description: "Write a file.",
    inputSchema: WriteFileArgs,
    execute: (args) => {
      workspace.writeFile(args.path, args.content);
      return `wrote ${args.path} (${args.content.length} characters)`;
    },
  });

  registry.register({
    name: "search_files",
    description: "Search files for text.",
    inputSchema: SearchFilesArgs,
    execute: (args) => formatMatches(workspace.search(args.query, args.path), args.query),
  });

  return registry;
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
