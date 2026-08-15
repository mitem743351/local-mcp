# local-mcp-web-agent

A small local developer tool that makes a **web-based AI chatbot** act as the
underlying coding model, with a **local MCP server** as the central "brain"
between your MCP client, the chatbot, and a local project folder.

```
MCP Client / IDE
        |
        | MCP (stdio)
        v
+-----------------------------+
|       LOCAL MCP BRAIN       |
|  session / state            |
|  task orchestration         |
|  model communication        |
|  tool routing               |
|  workspace access           |
+-------------+---------------+
              |
              +--------------------+
              |                    |
              v                    v
      Web Chatbot Adapter     Local Workspace
      (Playwright)            (project files)
              |
              v
        Web AI Chatbot
```

This is a **first vertical slice**: functional and understandable, not
feature-rich. It deliberately avoids an HTTP API, a database, Docker, git
automation, shell execution, autonomous retry loops, and multi-agent
abstractions — those are future phases.

---

## 1. Prerequisites

- **Node.js** 18+ (tested on Node 22)
- **npm**
- A **web chatbot** you can reach in a browser (e.g. ChatGPT, Claude, etc.)
- A local project folder you want the agent to work on

## 2. Installation

```bash
git clone <this-repo> local-mcp-web-agent
cd local-mcp-web-agent
npm install
npm run build          # compiles TypeScript to dist/
npx playwright install chromium   # installs the browser used for automation
```

## 3. Configuration

Configuration comes from environment variables and/or an optional
`config.json`. Precedence: **environment variables > config.json > defaults**.

Copy the examples and fill them in:

```bash
cp .env.example .env
# or
cp config.example.json config.json
```

Required values:

| Variable              | `config.json` key        | Description                                        |
| --------------------- | ------------------------ | -------------------------------------------------- |
| `CHATBOT_URL`         | `chatbotUrl`             | URL of the web chatbot to drive (required)          |
| `PLAYWRIGHT_PROFILE_DIR` | `playwrightProfileDir` | Directory for the persistent browser profile        |
| `WORKSPACE_ROOT`      | `workspaceRoot`          | Absolute path to the project the agent may modify   |

Optional values:

| Variable                   | `config.json` key           | Default                              |
| -------------------------- | --------------------------- | ------------------------------------ |
| `CHATBOT_HEADLESS`         | `headless`                  | `true`                               |
| `CHATBOT_TIMEOUT_MS`       | `timeoutMs`                 | `120000`                             |
| `CHATBOT_INPUT_SELECTOR`   | `selectors.input`           | `textarea, div[contenteditable='true']` |
| `CHATBOT_SUBMIT_SELECTOR`  | `selectors.submitButton`    | *(none — Enter is used)*             |
| `CHATBOT_ASSISTANT_SELECTOR` | `selectors.assistantMessage` | `[data-message-author-role='assistant']` |
| `CHATBOT_STOP_SELECTOR`    | `selectors.stopGenerating`  | *(none — idle detection is used)*    |

The `WORKSPACE_ROOT` is the single directory the agent can touch. All file
access is sandboxed to it (see "Workspace security" below).

> **Selectors**: every chatbot has a different DOM. The defaults target a
> generic ChatGPT-style layout. If your chatbot differs, set the selector
> variables or `config.json` keys above.

## 4. Browser authentication / profile setup

Authentication is handled through a **persistent Playwright browser profile**
(`PLAYWRIGHT_PROFILE_DIR`). No account/password automation is performed.

To sign in once:

1. Set `CHATBOT_HEADLESS=false` (in `.env`, `config.json`, or as an env var).
2. Start the server once and trigger any `ask` (or just run it) so the browser
   opens. Alternatively, launch Playwright against the same profile manually.
3. Log in to the chatbot in the window that opens.
4. Stop the server. Your login is now saved in `PLAYWRIGHT_PROFILE_DIR`.

Subsequent runs reuse the profile (cookies / local storage), so you stay logged
in. You can then set `CHATBOT_HEADLESS=true` again.

> Note: restarting the MCP process keeps the browser **profile** (auth) but the
> chatbot conversation may or may not persist depending on the chatbot. To start
> a completely clean state, delete the profile directory.

## 5. Starting the MCP server

The server speaks **stdio** MCP on stdout; logs go to stderr.

```bash
npm run start          # runs dist/index.js
# or during development:
npm run dev            # runs src/index.ts via tsx
```

You can also point an MCP client directly at the entry point:

```bash
node dist/index.js
```

## 6. Connecting an MCP client

