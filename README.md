# claude-code-remote

Lightweight HTTP wrapper that exposes the **[Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/overview)** as a remote API.

Spawn and manage Claude Code CLI sessions over HTTP — stream output in real-time via **Server-Sent Events**, send multi-turn prompts, detect permission checkpoints, and install the server as a background service on Windows, macOS, or Linux.

---

## Features

- **Session management** — create, list, send input, terminate
- **SSE streaming** — real-time stdout/stderr pushed to HTTP clients with reconnect support (`?since=N`)
- **Checkpoint detection** — detects permission/confirm prompts, surfaces them as structured `checkpoint` events so callers can respond programmatically
- **`stream-json` mode** — pass `outputFormat: "stream-json"` to receive parsed Claude Code JSON events directly
- **API key auth** — shared secret via `X-Api-Key` header
- **Session TTL** — idle exited sessions are garbage-collected automatically
- **Background service installers** — Windows (node-windows), macOS (launchd), Linux (systemd)
- **Cross-platform** — Windows, macOS, Linux; single `server.js` file

---

## Requirements

- **Node.js ≥ 18**
- **[Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/overview)** installed and available in `PATH` (i.e. `claude --version` works)

---

## Quick Start

```sh
git clone https://github.com/your-org/claude-code-remote.git
cd claude-code-remote
npm install

cp .env.example .env
# Edit .env — set CLAUDE_REMOTE_API_KEY to a strong random string

CLAUDE_REMOTE_API_KEY=my-secret-key node server.js
```

Server starts on port **3500** by default.

---

## Configuration

All configuration is via environment variables. Copy `.env.example` to `.env` and source it, or pass variables directly.

| Variable | Default | Description |
|---|---|---|
| `CLAUDE_REMOTE_API_KEY` | *(required)* | Shared secret — send as `X-Api-Key` request header |
| `PORT` | `3500` | TCP port to listen on |
| `HOST` | `0.0.0.0` | Bind address (`127.0.0.1` for loopback-only) |
| `CLAUDE_CMD` | `claude` | Path or name of the Claude Code CLI binary |
| `SESSION_TTL_MS` | `14400000` (4 h) | Idle exited-session GC window in milliseconds |

---

## API Reference

All endpoints except `/health` require the header:

```
X-Api-Key: <your CLAUDE_REMOTE_API_KEY>
```

---

### `GET /health`

Health check — **no auth required**. Safe for uptime monitors.

**Response `200`:**
```json
{ "ok": true, "version": "1.0.0", "sessions": 2, "uptime": 3600 }
```

---

### `POST /sessions`

Spawn a new Claude Code CLI subprocess session.

**Request body** (all fields optional):

```json
{
  "prompt":       "Summarize this repo",
  "cwd":          "/path/to/project",
  "extraArgs":    ["--model", "claude-opus-4-5"],
  "env":          { "ANTHROPIC_API_KEY": "sk-ant-..." },
  "outputFormat": "text"
}
```

| Field | Type | Description |
|---|---|---|
| `prompt` | `string` | Initial text written to stdin immediately after spawn |
| `cwd` | `string` | Working directory for the `claude` subprocess |
| `extraArgs` | `string[]` | Extra CLI arguments (appended after built-ins) |
| `env` | `object` | Extra environment variables merged into the subprocess env |
| `outputFormat` | `"text"` \| `"stream-json"` | Default `"text"`. Use `"stream-json"` for structured Claude Code events |

**Response `201`:**
```json
{
  "id":           "550e8400-e29b-41d4-a716-446655440000",
  "pid":          12345,
  "status":       "active",
  "outputFormat": "text",
  "created":      "2024-01-01T00:00:00.000Z",
  "lastActivity": "2024-01-01T00:00:00.000Z",
  "checkpoint":   null,
  "exitCode":     null
}
```

---

### `GET /sessions`

List all sessions (active and exited).

**Response `200`:** Array of session objects (same shape as above).

---

### `GET /sessions/:id/status`

Status snapshot for one session. Includes `eventCount` — total events buffered server-side.

---

### `GET /sessions/:id/events?since=N`

**Server-Sent Events stream** for a session.

Connect with `EventSource`, `curl -N`, or any SSE client. Events arrive as `data: <JSON>\n\n` frames.

Use `?since=N` to replay from event index N (reconnect without losing history).

#### Event types

| `type` | Additional fields | Description |
|---|---|---|
| `stdout` | `data: string` | Raw stdout chunk (text mode) |
| `stderr` | `data: string` | Raw stderr chunk |
| `stream-json` | `payload: object` | Parsed Claude Code JSON event (stream-json mode) |
| `checkpoint` | `kind`, `snippet`, `raw?` | Permission or confirm prompt detected |
| `exit` | `code`, `signal` | Process exited |
| `error` | `message`, `code?` | Subprocess error (e.g. `ENOENT` if `claude` not found) |

