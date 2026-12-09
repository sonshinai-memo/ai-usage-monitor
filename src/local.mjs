// Local state (.local-state/, git-ignored) and configuration.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export function paths(root = ROOT) {
  const state = path.join(root, '.local-state');
  return {
    root, state,
    claude: path.join(state, 'claude.json'),        // {key, record, lastPushSpawn}
    codex: path.join(state, 'codex.json'),          // {record, error}
    config: path.join(state, 'config.json'),        // {repo}
    chain: path.join(state, 'statusline-chain.json'), // the user's previous status line, if any
    log: path.join(state, 'last-sync.json'),
    tokenFile: path.join(state, 'github-token.dpapi'), // Windows DPAPI (current user) ciphertext
    monitor: path.join(root, 'bin', 'monitor.mjs'),
  };
}

export function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600}); fs.renameSync(tmp, file); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

export function repoName(p = paths(), env = process.env) {
  return env.AI_USAGE_GITHUB_REPO || readJSON(p.config, {})?.repo || null;
}

/**
 * Codex CLI to start, in order: CODEX_BINARY, the path saved with `monitor.mjs codex-path` (if it
 * still exists), the newest codex.exe the Codex app keeps in %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\
 * (the <hash> folder changes when the app updates), else `codex` on PATH.
 */
export function codexExe(p = paths(), env = process.env) {
  if (env.CODEX_BINARY) return env.CODEX_BINARY;
  const saved = readJSON(p.config, {})?.codexBinary;
  if (saved && fs.existsSync(saved)) return saved;
  return codexAppBinary(env) || saved || 'codex';
}

/** Minutes between Claude usage probes (0 = off). Default off (opt-in), enable with `monitor.mjs claude-probe <minutes>`. */
export const DEFAULT_PROBE_MINUTES = 0;
export function probeMinutes(p = paths()) {
  const v = readJSON(p.config, {})?.claudeProbeMinutes;
  return Number.isInteger(v) && v >= 0 ? v : DEFAULT_PROBE_MINUTES;
}
export function saveProbeMinutes(value, p = paths()) {
  const n = Number(value);
  if (!Number.isInteger(n) || (n !== 0 && (n < 10 || n > 1440))) return {status: 'invalid', allowed: '0 (off) or 10-1440'};
  writeJSON(p.config, {...readJSON(p.config, {}), claudeProbeMinutes: n});
  return {status: 'saved', claudeProbeMinutes: n};
}

export function codexAppBinary(env = process.env) {
  if (!env.LOCALAPPDATA) return null;
  const bin = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
  let best = null;
  try {
    for (const d of fs.readdirSync(bin, {withFileTypes: true})) {
      if (!d.isDirectory()) continue;
      const f = path.join(bin, d.name, 'codex.exe');
      try { const t = fs.statSync(f).mtimeMs; if (!best || t > best.t) best = {f, t}; } catch {}
    }
  } catch {}
  return best?.f ?? null;
}

/** Save the Codex CLI location (e.g. the codex.exe bundled with the Codex app). Only an existing .exe/.cmd is accepted. */
export function saveCodexPath(file, p = paths()) {
  const full = path.resolve(String(file || '').replace(/^"|"$/g, ''));
  if (!/\.(exe|cmd)$/i.test(full) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return {status: 'not_found', file: full};
  writeJSON(p.config, {...readJSON(p.config, {}), codexBinary: full});
  return {status: 'saved', file: full};
}

/**
 * GitHub write token: AI_USAGE_GITHUB_TOKEN, or on Windows the DPAPI file written by
 * Windows/Set-GitHubToken.ps1 (only the same Windows user can decrypt it).
 */
export async function githubToken(p = paths(), {env = process.env, platform = process.platform, run = execFile} = {}) {
  if (env.AI_USAGE_GITHUB_TOKEN) return env.AI_USAGE_GITHUB_TOKEN;
  if (platform !== 'win32' || !fs.existsSync(p.tokenFile)) return null;
  const script = '$s = Get-Content -LiteralPath $env:AIUM_TOKEN_FILE | ConvertTo-SecureString; ' +
    '[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))';
  return new Promise(resolve => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      {env: {...env, AIUM_TOKEN_FILE: p.tokenFile}, windowsHide: true, timeout: 15000},
      (err, stdout) => resolve(err ? null : String(stdout).trim() || null));
  });
}
