import { randomUUID } from "node:crypto";

/**
 * In-memory session state.
 *
 * For this prototype there is exactly one active chatbot conversation per MCP
 * process. The session simply tracks that conversation's identity and a small
 * event log so consecutive `ask` calls continue the same chat.
 *
 * There is no persistence: restarting the MCP process starts a fresh session.
 */
export class Session {
  readonly id: string;
  readonly createdAt: Date;
  /** Number of tasks issued against this session. */
  taskCount = 0;
  /** Whether the chatbot connection has been established. */
  connected = false;
  private events: SessionEvent[] = [];

  constructor() {
    this.id = randomUUID();
    this.createdAt = new Date();
    this.events = [];
  }

  record(event: SessionEvent): void {
    this.events.push({ at: new Date(), ...event });
    // Keep the log bounded.
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
  }
}

export interface SessionEvent {
  at?: Date;
  type: SessionEventType;
  detail?: string;
}

export type SessionEventType =
  | "session_created"
  | "task_received"
  | "chatbot_request_sent"
  | "tool_requested"
  | "tool_executed"
  | "chatbot_response_received"
  | "task_completed"
  | "error";
