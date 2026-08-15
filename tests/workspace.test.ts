import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Workspace, WorkspaceError } from "../src/workspace.js";

let root: string;
let ws: Workspace;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-ws-"));
  ws = new Workspace(root);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Workspace path security", () => {
  it("rejects absolute paths", () => {
    expect(() => ws.resolvePath("/etc/passwd")).toThrow(WorkspaceError);
  });

  it("rejects parent traversal", () => {
    expect(() => ws.resolvePath("../secret.txt")).toThrow(WorkspaceError);
    expect(() => ws.resolvePath("a/../../secret.txt")).toThrow(WorkspaceError);
    expect(() => ws.resolvePath("..")).toThrow(WorkspaceError);
  });

  it("rejects symlink escapes", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-out-"));
    try {
      fs.symlinkSync(outside, path.join(root, "link"));
      expect(() => ws.readFile("link/secret.txt")).toThrow(WorkspaceError);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("allows normal relative paths", () => {
    const abs = ws.resolvePath("src/a.ts");
    expect(abs).toBe(path.join(root, "src/a.ts"));
  });
});

describe("Workspace operations", () => {
  it("lists files and directories", () => {
    fs.writeFileSync(path.join(root, "a.txt"), "hello");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "b.txt"), "world");

    const entries = ws.list();
    expect(entries.map((e) => e.name)).toEqual(["sub", "a.txt"]);
    expect(entries.find((e) => e.name === "sub")?.type).toBe("directory");
  });

  it("reads and writes files", () => {
    ws.writeFile("dir/file.txt", "content");
    expect(ws.readFile("dir/file.txt")).toBe("content");
  });

  it("throws on missing file", () => {
    expect(() => ws.readFile("nope.txt")).toThrow(/does not exist/);
  });

  it("searches for text", () => {
    ws.writeFile("one.ts", "const x = 1;\nfunction foo() {}");
    ws.writeFile("two.ts", "foo bar");
    const matches = ws.search("foo");
    expect(matches).toHaveLength(2);
    expect(matches[0]?.line).toBe(2);
  });
});
