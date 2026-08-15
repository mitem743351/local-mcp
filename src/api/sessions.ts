import { Session } from "../session.js";
import type { BrainHandle, Runtime } from "../runtime.js";

/**
 * Maps an API conversation to a Brain session (and thus a web-chatbot
 * conversation). In-memory only; no database.
 *
 * Session identity resolution (documented extension):
 *   - `X-Session-ID` header, when present, selects a conversation explicitly.
 *   - Without it, a single deterministic "default" session is reused, so
 *     consecutive headerless requests continue the same conversation.
 */
export interface ApiSession extends BrainHandle {
  session: Session;
}

export class SessionManager {
  private readonly sessions = new Map<string, ApiSession>();

  constructor(private readonly runtime: Runtime) {}

  resolve(sessionId: string): ApiSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const s = new Session();
      const { brain, model } = this.runtime.createBrain(s);
      session = { session: s, brain, model };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  size(): number {
    return this.sessions.size;
  }

  async closeAll(): Promise<void> {
    const closing = [...this.sessions.values()].map((s) => s.model.close().catch(() => {}));
    await Promise.all(closing);
    this.sessions.clear();
  }
}

/** Deterministic fallback session id used when no X-Session-ID is provided. */
export const DEFAULT_SESSION_ID = "default";
