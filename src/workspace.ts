import fs from "node:fs";
import path from "node:path";

/**
 * A minimal subset of the `path` API so the pure path helpers can be exercised
 * with either the platform `path` module or `path.win32` in tests.
 */
export interface PathApi {
  normalize(p: string): string;
  resolve(...parts: string[]): string;
  relative(from: string, to: string): string;
  isAbsolute(p: string): boolean;
  sep: string;
  dirname(p: string): string;
}

/**
 * Normalize a path for *comparison only* (never for filesystem access).
 *
 * On Windows, `fs.realpathSync()` can return a verbatim `\\?\D:\...` path (via
 * `GetFinalPathNameByHandle`) and may differ from the configured root only in
 * case. Both forms refer to the same file, so we strip the `\\?\` prefix and
 * compare case-insensitively. This is a no-op on POSIX.
 */
export function canonicalizePath(p: string, pathApi: PathApi, isWindows: boolean): string {
  let out = pathApi.normalize(p);
  if (isWindows) {
    if (out.startsWith("\\\\?\\")) out = out.slice(4);
    out = out.toLowerCase();
  }
  return out;
}

/**
 * True when `candidate` is the root itself or a descendant of `root`,
 * regardless of Windows `\\?\` prefix / case differences.
 */
export function isWithinRoot(root: string, candidate: string, pathApi: PathApi, isWindows: boolean): boolean {
  const a = canonicalizePath(root, pathApi, isWindows);
  const b = canonicalizePath(candidate, pathApi, isWindows);
  const rel = pathApi.relative(a, b);
  if (rel === "") return true; // candidate === root
  if (rel === ".." || rel.startsWith(`..${pathApi.sep}`)) return false;
  return !pathApi.isAbsolute(rel);
}

/**
 * All local file access for the agent goes through this class. It enforces a
 * single workspace root and rejects anything that would escape it.
 */
export class Workspace {
  /** Fully resolved (realpath) workspace root. */
  readonly root: string;
  private readonly isWindows = process.platform === "win32";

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

    // "." (and equivalent forms like "./") means the workspace root itself.
    if (normalized === "." || normalized === "") {
      return this.root;
    }

    const abs = path.resolve(this.root, normalized);
    if (!isWithinRoot(this.root, abs, path, this.isWindows)) {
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
    if (!isWithinRoot(this.root, real, path, this.isWindows)) {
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
