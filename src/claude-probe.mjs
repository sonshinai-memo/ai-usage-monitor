// Claude usage for people who work in the Claude desktop app (where the status line never runs).
// Runs the official CLI once in print mode with a 2-character prompt on the smallest model and
// reads the official `rate_limit_event` from its stream-json output. This IS one tiny AI request on the
// user's own subscription, so it is opt-in (`monitor.mjs claude-probe <minutes>`; 0 = off). In testing, 3 runs
// did not move the 1%-resolution utilization; about USD 0.0001-0.0007 list price per run (typically ~0.0001 with cache).
// No unofficial API is called and no browser data or login file is read by this code.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {launchSpec} from './codex.mjs';
import {observation} from './record.mjs';

// Arguments verified with Claude Code 2.1.x on Windows.
export const PROBE_ARGS = ['-p', 'ok', '--model', 'haiku', '--tools', 'Read', '--strict-mcp-config',
  '--no-session-persistence', '--output-format', 'stream-json', '--verbose'];

// Same conversion the CLI uses for the status line's used_percentage.
export const toPercent = u => (typeof u === 'number' && Number.isFinite(u) && u >= 0 ? Math.min(Math.round(u * 1000) / 10, 100) : null);

/**
 * rate_limit_info -> windows. Prefers `unifiedWindows` (both windows; present in CLI 2.1.329-2.1.332
 * output but not in the SDK reference), and falls back to the documented single
 * `utilization` + `resetsAt` of `rateLimitType`.
 */
export function windowsFromRateLimit(info) {
  const out = {};
  const u = info?.unifiedWindows;
  if (u && typeof u === 'object') {
    if (u.five_hour) out.fiveHour = {percent: toPercent(u.five_hour.utilization), resetsAt: u.five_hour.resetsAt};
    if (u.seven_day) out.weekly = {percent: toPercent(u.seven_day.utilization), resetsAt: u.seven_day.resetsAt};
  }
  const key = info?.rateLimitType === 'five_hour' ? 'fiveHour' : info?.rateLimitType === 'seven_day' ? 'weekly' : null;
  if (key && !out[key] && typeof info.utilization === 'number') out[key] = {percent: toPercent(info.utilization), resetsAt: info.resetsAt};
  return out;
}

export async function probeClaude({exe = process.env.CLAUDE_BINARY || 'claude', args = PROBE_ARGS, cwd, timeoutMs = 90000, now = () => Date.now(), env = process.env, platform = process.platform} = {}) {
  const spec = launchSpec(exe, args, {platform, env});
  const proc = spawn(spec.file, spec.args, {cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env, shell: spec.shell});
  let latest = null, observedAt = null, failed = null;
  const timer = setTimeout(() => { failed = 'CLAUDE_TIMEOUT'; proc.kill(); }, timeoutMs);
  const done = new Promise(resolve => { proc.on('close', resolve); proc.on('error', () => { failed = failed || 'CLAUDE_NOT_AVAILABLE'; resolve(); }); });
  for await (const line of createInterface({input: proc.stdout})) {
    if (!line.includes('"rate_limit_event"')) continue; // the reply text and everything else is ignored
    try {
      const m = JSON.parse(line);
      if (m.type === 'rate_limit_event' && m.rate_limit_info) { latest = m.rate_limit_info; observedAt = now(); }
    } catch {}
  }
  await done;
  clearTimeout(timer);
  if (!latest) throw Error(failed || 'CLAUDE_NO_RATE_LIMIT_EVENT');
  const record = observation('claude', windowsFromRateLimit(latest), observedAt);
  if (!record) throw Error('CLAUDE_WINDOWS_UNAVAILABLE');
  return record;
}
