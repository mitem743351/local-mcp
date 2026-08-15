import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeTool } from "../src/tools.js";
import { Workspace } from "../src/workspace.js";

let root: string;
let ws: Workspace;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-tools-"));
  ws = new Workspace(root);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("executeTool", () => {
  it("rejects unknown tools", () => {
    const result = executeTool("rm_rf", {}, ws);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/unknown tool/);
  });

  it("rejects invalid arguments", () => {
    const result = executeTool("read_file", { path: 123 }, ws);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/invalid arguments/);
  });

  it("rejects missing required arguments", () => {
    const result = executeTool("read_file", {}, ws);
    expect(result.ok).toBe(false);
  });

  it("writes and reads a file", () => {
    const write = executeTool("write_file", { path: "a.txt", content: "hi" }, ws);
    expect(write.ok).toBe(true);

    const read = executeTool("read_file", { path: "a.txt" }, ws);
    expect(read.ok).toBe(true);
    expect(read.result).toBe("hi");
  });

  it("surfaces workspace errors instead of throwing", () => {
    const result = executeTool("read_file", { path: "../outside.txt" }, ws);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/path traversal/);
  });
});
