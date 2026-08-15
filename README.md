# local-mcp

A **local MCP server** that lets **ChatGPT** (or any MCP client) inspect and
modify a configured local project through standard MCP tools.

ChatGPT is the **AI/agent** — it does the reasoning, conversation, planning, and
tool selection. This server is only the **tool and workspace server**: it
exposes a small set of filesystem tools and enforces a single workspace root.

```
                 ChatGPT
                    |
                    | MCP protocol
                    v
          Remote MCP connection
                    |
                    v
             LOCAL MCP SERVER
                    |
          +---------+---------+
          |         |         |
          v         v         v
      list_files read_file write_file search_files
          |         |         |
          +---------+---------+
                    |
                    v
             LOCAL WORKSPACE
```

There is **no browser automation** and **no model gateway** here. This is not a
chatbot bridge and it does not pretend to be an AI model.

---

## MCP tools

The server exposes exactly four tools:

| Tool           | Arguments                                    | Description                          |
| -------------- | -------------------------------------------- | ------------------------------------ |
| `list_files`   | `path?` (relative dir)                       | List files/directories in the workspace |
| `read_file`    | `path` (relative path)                       | Read a file                          |
| `write_file`   | `path` (relative path), `content` (string)   | Write a file                         |
| `search_files` | `query` (string), `path?` (relative dir)     | Search text within the workspace     |

These are normal MCP tools: ChatGPT discovers them via `tools/list` and calls
them via `tools/call`. There is no custom `<tool_call>` protocol.

---

## Prerequisites

- **Node.js** 18+
- **npm**
- A local project folder you want ChatGPT to work on
- For connecting to ChatGPT: a way to expose the local endpoint remotely (see
  *Connecting ChatGPT* below)

## Installation

```bash
git clone <this-repo> local-mcp
cd local-mcp
npm install
npm run build
```

## Configuration

Configuration comes from environment variables and/or an optional
`config.json`. Precedence: **environment variables > config.json > defaults**.

```bash
cp .env.example .env
# or
cp config.example.json config.json
```

| Variable             | `config.json` key      | Default      | Description                                  |
| -------------------- | ---------------------- | ------------ | -------------------------------------------- |
| `WORKSPACE_ROOT`     | `workspaceRoot`        | *(required)* | Absolute path to the project directory        |
| `MCP_TRANSPORT`      | `transport`            | `stdio`      | `stdio`, `http`, or `both`                   |
| `MCP_HTTP_HOST`      | `httpHost`             | `127.0.0.1`  | Bind address for the HTTP transport          |
| `MCP_HTTP_PORT`      | `httpPort`             | `8080`       | Port for the HTTP transport                  |
| `MCP_API_KEY`        | `apiKey`               | *(none)*     | Bearer token required for HTTP access         |
| `MCP_ALLOW_UNAUTHENTICATED` | `allowUnauthenticated` | `false` | Allow HTTP access without a key (local only) |

### Workspace security

