#!/usr/bin/env node
'use strict';

// ── Config ────────────────────────────────────────────────────────────────────
const PORT    = parseInt(process.env.PORT    ?? '3500', 10);
const HOST    = process.env.HOST             ?? '0.0.0.0';
const API_KEY = process.env.CLAUDE_REMOTE_API_KEY;
const CLAUDE  = process.env.CLAUDE_CMD      ?? 'claude';
const TTL_MS  = parseInt(process.env.SESSION_TTL_MS ?? String(4 * 60 * 60 * 1000), 10);

if (!API_KEY) {
  console.error('[claude-code-remote] CLAUDE_REMOTE_API_KEY env var is required — aborting.');
  process.exit(1);
}

const express = require('express');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const os = require('os');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.disable('x-powered-by');

// ── Auth middleware ───────────────────────────────────────────────────────────
function auth(req, res, next) {
  if (req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized — set X-Api-Key header.' });
  }
  next();
}

// ── Checkpoint detection ──────────────────────────────────────────────────────
// Detect common Claude Code permission / input prompts in raw or JSON output.
// Patterns intentionally cover both plain-text TUI output and stream-json payloads.
const CHECKPOINT_RULES = [
  { re: /\[Y\/n\]|\[y\/N\]|\[y\/n\]|\[Y\/N\]/,            kind: 'confirm'      },
  { re: /\(yes\/no\)|\(y\/n\)/i,                           kind: 'confirm'      },
  { re: /do you want to|would you like to|shall i/i,       kind: 'permission'   },
  { re: /allow\s+this\s+(action|tool|command|bash)/i,      kind: 'permission'   },
  { re: /press\s+(enter|return)\s+to\s+continue/i,         kind: 'press_enter'  },
  { re: /password[:\s]*$/i,                                kind: 'password'     },
  { re: /╭─+╮/,                                            kind: 'tui_dialog'   },
  { re: />\s+(Yes|No|Allow|Deny),?\s+/i,                   kind: 'tui_choice'   },
];

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function detectCheckpoint(text) {
  const clean = stripAnsi(text);
  for (const { re, kind } of CHECKPOINT_RULES) {
    if (re.test(clean)) {
      return { kind, snippet: clean.slice(-300).trim() };
    }
  }
  return null;
}

// ── Session store ─────────────────────────────────────────────────────────────
const sessions = new Map();
const MAX_EVENTS = 2000;

// A single user turn in the CLI's stream-json input transport is one newline-
// delimited JSON object of this shape.
function streamJsonUserFrame(text) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
}

/**
 * Create and register a new Claude Code CLI subprocess session.
 *
 * @param {object} opts
 * @param {string}   [opts.cwd]          Working directory for the subprocess
 * @param {string[]} [opts.extraArgs]    Extra CLI arguments passed to claude
 * @param {object}   [opts.env]          Extra environment variables
 * @param {'text'|'stream-json'} [opts.outputFormat='text']
 * @param {string}   [opts.prompt]       Initial prompt delivered to the session
 */