#### Checkpoint kinds

| Kind | Trigger |
|---|---|
| `confirm` | `[Y/n]` / `(y/n)` style prompts |
| `permission` | "Do you want to…", "Allow this action…" |
| `press_enter` | "Press Enter to continue" |
| `password` | Password prompts |
| `tui_dialog` | Claude Code TUI box-drawing dialog detected |
| `tui_choice` | "Yes / No / Allow / Deny" choice UI |

When a `checkpoint` is emitted the session's `status` becomes `waiting_input`. Send a `POST /sessions/:id/input` to respond and clear it.

---

### `POST /sessions/:id/input`

Write text to the session's stdin.

**Request body:**
```json
{ "text": "y", "newline": true }
```

| Field | Type | Default | Description |
|---|---|---|---|
| `text` | `string` | *(required)* | Text to write |
| `newline` | `boolean` | `true` | Append `\n` after text |

Clears `checkpoint` and resets `status` → `active` when the session was `waiting_input`.

**Response `200`:** `{ "ok": true }`

---

### `DELETE /sessions/:id`

Terminate a session. Sends `SIGTERM` → `SIGKILL` (3 s grace) on Unix; immediate `TerminateProcess` on Windows.

**Response `200`:** `{ "ok": true }`

---

## SSE Examples (curl)

```sh
API_KEY=my-secret-key
BASE=http://localhost:3500

# 1. Create a session with an initial prompt
SESSION=$(curl -s -X POST "$BASE/sessions" \
  -H "X-Api-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "What is 2+2?"}' | grep -o '"id":"[^"]*"' | cut -d'"' -f4)

echo "Session: $SESSION"

# 2. Stream events in real-time
curl -N "$BASE/sessions/$SESSION/events" \
  -H "X-Api-Key: $API_KEY"

# 3. Send a follow-up prompt
curl -X POST "$BASE/sessions/$SESSION/input" \
  -H "X-Api-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"text": "Now multiply that by 10"}'

# 4. Check status / see if waiting on a checkpoint
curl "$BASE/sessions/$SESSION/status" \
  -H "X-Api-Key: $API_KEY"

# 5. Respond to a checkpoint (e.g. confirm a permission prompt)
curl -X POST "$BASE/sessions/$SESSION/input" \
  -H "X-Api-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"text": "y"}'

# 6. Terminate
curl -X DELETE "$BASE/sessions/$SESSION" \
  -H "X-Api-Key: $API_KEY"
```

---

## Service Installation

Set `CLAUDE_REMOTE_API_KEY` (and optionally `PORT`) before running the installer. The installer embeds the values into the service definition.

### Windows

Requires [node-windows](https://github.com/coreybutler/node-windows).

```cmd
set CLAUDE_REMOTE_API_KEY=my-secret-key
npm install node-windows
node install.js
```

Registers **Claude Code Remote** as a native Windows service (auto-restart, starts on boot). To uninstall:

```cmd
node install.js --uninstall
```

Service logs appear in `%PROGRAMDATA%\<service-name>\logs\`.

---

### macOS (launchd)

```sh
export CLAUDE_REMOTE_API_KEY=my-secret-key
node install.js
```

Writes `~/Library/LaunchAgents/com.ehg.claude-code-remote.plist`, loads it immediately, and auto-starts on login.

Logs: `~/Library/Logs/claude-code-remote/`

To uninstall:

```sh
node install.js --uninstall
```

---

### Linux (systemd)

```sh
export CLAUDE_REMOTE_API_KEY=my-secret-key
sudo -E node install.js
```

Writes `/etc/systemd/system/claude-code-remote.service`, enables it, and starts it immediately.

```sh
# View logs
journalctl -u claude-code-remote -f

# Stop / start
systemctl stop  claude-code-remote
systemctl start claude-code-remote
```

To uninstall:

```sh
sudo node install.js --uninstall
```

---

## Security Notes

- Use a **strong, random API key** (e.g. `openssl rand -hex 32`).
- By default the server binds to `0.0.0.0`. For production, set `HOST=127.0.0.1` and put a TLS-terminating reverse proxy (nginx, Caddy) in front.
- Sessions can execute arbitrary commands via Claude Code — restrict who holds the API key.
- The API key is embedded in plain text in the service unit / plist. Restrict read permissions on those files (`chmod 600` on Unix).

---

## Versioning

This project follows [Semantic Versioning](https://semver.org/). Releases are tagged `vMAJOR.MINOR.PATCH` on GitHub.

---

## License

MIT
