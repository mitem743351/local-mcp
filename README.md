# local-mcp-web-agent

A small local developer tool where **MCP is the central brain** and a
**web-based AI chatbot is only the model backend**. The Brain owns the
workspace, the tools, the session, and the orchestration; the chatbot just
answers prompts through a narrow, internal model protocol.

## Architecture

The core principle of this design:

- **MCP = central brain / control plane**
- **Web chatbot = model backend** (it does *not* speak MCP)
- **Workspace = environment** (sandboxed to a single root)
- **Tool registry = capability boundary** (the only way files are touched)

```text
MCP Client
    |
    | MCP (stdio)
    v
MCP Brain
    |
    +---- Model Adapter ----> Web Chatbot  (model backend only)
    |
    +---- Tool Registry
             |
             +---- Workspace  (filesystem + search)
```

Two distinct protocols are involved, and they never mix:

```text
MCP protocol            (client <-> Brain)
    ↓
Brain
    ↓
Internal model protocol (<tool_call> / <tool_result>)
    ↓
Web chatbot
```

The Brain translates between them. The web chatbot does **not** speak MCP and
never sees MCP concepts — it receives tool definitions, requests tool calls,
and reads tool results. The Brain validates and executes every tool call
against the registry, which is the only path to the filesystem.

Two additional entry points feed the same Brain:

```text
MCP Client ────┐
               ├──> MCP Brain
ZCode ──HTTP───┘
```

- **MCP** is the tool/control interface (`ask`, `list_files`, …).
- **OpenAI-compatible HTTP** is a model/provider interface so tools like ZCode
  can use this process as a local OpenAI-style model provider.

Both are thin adapters over the single Brain. The HTTP API does not become a
second brain, and it contains no Playwright/filesystem/orchestration code.

This is a **vertical slice**: functional and understandable, not feature-rich.
It deliberately avoids a database, Docker, git automation, shell execution,
autonomous retry loops, multi-agent abstractions, and cloud deployment — those
are future phases.

---

## OpenAI-compatible HTTP API

The process can also expose an OpenAI-compatible API (disabled by default).
Endpoints:

```text
GET  /health
GET  /v1/models
POST /v1/chat/completions
```

Example:

```bash
curl \
  -H "Authorization: Bearer local" \
  -H "Content-Type: application/json" \
  http://127.0.0.1:8080/v1/chat/completions \
  -d '{
    "model": "qwen-web",
    "messages": [ { "role": "user", "content": "Reply with exactly MCP_API_OK" } ],
    "stream": false
  }'
```

Enable it with `OPENAI_COMPAT_ENABLED=true` and configure `MODEL_ID`,
`API_KEY`, `OPENAI_COMPAT_HOST`, and `OPENAI_COMPAT_PORT` (see Configuration).
The server binds to `127.0.0.1` by default and requires a bearer token when
`API_KEY` is set. It never binds to `0.0.0.0` unless you explicitly change the
host.

**Conversation/session mapping** (documented extension): each API conversation
maps to one Brain session → one web-chatbot conversation. Use the
`X-Session-ID` request header to select a conversation explicitly; without it,
a single deterministic `default` session is reused across headerless requests.
The server echoes the resolved id back in the `X-Session-ID` response header.

**Message handling**: the last `user` message becomes the task; earlier
messages are carried by the persistent web-chatbot conversation (the Brain's
own system/tool prompt remains authoritative — a client `system` message never
overrides it). Unsupported parameters (`temperature`, `max_tokens`, …) are
accepted but not mapped to the underlying chatbot.

**Streaming**: `stream: true` is supported as *compatibility* streaming — the
adapter returns the complete answer, which is emitted as a few SSE chunks
(role → content → finish) ending in `data: [DONE]`. It is **not** token-by-token
streaming.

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

