import { randomUUID } from "node:crypto";

/**
 * In-memory session state.
 *
 * One MCP process == one session == one model conversation. Consecutive `ask`
 * calls continue the same conversation. There is no persistence: restarting the
 * process starts a fresh session.
 */
export interface ToolHistoryEntry {
  toolCallId: string;
  tool: string;
  status: "success" | "error";
  at: Date;
}

export class Session {
  readonly id: string;
  readonly createdAt: Date;

  /** Number of tasks (ask calls) issued against this session. */
  taskCount = 0;

  /** Conversation state: whether the model's system context has been injected. */
  contextInjected = false;

  /** Whether the model (browser) connection has been established. */
  connected = false;

  /** Tool history for this session (bounded in memory). */
  readonly toolHistory: ToolHistoryEntry[] = [];

  constructor() {
    this.id = randomUUID();
    this.createdAt = new Date();
  }

  recordToolCall(entry: Omit<ToolHistoryEntry, "at">): void {
    this.toolHistory.push({ ...entry, at: new Date() });
    if (this.toolHistory.length > 1000) {
      this.toolHistory.splice(0, this.toolHistory.length - 1000);
    }
  }
}