function createSession({ cwd, extraArgs = [], env = {}, outputFormat = 'text', prompt } = {}) {
  const id   = randomUUID();
  // The CLI's --output-format / --input-format / stream-json flags only take
  // effect under --print (-p). Without -p the process starts an interactive TUI
  // that expects a real terminal and exits immediately when driven over pipes.
  //   stream-json → streaming JSON input transport: the session stays alive for
  //                 multi-turn use; prompts/input are sent as JSON user messages.
  //   text        → one-shot print mode: stdin is closed after the prompt so the
  //                 CLI reads it, prints the result, and exits.
  const args = outputFormat === 'stream-json'
    ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...extraArgs]
    : ['-p', '--output-format', 'text', ...extraArgs];

  const isWin = process.platform === 'win32';
  let proc;
  try {
    proc = spawn(CLAUDE, args, {
      stdio:       ['pipe', 'pipe', 'pipe'],
      cwd:         cwd ?? process.cwd(),
      env:         { ...process.env, ...env },
      // On Windows the `claude` launcher is a .cmd/.ps1 shim that CreateProcess
      // cannot execute directly (spawn → ENOENT); a shell is required to run it.
      shell:       isWin,
      windowsHide: true,
      detached:    false,
    });
  } catch (err) {
    throw new Error(`spawn failed: ${err.message}`);
  }

  const session = {
    id,
    pid:          proc.pid,
    proc,
    status:       'active',
    outputFormat,
    created:      new Date().toISOString(),
    lastActivity: Date.now(),
    sseClients:   new Set(),
    eventBuffer:  [],
    checkpoint:   null,
    exitCode:     null,
    _jsonBuf:     '',
  };

  function emit(event) {
    session.lastActivity = Date.now();
    session.eventBuffer.push(event);
    if (session.eventBuffer.length > MAX_EVENTS) session.eventBuffer.shift();
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of session.sseClients) {
      try { client.write(frame); } catch (_) {}
    }
  }

  // ── stdout ──────────────────────────────────────────────────────────────────
  proc.stdout.on('data', (chunk) => {
    const raw = chunk.toString();

    if (outputFormat === 'stream-json') {
      session._jsonBuf += raw;
      const lines = session._jsonBuf.split('\n');
      session._jsonBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let payload;
        try { payload = JSON.parse(line); } catch (_) { payload = { raw: line }; }
        emit({ type: 'stream-json', payload });

        // Still run checkpoint detection over the serialised JSON content
        const cp = detectCheckpoint(JSON.stringify(payload));
        if (cp) {
          session.checkpoint = cp;
          session.status     = 'waiting_input';
          emit({ type: 'checkpoint', ...cp });
        }
      }
    } else {
      const cp = detectCheckpoint(raw);
      if (cp) {
        session.checkpoint = cp;
        session.status     = 'waiting_input';
        emit({ type: 'checkpoint', ...cp, raw });
      } else {
        if (session.status === 'waiting_input') session.status = 'active';
        session.checkpoint = null;
        emit({ type: 'stdout', data: raw });
      }
    }
  });

  // ── stderr ──────────────────────────────────────────────────────────────────
  proc.stderr.on('data', (chunk) => {
    emit({ type: 'stderr', data: chunk.toString() });
  });

  // ── exit ────────────────────────────────────────────────────────────────────
  proc.on('exit', (code, signal) => {
    session.status   = 'exited';
    session.exitCode = code;
    emit({ type: 'exit', code, signal });
    for (const client of session.sseClients) {
      try { client.write('event: close\ndata: {}\n\n'); client.end(); } catch (_) {}
    }
    session.sseClients.clear();
  });

  // ── spawn error (e.g. ENOENT when claude is not in PATH) ────────────────────
  proc.on('error', (err) => {
    session.status = 'error';
    const message = err.code === 'ENOENT'
      ? `"${CLAUDE}" not found in PATH — is Claude Code CLI installed?`
      : err.message;
    emit({ type: 'error', message, code: err.code });
  });

  // Deliver the initial prompt using the transport for this session's mode.
  if (typeof prompt === 'string' && prompt.length) {
    if (outputFormat === 'stream-json') proc.stdin.write(streamJsonUserFrame(prompt));
    else                                proc.stdin.write(prompt + '\n');
  }
  // text/`-p` is one-shot: close stdin so the CLI reads the prompt and runs.
  // stream-json keeps stdin open to accept further turns via POST /input.
  if (outputFormat !== 'stream-json') {
    try { proc.stdin.end(); } catch (_) {}
  }

  sessions.set(id, session);
  return session;
}

// ── TTL-based cleanup of idle, exited sessions ────────────────────────────────
setInterval(() => {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, s] of sessions) {
    if (s.lastActivity < cutoff && s.status !== 'active') {
      try { s.proc.kill(); } catch (_) {}
      sessions.delete(id);
    }
  }
}, 60_000).unref();