| Variable                    | `config.json` key            | Default                               |
| --------------------------- | ---------------------------- | ------------------------------------- |
| `CHATBOT_HEADLESS`          | `headless`                   | `true`                                |
| `CHATBOT_TIMEOUT_MS`        | `timeoutMs`                  | `120000` (navigation/page load)       |
| `CHATBOT_RESPONSE_TIMEOUT_MS` | `responseTimeoutMs`        | `120000` (wait for a full reply)      |
| `CHATBOT_IDLE_TIMEOUT_MS`   | `idleTimeoutMs`              | `3000` (idle window = "finished")     |
| `DEBUG_CHATBOT`             | `debug`                      | `false` (lifecycle logging + artifacts) |
| `DEBUG_DIR`                 | `debugDir`                   | `./.debug` (screenshots/html on failure) |
| `CHATBOT_AUTH_URL_PATTERN`  | `authUrlPattern`             | *(none — regex matched against URL to detect auth)* |
| `CHATBOT_INPUT_SELECTOR`    | `selectors.input`            | `textarea, div[contenteditable='true']` |
| `CHATBOT_SUBMIT_SELECTOR`   | `selectors.submitButton`     | *(none — Enter is used)*              |
| `CHATBOT_ASSISTANT_SELECTOR`| `selectors.assistantMessage` | `[data-message-author-role='assistant']` |
| `CHATBOT_STOP_SELECTOR`     | `selectors.stopGenerating`   | *(none — idle detection is used)*     |
| `CHATBOT_AUTH_INDICATOR_SELECTOR` | `selectors.authIndicator` | `input[type='password']`              |
| `OPENAI_COMPAT_ENABLED`     | `openaiCompatEnabled`       | `false` (enable the HTTP API)         |
| `OPENAI_COMPAT_HOST`        | `openaiCompatHost`          | `127.0.0.1`                           |
| `OPENAI_COMPAT_PORT`        | `openaiCompatPort`          | `8080`                                |
| `MODEL_ID`                  | `modelId`                   | `qwen-web`                            |
| `API_KEY`                   | `apiKey`                    | *(none — set to require a bearer key)*|
| `OPENAI_COMPAT_ALLOW_NO_AUTH` | `allowNoAuth`             | `false`                               |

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

The Brain coordinates the full loop:

