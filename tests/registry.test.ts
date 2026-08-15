import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createToolRegistry } from "../src/registry.js";
import { Workspace } from "../src/workspace.js";

let root: string;
let registry: ReturnType<typeof createToolRegistry>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-registry-"));
  registry = createToolRegistry(new Workspace(root));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("ToolRegistry", () => {
  it("registers exactly the four initial tools", () => {
    expect(registry.names().sort()).toEqual(["list_files", "read_file", "search_files", "write_file"]);
  });

  it("rejects unknown tools", async () => {
    await expect(registry.execute("rm_rf", {})).rejects.toThrow(/unknown tool/);
  });

  it("rejects invalid arguments", async () => {
    await expect(registry.execute("read_file", { path: 123 })).rejects.toThrow(/invalid arguments/);
  });

  it("rejects missing required arguments", async () => {
    await expect(registry.execute("read_file", {})).rejects.toThrow(/invalid arguments/);
  });

  it("writes and reads a file", async () => {
    await registry.execute("write_file", { path: "a.txt", content: "hi" });
    const content = await registry.execute("read_file", { path: "a.txt" });
    expect(content).toBe("hi");
  });

  it("surfaces workspace errors (path traversal)", async () => {
    await expect(registry.execute("read_file", { path: "../outside.txt" })).rejects.toThrow(
      /path traversal/,
    );
  });

  it('list_files with { path: "." } returns the workspace root contents', async () => {
    fs.writeFileSync(path.join(root, "Hellow.txt"), "x");
    fs.writeFileSync(path.join(root, "direct-test.txt"), "y");

    const result = (await registry.execute("list_files", { path: "." })) as string;
    expect(result).toContain("Hellow.txt");
    expect(result).toContain("direct-test.txt");
  });
});
