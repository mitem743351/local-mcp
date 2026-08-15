import pathWin32 from "node:path/win32";
import { describe, expect, it } from "vitest";
import { canonicalizePath, isWithinRoot } from "../src/workspace.js";

// The path `fs.realpathSync()` can return on Windows for a configured root
// (GetFinalPathNameByHandle returns a verbatim `\\?\`-prefixed path).
const ROOT = "D:\\Users\\Noone\\Downloads\\local-mcp-arena-01a0051f-local-mcp (1)\\local-mcp-arena-01a0051f-local-mcp\\test-project";

describe("Windows path semantics (path.win32)", () => {
  it("canonicalizePath strips the \\\\?\\ verbatim prefix and lowercases", () => {
    const real = `\\\\?\\${ROOT}`;
    const canonical = canonicalizePath(real, pathWin32, true);
    expect(canonical).toBe(ROOT.toLowerCase());
  });

  it("isWithinRoot treats the root itself as inside (even with \\\\?\\ prefix)", () => {
    const real = `\\\\?\\${ROOT}`;
    expect(isWithinRoot(ROOT, real, pathWin32, true)).toBe(true);
  });

  it("isWithinRoot treats case differences as inside on Windows", () => {
    expect(isWithinRoot(ROOT, ROOT.toUpperCase(), pathWin32, true)).toBe(true);
  });

  it("isWithinRoot rejects a path outside the root", () => {
    const outside = "D:\\Users\\Noone\\Downloads\\other-project\\secret.txt";
    expect(isWithinRoot(ROOT, outside, pathWin32, true)).toBe(false);
  });

  it("isWithinRoot accepts a descendant", () => {
    expect(isWithinRoot(ROOT, `${ROOT}\\src\\main.ts`, pathWin32, true)).toBe(true);
  });
});