// ── Helpers ───────────────────────────────────────────────────────────────────
function sessionView(s) {
  return {
    id:           s.id,
    pid:          s.pid,
    status:       s.status,
    outputFormat: s.outputFormat,
    created:      s.created,
    lastActivity: new Date(s.lastActivity).toISOString(),
    checkpoint:   s.checkpoint,
    exitCode:     s.exitCode,
  };
}

// ── Routes ────────────────────────────────────────────────────────────────────

// Health check — no auth, safe for uptime monitors
app.get('/health', (_, res) => {
  res.json({
    ok:       true,
    version:  require('./package.json').version,
    sessions: sessions.size,
    uptime:   Math.floor(process.uptime()),
  });
});

// POST /sessions — spawn a new Claude Code CLI session
app.post('/sessions', auth, (req, res) => {
  const { cwd, extraArgs, env, outputFormat, prompt } = req.body ?? {};
  let session;
  try {
    session = createSession({ cwd, extraArgs, env, outputFormat, prompt });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  res.status(201).json(sessionView(session));
});

// GET /sessions — list all sessions
app.get('/sessions', auth, (_, res) => {
  const list = [];
  for (const [, s] of sessions) list.push(sessionView(s));
  res.json(list);
});

// GET /sessions/:id/status — status snapshot for one session
app.get('/sessions/:id/status', auth, (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  res.json({ ...sessionView(s), eventCount: s.eventBuffer.length });
});

// GET /sessions/:id/events?since=N — SSE stream
// Use ?since=N to replay from event index N (useful on reconnect)
app.get('/sessions/:id/events', auth, (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found' });

  res.writeHead(200, {
    'Content-Type':      'text/event-stream',
    'Cache-Control':     'no-cache',
    'Connection':        'keep-alive',
    'X-Accel-Buffering': 'no', // Disable nginx/proxy buffering
  });
  res.write(': stream-start\n\n');

  const since = Math.max(0, parseInt(req.query.since ?? '0', 10));
  for (const evt of s.eventBuffer.slice(since)) {
    res.write(`data: ${JSON.stringify(evt)}\n\n`);
  }

  if (s.status === 'exited') {
    res.write('event: close\ndata: {}\n\n');
    return res.end();
  }

  s.sseClients.add(res);
  const hb = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) {}
  }, 20_000);

  req.on('close', () => {
    clearInterval(hb);
    s.sseClients.delete(res);
  });
});

// POST /sessions/:id/input — write text to the session's stdin
app.post('/sessions/:id/input', auth, (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s)                    return res.status(404).json({ error: 'Session not found' });
  if (s.status === 'exited') return res.status(410).json({ error: 'Session has exited' });

  const { text, newline = true } = req.body ?? {};
  if (typeof text !== 'string') return res.status(400).json({ error: '"text" (string) is required' });

  try {
    // stream-json sessions consume newline-delimited JSON user messages; a bare
    // string would not be parsed as a turn. text sessions get the raw bytes.
    if (s.outputFormat === 'stream-json') s.proc.stdin.write(streamJsonUserFrame(text));
    else                                  s.proc.stdin.write(newline ? text + '\n' : text);
    if (s.status === 'waiting_input') {
      s.status     = 'active';
      s.checkpoint = null;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /sessions/:id — terminate a session
app.delete('/sessions/:id', auth, (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found' });

  sessions.delete(req.params.id);
  try {
    if (os.platform() === 'win32') {
      // Windows doesn't support POSIX signals; kill() calls TerminateProcess
      s.proc.kill();
    } else {
      s.proc.kill('SIGTERM');
      setTimeout(() => {
        if (s.status !== 'exited') try { s.proc.kill('SIGKILL'); } catch (_) {}
      }, 3000);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
const { version } = require('./package.json');
app.listen(PORT, HOST, () => {
  console.log(`claude-code-remote v${version} listening on ${HOST}:${PORT}`);
  if (HOST === '0.0.0.0') {
    console.log('  Tip: set HOST=127.0.0.1 and use a TLS reverse-proxy for production.');
  }
});
