#!/usr/bin/env node
'use strict';

/**
 * Cross-platform service installer for claude-code-remote.
 *
 * Usage:
 *   node install.js             # install / register service
 *   node install.js --uninstall # remove service
 *
 * Required env before running:
 *   CLAUDE_REMOTE_API_KEY=<your-secret>
 */

const os   = require('os');
const path = require('path');
const fs   = require('fs');
const { execSync } = require('child_process');

const ROOT         = __dirname;
const SCRIPT       = path.join(ROOT, 'server.js');
const SERVICE_NAME = 'claude-code-remote';
const DISPLAY_NAME = 'Claude Code Remote';
const DESCRIPTION  = 'HTTP wrapper for the Claude Code CLI with SSE streaming';
const UNINSTALL    = process.argv.includes('--uninstall');

const PORT    = process.env.PORT                ?? '3500';
const API_KEY = process.env.CLAUDE_REMOTE_API_KEY ?? '';
const NODE    = process.execPath;

function info(msg)  { console.log('[install]', msg); }
function die(msg)   { console.error('[install] ERROR:', msg); process.exit(1); }
function run(cmd)   { execSync(cmd, { stdio: 'inherit' }); }

// ── Windows (node-windows) ────────────────────────────────────────────────────
function handleWindows() {
  let NodeWindows;
  try {
    NodeWindows = require('node-windows');
  } catch {
    die('node-windows is not installed.\nRun: npm install node-windows\nthen retry: node install.js');
  }

  const svc = new NodeWindows.Service({
    name:        DISPLAY_NAME,
    description: DESCRIPTION,
    script:      SCRIPT,
    nodeOptions: [],
    env: [
      { name: 'CLAUDE_REMOTE_API_KEY', value: API_KEY },
      { name: 'PORT',                  value: PORT    },
    ],
  });

  if (UNINSTALL) {
    svc.on('uninstall', () => info('Service uninstalled.'));
    svc.on('error', (e) => die(e));
    svc.uninstall();
  } else {
    svc.on('install',          () => { info('Service installed — starting...'); svc.start(); });
    svc.on('start',            () => info(`Service started on port ${PORT}.`));
    svc.on('alreadyinstalled', () => info('Service is already installed.'));
    svc.on('error',            (e) => die(e));
    svc.install();
  }
}

// ── macOS (launchd) ───────────────────────────────────────────────────────────
function handleMac() {
  const label    = `com.ehg.${SERVICE_NAME}`;
  const agentDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const plistPath = path.join(agentDir, `${label}.plist`);
  const logDir   = path.join(os.homedir(), 'Library', 'Logs', SERVICE_NAME);

  if (UNINSTALL) {
    try { run(`launchctl unload "${plistPath}"`); } catch (_) {}
    if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
    info('launchd agent removed.');
    return;
  }

  fs.mkdirSync(agentDir,  { recursive: true });
  fs.mkdirSync(logDir,    { recursive: true });

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${NODE}</string>
    <string>${SCRIPT}</string>
  </array>

  <key>EnvironmentVariables</key>
  <dict>
    <key>CLAUDE_REMOTE_API_KEY</key>
    <string>${API_KEY}</string>
    <key>PORT</key>
    <string>${PORT}</string>
  </dict>

  <key>WorkingDirectory</key>
  <string>${ROOT}</string>

  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>

  <key>StandardOutPath</key>
  <string>${logDir}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/stderr.log</string>
</dict>
</plist>
`;

  fs.writeFileSync(plistPath, plist, 'utf8');
  info(`Wrote plist → ${plistPath}`);

  try { run(`launchctl unload "${plistPath}" 2>/dev/null`); } catch (_) {}
  run(`launchctl load "${plistPath}"`);
  info(`launchd agent loaded. Logs: ${logDir}/`);
  info('The service will start automatically on login.');
}

// ── Linux (systemd) ───────────────────────────────────────────────────────────
function handleLinux() {
  if (process.getuid && process.getuid() !== 0) {
    die('systemd installation requires root. Re-run with: sudo node install.js');
  }

  const unitPath = `/etc/systemd/system/${SERVICE_NAME}.service`;
  const user     = process.env.SUDO_USER || process.env.USER || 'root';

  if (UNINSTALL) {
    try { run(`systemctl disable --now ${SERVICE_NAME}`); } catch (_) {}
    if (fs.existsSync(unitPath)) fs.unlinkSync(unitPath);
    run('systemctl daemon-reload');
    info('systemd service removed.');
    return;
  }

  const unit = `[Unit]
Description=${DESCRIPTION}
After=network.target

[Service]
Type=simple
User=${user}
ExecStart=${NODE} ${SCRIPT}
WorkingDirectory=${ROOT}
Restart=on-failure
RestartSec=5
Environment=PORT=${PORT}
Environment=CLAUDE_REMOTE_API_KEY=${API_KEY}

[Install]
WantedBy=multi-user.target
`;

  fs.writeFileSync(unitPath, unit, 'utf8');
  info(`Wrote unit → ${unitPath}`);
  run('systemctl daemon-reload');
  run(`systemctl enable --now ${SERVICE_NAME}`);
  info(`systemd service enabled and started on port ${PORT}.`);
  info(`Logs: journalctl -u ${SERVICE_NAME} -f`);
}

// ── Dispatch ──────────────────────────────────────────────────────────────────
if (!API_KEY && !UNINSTALL) {
  die('CLAUDE_REMOTE_API_KEY is not set.\nExport it before running the installer.');
}

const platform = os.platform();
if      (platform === 'win32')  handleWindows();
else if (platform === 'darwin') handleMac();
else if (platform === 'linux')  handleLinux();
else    die(`Unsupported platform: ${platform}`);
