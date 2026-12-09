// Registers the monitor as the Claude Code status line in the user's settings
// (~/.claude/settings.json) so that EVERY Claude Code session on this PC reports quota.
// An existing status line is kept: it still runs and its output is still shown.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {paths, readJSON, writeJSON} from './local.mjs';

export function monitorCommand(p = paths()) {
  return `node "${p.monitor.replaceAll('\\', '/')}" statusline`;
}

const isOurs = cmd => typeof cmd === 'string' && /monitor\.mjs"? statusline$/.test(cmd);

export function install({p = paths(), home = os.homedir(), repo, now = Date.now()} = {}) {
  const file = path.join(home, '.claude', 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    settings = readJSON(file);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {status: 'settings_unreadable', file};
    fs.copyFileSync(file, `${file}.ai-usage-backup-${now}`);
  }
  const current = settings.statusLine;
  if (current?.command && !isOurs(current.command)) writeJSON(p.chain, {command: current.command});
  if (repo) writeJSON(p.config, {...readJSON(p.config, {}), repo});
  const statusLine = {...(current && typeof current === 'object' ? current : {}), type: 'command', command: monitorCommand(p)};
  writeJSON(file, {...settings, statusLine});
  return {status: 'installed', file, chained: fs.existsSync(p.chain)};
}

export function uninstall({p = paths(), home = os.homedir()} = {}) {
  const file = path.join(home, '.claude', 'settings.json');
  const settings = readJSON(file);
  if (!settings || !isOurs(settings.statusLine?.command)) return {status: 'not_installed'};
  const chain = readJSON(p.chain);
  if (chain?.command) settings.statusLine = {...settings.statusLine, command: chain.command};
  else delete settings.statusLine;
  writeJSON(file, settings);
  try { fs.unlinkSync(p.chain); } catch {}
  return {status: 'uninstalled', restored: !!chain?.command};
}

export function isInstalled(home = os.homedir()) {
  return isOurs(readJSON(path.join(home, '.claude', 'settings.json'))?.statusLine?.command);
}