The server receives exactly one workspace root. Every file operation resolves
the requested path and verifies the final resolved path (and its existing
ancestors' real paths, to defeat symlink escapes) stays under the root. The
following are rejected:

- `../` and other path traversal
- absolute paths escaping the workspace
- symlink escapes
- reading/writing a directory as a file

The server never exposes arbitrary filesystem access.

---

## Running

### Local mode (stdio)

For local MCP clients (IDE plugins, `claude` CLI, etc.):

```bash
WORKSPACE_ROOT=/absolute/path/to/project npm start
# or
WORKSPACE_ROOT=/absolute/path/to/project MCP_TRANSPORT=stdio npm start
```

### ChatGPT mode (HTTP / Streamable HTTP)

```bash
WORKSPACE_ROOT=/absolute/path/to/project \
MCP_TRANSPORT=http \
MCP_API_KEY=your-secret \
npm start
```

The server binds `127.0.0.1:8080` and serves the MCP protocol at
`http://127.0.0.1:8080/mcp` (Streamable HTTP). `GET /health` returns a simple
liveness check.

---

## Connecting ChatGPT

ChatGPT runs remotely and cannot reach `127.0.0.1` directly, so you expose the
local MCP endpoint through a **secure tunnel** to a public URL, then add that
URL to ChatGPT as an MCP server.

> **Do not expose an unauthenticated filesystem MCP server to the public
> internet.** Always set `MCP_API_KEY` and keep the tunnel scoped to your
> machine.

Steps:

1. **Start the server** (HTTP transport, with a bearer key):
   ```bash
   WORKSPACE_ROOT=/abs/path/to/project MCP_TRANSPORT=http MCP_API_KEY=your-secret npm start
   ```

2. **Create a secure tunnel** to `127.0.0.1:8080` using the tooling supported by
   your environment / the current ChatGPT MCP docs (e.g. an SSH reverse tunnel,
   `cloudflared tunnel`, or the officially documented MCP tunnel). For example,
   with `cloudflared`:
   ```bash
   cloudflared tunnel --url http://127.0.0.1:8080
   ```
   This prints a public `https://…trycloudflare.com` URL.

3. **Obtain the remote MCP endpoint URL**, e.g. `https://…trycloudflare.com/mcp`.
   > Depending on the tunnel, you may need to forward the bearer token. A
   > tunnel that terminates TLS and requires its own auth (e.g. SSH/cloudflared
   > with an Access policy) is preferable to sending the raw `MCP_API_KEY` over
   > the public internet in plaintext.

4. **In ChatGPT**, enable the custom MCP connection feature available to your
   account (availability varies by plan/account).

5. **Add the remote MCP endpoint** with the URL from step 3, and (if your
   transport requires it) the `MCP_API_KEY` as the bearer token.

6. **Name the integration** clearly, e.g. `Local Project`.

7. **Verify** ChatGPT can see `list_files`, `read_file`, `write_file`, and
   `search_files`.

> Availability of custom MCP connections depends on the current ChatGPT
> product and account configuration; this README does not assume a particular
> plan supports it.

### First ChatGPT test

1. Ask: *"List the files in the connected project."*
   → ChatGPT calls `list_files`, the server lists the local project.
2. Ask: *"Read package.json and summarize the project."*
   → ChatGPT calls `read_file`.
3. Only after reads work: *"Create a file named `mcp-test.txt` containing
   `MCP_CHATGPT_OK`."*
4. Verify locally that `mcp-test.txt` exists with those contents.

This proves the actual objective: ChatGPT → MCP → local workspace.

---

## Inspecting tools locally (MCP Inspector)

Before connecting ChatGPT, verify the server with an MCP-compatible client. The
official MCP Inspector is the usual tool:

```bash
npx @modelcontextprotocol/inspector \
  node dist/index.js \
  -e WORKSPACE_ROOT=/abs/path/to/project
```

Or against the HTTP transport:

```bash
# start the server, then point the inspector at the Streamable HTTP URL
npx @modelcontextprotocol/inspector http://127.0.0.1:8080/mcp
```

You should see `tools/list` return the four tools, and be able to invoke each
one.

---

## Verification

### Automated tests

```bash
npm test            # unit + MCP protocol + transport tests (no external services)
npm run typecheck   # tsc --noEmit
npm run build       # compile to dist/
```

`npm test` covers:

- **workspace security** — path traversal, absolute paths, symlink escapes
- **tool registry** — the four tools, validation, execution
- **MCP protocol** (via an in-memory MCP transport) — `tools/list`, read/write/
  list/search calls, invalid-argument errors, security rejection
- **stdio transport** — a real subprocess serving `tools/list` + `tools/call`
- **Streamable HTTP transport** — a real MCP client over HTTP, including bearer
  authentication

### Real-world limitation

The ChatGPT connection itself is **not tested in this repository**: it requires
the user's ChatGPT account and remote MCP configuration. Verify it locally
using the steps in *Connecting ChatGPT*.

---

## Project layout

```text
local-mcp/
├── src/
│   ├── index.ts      # entry point: wires config + workspace + registry + transports
│   ├── server.ts     # MCP server (tool registration) + stdio/HTTP transports
│   ├── registry.ts   # ToolRegistry + the four tool definitions
│   ├── workspace.ts  # sandboxed local file operations
│   ├── config.ts     # configuration (env + config.json + defaults)
│   └── logger.ts     # structured stderr logging
├── tests/            # workspace, registry, config, server, stdio, http-transport
├── package.json
├── tsconfig.json
├── .env.example
├── config.example.json
└── README.md
```

## Development

```bash
npm run dev         # run src/index.ts via tsx (stdio)
npm test            # vitest
npm run typecheck   # tsc --noEmit
npm run build       # clean + compile to dist/
```
