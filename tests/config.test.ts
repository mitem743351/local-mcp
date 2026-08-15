import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";

describe("ConfigSchema", () => {
  it("defaults to stdio transport on loopback", () => {
    const c = ConfigSchema.parse({ workspaceRoot: "/w" });
    expect(c.transport).toBe("stdio");
    expect(c.httpHost).toBe("127.0.0.1");
    expect(c.httpPort).toBe(8080);
    expect(c.apiKey).toBeUndefined();
    expect(c.allowUnauthenticated).toBe(false);
  });

  it("rejects config missing workspaceRoot", () => {
    expect(() => ConfigSchema.parse({})).toThrow();
  });

  it("accepts http transport and a bearer key", () => {
    const c = ConfigSchema.parse({
      workspaceRoot: "/w",
      transport: "http",
      apiKey: "secret",
      httpPort: 9000,
    });
    expect(c.transport).toBe("http");
    expect(c.apiKey).toBe("secret");
    expect(c.httpPort).toBe(9000);
  });

  it("rejects an invalid transport value", () => {
    expect(() => ConfigSchema.parse({ workspaceRoot: "/w", transport: "tcp" })).toThrow();
  });
});
