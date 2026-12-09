// Codex: official `codex app-server` JSON-RPC over stdio, using the CLI's own local login.
// Calls only initialize -> account/read -> account/rateLimits/read. No thread, no turn, no inference.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import {observation} from './record.mjs';

/** Map an account/rateLimits/read result to windows. Only the `codex` bucket is used. */
export function codexWindows(result, limitId = 'codex') {
  const rate = result?.rateLimitsByLimitId && Object.keys(result.rateLimitsByLimitId).length
    ? result.rateLimitsByLimitId[limitId]
    : (!result?.rateLimits?.limitId || result.rateLimits.limitId === limitId ? result?.rateLimits : null);
  if (!rate) throw Error('CODEX_BUCKET_UNAVAILABLE');
  const windows = {};
  for (const w of [rate.primary, rate.secondary]) {
    const key = w?.windowDurationMins === 300 ? 'fiveHour' : w?.windowDurationMins === 10080 ? 'weekly' : null;
    if (!key) continue;
    if (windows[key]) throw Error('CODEX_AMBIGUOUS_WINDOW');
    windows[key] = {percent: w.usedPercent, resetsAt: w.resetsAt};
  }
  return windows;
}

// Verified with Codex CLI 0.171 on Windows (the --listen stdio:// form).
export const APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://'];

/**
 * How to start `exe` without the deprecated "args + shell" combination.
 * Windows npm installs only provide codex.cmd, which needs cmd.exe: pass ONE fixed command string.
 */
export function launchSpec(exe, args, {platform = process.platform, env = process.env} = {}) {
  if (platform !== 'win32') return {file: exe, args, shell: false};
  let file = exe;
  if (!/[\\/]/.test(exe) && !path.extname(exe)) {
    const dirs = String(env.PATH || env.Path || '').split(';').filter(Boolean);
    const exts = ['.exe', '.cmd', '.bat'];
    file = null;
    for (const dir of dirs) { for (const ext of exts) { const f = path.join(dir, exe + ext); if (fs.existsSync(f)) { file = f; break; } } if (file) break; }
    if (!file) throw Error('CODEX_NOT_FOUND');
  }
  if (!/\.(cmd|bat)$/i.test(file)) return {file, args, shell: false};
  if (args.some(a => /[\s"&|<>^%]/.test(a))) throw Error('CODEX_UNSAFE_ARGS');
  return {file: ['"' + file + '"', ...args].join(' '), args: [], shell: true};
}

function exitReason(code, stderr) {
  if (/unexpected argument|unrecognized|invalid value|Usage:/i.test(stderr)) return 'CODEX_BAD_ARGS';
  if (/not recognized as|cannot find|No such file/i.test(stderr)) return 'CODEX_NOT_FOUND';
  if (/log ?in|sign ?in|auth/i.test(stderr)) return 'CODEX_AUTH_REQUIRED';
  return 'CODEX_EXITED_' + (Number.isInteger(code) ? code : 'X');
}

export async function readCodex({exe = process.env.CODEX_BINARY || 'codex', args = APP_SERVER_ARGS, timeoutMs = 30000, now = () => Date.now(), env = process.env, platform = process.platform} = {}) {
  const spec = launchSpec(exe, args, {platform, env});
  const proc = spawn(spec.file, spec.args, {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, shell: spec.shell});
  let stderr = '';
  proc.stderr.on('data', c => { if (stderr.length < 4000) stderr += c; }); // classified only, never stored raw
  const pending = new Map();
  let seq = 0;
  const failAll = code => { for (const p of pending.values()) p.reject(Error(code)); pending.clear(); };
  proc.on('error', () => failAll('CODEX_NOT_AVAILABLE'));
  proc.on('close', code => failAll(exitReason(code, stderr)));
  proc.stdin.on('error', () => failAll('CODEX_EXITED'));
  createInterface({input: proc.stdout}).on('line', line => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.method && m.id != null) { proc.stdin.write(JSON.stringify({id: m.id, error: {code: -32601, message: 'unsupported'}}) + '\n'); return; }
    const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id);
    m.error ? p.reject(Error(/401|403|auth|sign.?in|log.?in|expired/i.test(m.error.message || '') ? 'CODEX_AUTH_REQUIRED' : 'CODEX_RPC_ERROR')) : p.resolve(m.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(Error('CODEX_TIMEOUT')); }, timeoutMs);
    pending.set(id, {resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); }});
    proc.stdin.write(JSON.stringify({id, method, params}) + '\n');
  });
  try {
    await send('initialize', {clientInfo: {name: 'ai_usage_monitor', title: 'AI Usage Monitor', version: '0.8.0'}});
    proc.stdin.write(JSON.stringify({method: 'initialized', params: {}}) + '\n');
    const account = await send('account/read', {refreshToken: false});
    if (account?.account?.type !== 'chatgpt') throw Error('CODEX_AUTH_REQUIRED');
    const result = await send('account/rateLimits/read');
    const record = observation('codex', codexWindows(result), now());
    if (!record) throw Error('CODEX_WINDOWS_UNAVAILABLE');
    return record;
  } finally {
    proc.stdin.end();
    setTimeout(() => proc.kill(), 500).unref();
  }
}