```text
ask(...)
   ↓
Brain builds a ModelRequest (system prompt + tool definitions + task)
   ↓
Model Adapter sends it to the web chatbot
   ↓
Chatbot replies with <tool_call> read_file("src/auth.ts")
   ↓
Brain parses the response, validates it, executes via ToolRegistry
   ↓
Brain sends the result back as <tool_result>
   ↓
Chatbot replies with <tool_call> write_file("src/auth.ts", ...)
   ↓
Brain executes the write via ToolRegistry
   ↓
Chatbot returns a final summary (plain text)
   ↓
Brain returns the summary to the MCP client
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

## 9. Verification

There are three clearly separated levels of verification. Only the first two run
in this repository's automated test suite.

### Automated verification

```bash
npm test            # 60 vitest tests — no browser, no chatbot account
npm run typecheck   # tsc --noEmit
npm run build       # compile to dist/
```

These verify, deterministically and offline:

- **workspace security** — path traversal, absolute paths, symlink escapes;
- **tool registry** — the four tools, validation, execution, error surfacing;
- **protocol parser** — `<tool_call>` robustness (whitespace, multiline JSON,
  multiple calls, malformed JSON, unknown/invalid args);
- **brain loop** — final response, one tool call, multi-step loop, unknown tool,
  invalid args, loop limit, workspace escape;
- **adapter logic** — readiness classification, completion detection
  (stability state machine), error classification, recovery, and streaming
  response extraction (via a fake in-memory browser driver).

### API verification (mock model)

```bash
npm run test:api
```

starts the HTTP API with a **mock** model (no browser, no chatbot account) and
verifies `/health`, `/v1/models`, authentication, a non-streaming completion,
streaming SSE, and the unknown-model error. Deterministic and offline.

### Mock browser verification

`tests/browser-integration.test.ts` runs the complete workflow

```text
request → chatbot → tool_call(read_file) → workspace → tool_result
→ chatbot → tool_call(write_file) → workspace → tool_result → final answer
```

through the **real `PlaywrightChatbotAdapter` + `Brain` + `ToolRegistry` +
`Workspace`**, with a scripted in-memory `BrowserDriver` standing in for the
browser. `examples/mock-chatbot.html` is the human-viewable equivalent of that
script, and models **streaming** responses with a "stop" control so the
adapter's completion detection is exercised.

> This is **not** equivalent to testing the real chatbot. It proves the
> adapter/brain/tool wiring, not any particular chatbot's DOM.

### Real local verification

Requires the user's own authenticated environment. On your machine:

```text
1. Configure CHATBOT_URL        (your chatbot's URL)
2. Configure WORKSPACE_ROOT     (a disposable test directory)
3. Configure PLAYWRIGHT_PROFILE_DIR
4. Start with CHATBOT_HEADLESS=false
5. Log into the chatbot manually (browser opens)
6. Run: npm run test:browser
7. If successful, switch to CHATBOT_HEADLESS=true
8. Connect your MCP client
9. Run ask(...) against the disposable test project
```

Concretely:

```bash
# one-off sanity check (connect + one prompt, expects "PONG")
npm run test:browser

# full tool loop: the model reads real-browser-test.txt and writes
# real-browser-test-out.txt via read_file/write_file
npm run test:browser:loop
```

Before running `test:browser:loop`, create a file named `real-browser-test.txt`
inside `WORKSPACE_ROOT`. On success you should observe the model (a) request
`read_file`, (b) receive the file contents, (c) request `write_file`, and
(d) confirm — with `real-browser-test-out.txt` appearing in `WORKSPACE_ROOT`
containing the contents the model wrote.

### ZCode / OpenAI-client setup

The agent has **not** been tested against ZCode (no ZCode install here). For the
user to connect ZCode (or any OpenAI-compatible client):

1. Start the process with `OPENAI_COMPAT_ENABLED=true` (and a configured
   `API_KEY`, `MODEL_ID`, authenticated browser profile).
2. Verify:
   ```bash
   curl http://127.0.0.1:8080/v1/models -H "Authorization: Bearer local"
   ```
3. In ZCode, add a custom OpenAI-compatible provider:
   ```text
   Base URL = http://127.0.0.1:8080/v1
   Model    = qwen-web   (your MODEL_ID)
   API key  = local      (your API_KEY)
   ```
4. Send a normal coding prompt and observe the model drive `read_file` /
   `write_file` against `WORKSPACE_ROOT`.

## 10. Known limitations

- **Streaming is compatibility streaming** (whole answer emitted as a few SSE
  chunks), not token-by-token; the adapter returns a complete `ModelResponse`.
- **In-memory sessions**: one web-chatbot conversation per API session; no
  database, no persistence. Concurrent API sessions each launch their own
  browser context (the persistent profile dir is shared, so heavy concurrent
  use may conflict on the browser profile).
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
  internal protocol rather than a formal function-calling API.
- Authentication is done by a human once, through a persistent browser profile.
- One `WORKSPACE_ROOT` per server process.
- English is the assumed chatbot language for the protocol instructions.

## Project layout

```text
local-mcp-web-agent/
├── src/
│   ├── index.ts         # MCP server entry point (ask + backward-compatible tools)
│   ├── brain.ts         # central control: owns registry, session, model loop
│   ├── protocol.ts      # internal model protocol: types, parser, serializer, prompt
│   ├── registry.ts      # ToolRegistry: canonical tool definitions + execution
│   ├── chatbot.ts       # ModelAdapter + Playwright driver — the only browser-aware code
│   ├── workspace.ts     # sandboxed local file operations
│   ├── session.ts       # in-memory session state (conversation + tool history)
│   ├── config.ts        # config loading (env + config.json + defaults)
│   ├── logger.ts        # structured stderr logging
│   ├── runtime.ts       # shared Workspace + ToolRegistry + Brain factory
│   ├── test-browser.ts  # manual browser-test command (user-run, not in `npm test`)
│   ├── test-api.ts      # manual API smoke test (mock model, not in `npm test`)
│   └── api/
│       ├── server.ts    # OpenAI-compatible HTTP routes (thin)
│       ├── openai.ts    # OpenAI <-> Brain message/response translation
│       ├── sessions.ts  # API session <-> Brain session mapping
│       └── errors.ts    # OpenAI-style error mapping
├── examples/
│   └── mock-chatbot.html  # optional streaming test double for the web chatbot
├── tests/               # vitest tests (workspace, registry, protocol, brain,
│                        #   chatbot adapter, config, mock-browser integration)
├── package.json
├── tsconfig.json
├── .env.example
├── config.example.json
└── README.md
```

## Development

```bash
npm run typecheck      # tsc --noEmit
npm test               # vitest run
npm run build          # compile to dist/
npm run dev            # run with tsx (no build step)
npm run test:browser   # USER-run: connect to the real chatbot (requires auth)
npm run test:browser:loop  # USER-run: full read/write tool loop
npm run test:api       # offline API smoke test (mock model)
```
