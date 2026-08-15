#!/usr/bin/env node
/**
 * Manual browser-test command for the USER to run on their own machine
 * against a real chatbot. It is NOT part of `npm test` and requires a real
 * chatbot account / authenticated browser profile.
 *
 *   npm run test:browser            # connect + send one simple prompt
 *   npm run test:browser:loop       # full read/write tool loop via the Brain
 */
import { Brain } from "./brain.js";
import { ChatbotError, PlaywrightChatbotAdapter } from "./chatbot.js";
import { loadConfig } from "./config.js";
import { createToolRegistry } from "./registry.js";
import { Session } from "./session.js";
import { Workspace } from "./workspace.js";

const PLACEHOLDER_URLS = ["chat.example.com", "example.com", "example-chatbot.com"];

async function main(): Promise<void> {
  const mode = process.argv.includes("--loop") ? "loop" : "prompt";

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error("Configuration error:");
    console.error("  " + (err as Error).message);
    console.error(
      "\nSet CHATBOT_URL, WORKSPACE_ROOT (and PLAYWRIGHT_PROFILE_DIR) before running this.\n" +
        "See .env.example / config.example.json for details.",
    );
    process.exit(1);
  }

  const url = config.chatbotUrl.replace(/\/+$/, "");
  if (PLACEHOLDER_URLS.some((p) => url === p || url.endsWith("/" + p))) {
    console.error(
      "CHATBOT_URL is still set to the example placeholder. " +
        "Set it to your real chatbot URL (in .env or config.json) first.",
    );
    process.exit(1);
  }

  const adapter = new PlaywrightChatbotAdapter({
    url: config.chatbotUrl,
    profileDir: config.playwrightProfileDir,
    headless: config.headless,
    timeoutMs: config.timeoutMs,
    responseTimeoutMs: config.responseTimeoutMs,
    idleTimeoutMs: config.idleTimeoutMs,
    debug: config.debug,
    debugDir: config.debugDir,
    authUrlPattern: config.authUrlPattern,
    selectors: config.selectors,
  });

  console.log(`[test:browser] mode=${mode}`);
  console.log(`[test:browser] url=${config.chatbotUrl}`);
  console.log(`[test:browser] profile=${config.playwrightProfileDir}`);
  console.log(`[test:browser] headless=${config.headless}`);
  if (!config.headless) {
    console.log("[test:browser] headed mode — a browser window should open now. Log in if prompted.");
  }

  try {
    await adapter.connect();
  } catch (err) {
    if (err instanceof ChatbotError) {
      console.error(`\n[test:browser] ${err.code}: ${err.message}`);
      if (err.code === "CHATBOT_AUTH_REQUIRED") {
        console.error(
          "[test:browser] Run again with CHATBOT_HEADLESS=false, log in manually, then restart.",
        );
      }
    } else {
      console.error("\n[test:browser] unexpected error:", err);
    }
    await adapter.close().catch(() => {});
    process.exit(1);
  }
  console.log("[test:browser] chatbot ready.");

  if (mode === "prompt") {
    const response = await adapter.send({
      system: "",
      task: "Reply with exactly: PONG",
      tools: [],
    });
    console.log("\n[test:browser] model response:");
    console.log(response.type === "final" ? response.content : JSON.stringify(response, null, 2));
  } else {
    let workspace: Workspace;
    try {
      workspace = new Workspace(config.workspaceRoot);
    } catch (err) {
      console.error("[test:browser] invalid WORKSPACE_ROOT:", (err as Error).message);
      await adapter.close().catch(() => {});
      process.exit(1);
    }
    const brain = new Brain(adapter, createToolRegistry(workspace), new Session());
    const result = await brain.ask(
      "Read real-browser-test.txt, then write the same contents (or a corrected version) " +
        "to real-browser-test-out.txt.",
    );
    console.log(`\n[test:browser] ask result: ${result.status}`);
    console.log(result.answer || result.error || "");
  }

  await adapter.close();
  console.log("\n[test:browser] done.");
}

main().catch((err) => {
  console.error("\n[test:browser] fatal:", err);
  process.exit(1);
});
