import { Brain } from "./brain.js";
import { chatbotOptionsFromConfig, PlaywrightChatbotAdapter } from "./chatbot.js";
import type { Config } from "./config.js";
import type { ModelAdapter } from "./protocol.js";
import { createToolRegistry, type ToolRegistry } from "./registry.js";
import { Session } from "./session.js";
import { Workspace } from "./workspace.js";

/**
 * A shared runtime: builds the single Workspace + ToolRegistry for the process
 * and a factory that creates a Brain (with its own ModelAdapter + Session).
 *
 * Both entry points (MCP stdio and the OpenAI-compatible HTTP API) use this so
 * there is exactly one agent implementation and no duplicated wiring.
 */
export interface BrainHandle {
  brain: Brain;
  model: ModelAdapter;
}

export interface RuntimeOptions {
  config: Config;
  /** Injectable for tests / smoke commands. Defaults to the Playwright adapter. */
  modelFactory?: () => ModelAdapter;
}

export class Runtime {
  readonly workspace: Workspace;
  readonly registry: ToolRegistry;
  private readonly modelFactory: () => ModelAdapter;

  constructor(options: RuntimeOptions) {
    this.workspace = new Workspace(options.config.workspaceRoot);
    this.registry = createToolRegistry(this.workspace);
    this.modelFactory =
      options.modelFactory ??
      (() => new PlaywrightChatbotAdapter(chatbotOptionsFromConfig(options.config)));
  }

  /** Create a fresh conversation: a new model adapter + session + brain. */
  createBrain(session: Session = new Session()): BrainHandle {
    const model = this.modelFactory();
    const brain = new Brain(model, this.registry, session);
    return { brain, model };
  }
}