Add the server to your MCP client (Claude Desktop, an IDE, etc.) as a stdio
command. For example, a Claude Desktop `claude_desktop_config.json` entry:

```json
{
  "mcpServers": {
    "local-mcp-web-agent": {
      "command": "node",
      "args": ["/absolute/path/to/local-mcp-web-agent/dist/index.js"],
      "env": {
        "CHATBOT_URL": "https://chat.example.com",
        "PLAYWRIGHT_PROFILE_DIR": "/absolute/path/to/local-mcp-web-agent/browser-profile",
        "WORKSPACE_ROOT": "/absolute/path/to/your/project"
      }
    }
  }
}
```

The server exposes five tools: `ask`, `list_files`, `read_file`, `write_file`,
and `search_files`.

## 7. Example `ask`

```text
ask("Inspect the project and fix the bug in src/auth.ts")
```

This coordinates the full loop:

```text
ask(...)
   ↓
Brain sends the task to the web chatbot
   ↓
Chatbot requests read_file("src/auth.ts")
   ↓
Brain reads the local file and returns it as <tool_result>
   ↓
Chatbot requests write_file("src/auth.ts", ...)
   ↓
Brain writes the local file
   ↓
Chatbot returns a final summary
   ↓
ask returns the summary to the MCP client
```

## 8. Example coding workflow

1. Configure `WORKSPACE_ROOT` to your project.
2. Start the server and connect your MCP client.
3. Run: `ask("Inspect the authentication code and summarize how it works")`.
4. Run a follow-up in the same process: `ask("Now fix the bug you found")` —
   it continues the same chatbot conversation.
5. The chatbot uses `list_files`, `read_file`, `search_files`, and
   `write_file` to inspect and modify your project.

**Trying it without a real chatbot account:** open
[`examples/mock-chatbot.html`](examples/mock-chatbot.html) and point
`CHATBOT_URL` at its `file://` URL (e.g.
`file:///absolute/path/to/examples/mock-chatbot.html`). Create a `demo.txt`
inside `WORKSPACE_ROOT` first. The mock follows a scripted read → write →
final-answer loop using the default selectors, so it exercises the browser
automation, the brain loop, and the workspace tools end-to-end.

## 9. Known limitations

- **Single conversation**: one chatbot conversation per MCP process; no
  persistent session storage.
- **No testing / build execution**: the agent cannot run tests, git, shell
  commands, or install packages yet — it can only read/write/search files.
- **Web-automation fragility**: chatbot DOMs change and vary; selectors may
  need adjusting, and response-completion detection is heuristic (stop-control
  or idle-timeout).
- **No streaming**: responses are returned only once the chatbot finishes.
- **Security is path-based, not sandbox-level**: it blocks `..`, absolute
  paths, and symlink escapes, but the process still runs with your OS user's
  permissions inside `WORKSPACE_ROOT`.

## Workspace security

The server receives exactly one workspace root. Every file operation resolves
the requested path and verifies the final resolved path (and, where practical,
the real path of its existing ancestors, to defeat symlink escapes) stays under
the root. The following are rejected:

- `../` and other path traversal
- absolute paths
- symlink escapes
- writes/reads that would target directories as files

## Assumptions

- The chatbot is reachable in a normal browser and accepts plain-text messages
  in a text input, replying with assistant messages.
- The chatbot can be instructed (via the injected system prompt) to emit the
  `<tool_call>…</tool_call>` protocol. This is a cooperative, prompt-driven
  protocol rather than a formal function-calling API.
- Authentication is done by a human once, through a persistent browser profile.
- One `WORKSPACE_ROOT` per server process.
- English is the assumed chatbot language for the protocol instructions.

## Project layout

```text
local-mcp-web-agent/
├── src/
│   ├── index.ts      # MCP server entry point; tool registration; stdio transport
│   ├── brain.ts      # central coordination: task -> chatbot <-> workspace loop
│   ├── chatbot.ts    # ChatbotAdapter interface + Playwright implementation
│   ├── workspace.ts  # sandboxed local file operations
│   ├── session.ts    # in-memory session state
│   ├── tools.ts      # tool schemas (Zod) + shared executor
│   ├── config.ts     # config loading (env + config.json + defaults)
│   └── logger.ts     # structured stderr logging
├── examples/
│   └── mock-chatbot.html  # optional test double for the web chatbot
├── tests/            # vitest tests (workspace, tools, brain)
├── package.json
├── tsconfig.json
├── .env.example
├── config.example.json
└── README.md
```

## Development

```bash
npm run typecheck    # tsc --noEmit
npm test             # vitest run
npm run build        # compile to dist/
npm run dev          # run with tsx (no build step)
```
