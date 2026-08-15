import fs from "node:fs";
import path from "node:path";

/**
 * All local file access for the agent goes through this class. It enforces a
 * single workspace root and rejects anything that would escape it.
 */
export class Workspace {
  /** Fully resolved (realpath) workspace root. */
  readonly root: string;

  constructor(root: string) {
    const abs = path.resolve(root);
    if (!fs.existsSync(abs)) {
      throw new Error(`Workspace root does not exist: ${abs}`);
    }
    if (!fs.statSync(abs).isDirectory()) {
      throw new Error(`Workspace root is not a directory: ${abs}`);
    }
    this.root = fs.realpathSync(abs);
  }

  /**
   * Resolve a user-supplied relative path to an absolute path that is
   * guaranteed to live under the workspace root. Throws otherwise.
   */
  resolvePath(relPath: string): string {
    if (typeof relPath !== "string" || relPath.trim() === "") {
      throw new WorkspaceError("path must be a non-empty string");
    }
    if (path.isAbsolute(relPath)) {
      throw new WorkspaceError("absolute paths are not allowed");
    }

    const normalized = path.normalize(relPath);
    if (
      normalized === ".." ||
      normalized.startsWith(`..${path.sep}`) ||
      normalized.includes(`${path.sep}..${path.sep}`)
    ) {
      throw new WorkspaceError("path traversal is not allowed");
    }

    const abs = path.resolve(this.root, normalized);
    const rel = path.relative(this.root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new WorkspaceError("path escapes the workspace root");
    }

    // Guard against symlink escapes: the deepest existing ancestor must
    // resolve to something still inside the (real) root.
    this.assertNoSymlinkEscape(abs);

    return abs;
  }

  /** Walk up from `abs` until an existing ancestor is found and check it. */
  private assertNoSymlinkEscape(abs: string): void {
    let cursor = abs;
    // Walk up to the nearest existing ancestor (the target itself may not
    // exist yet, e.g. for a write).
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return; // hit filesystem root
      cursor = parent;
    }

    const real = fs.realpathSync(cursor);
    const rel = path.relative(this.root, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new WorkspaceError("path resolves outside the workspace (symlink)");
    }
  }

  list(relPath?: string): WorkspaceEntry[] {
    const dir = relPath === undefined || relPath === "" ? this.root : this.resolvePath(relPath);
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`not a directory: ${relPath ?? "."}`);
    }
    const names = fs.readdirSync(dir, { withFileTypes: true });
    return names
      .sort((a, b) => {
        // Directories first, then alphabetical.
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? "directory" : "file",
      }));
  }

  readFile(relPath: string): string {
    const abs = this.resolvePath(relPath);
    if (!fs.existsSync(abs)) {
      throw new WorkspaceError(`file does not exist: ${relPath}`);
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      throw new WorkspaceError(`not a file: ${relPath}`);
    }
    return fs.readFileSync(abs, "utf8");
  }

  writeFile(relPath: string, content: string): void {
    const abs = this.resolvePath(relPath);
    // Reject writes that would clobber a directory.
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      throw new WorkspaceError(`not a file: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }

  search(query: string, relPath?: string): SearchMatch[] {
    if (typeof query !== "string" || query.trim() === "") {
      throw new WorkspaceError("query must be a non-empty string");
    }
    const dir = relPath === undefined || relPath === "" ? this.root : this.resolvePath(relPath);
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`not a directory: ${relPath ?? "."}`);
    }

    const matches: SearchMatch[] = [];
    const walk = (current: string) => {
      const entries = fs.readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const text = fs.readFileSync(full, "utf8");
          text.split("\n").forEach((line, index) => {
            if (line.toLowerCase().includes(query.toLowerCase())) {
              matches.push({
                path: path.relative(this.root, full),
                line: index + 1,
                text: line.trim().slice(0, 300),
              });
            }
          });
        }
      }
    };
    walk(dir);
    return matches.slice(0, 500);
  }
}

export interface WorkspaceEntry {
  name: string;
  type: "file" | "directory";
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}
