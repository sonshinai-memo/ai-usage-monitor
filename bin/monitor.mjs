#!/usr/bin/env node
// AI Usage Monitor CLI.
//   statusline         Claude Code status line command (reads official stdin JSON)
//   push [claude|codex|all]   send local observations to the private repo
//   sync               read Codex quota, then push everything (for Task Scheduler)
//   setup [--repo owner/ai-usage-monitor] | uninstall
//   claude-probe <minutes|0>   interval of the tiny Claude usage check (default off, opt-in)
//   codex-path <path to codex.exe>   when codex is not on PATH (e.g. bundled with the Codex app)
//   doctor             show what is fresh, stale or missing
import {spawn, exec} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {captureClaude, statusText} from '../src/claude.mjs';
import {readCodex} from '../src/codex.mjs';
import {probeClaude, windowsFromRateLimit, scopeIds, SCOPE_ID, FABLE_CALIBRATION_ARGS} from '../src/claude-probe.mjs';
import {pushRecord, readRemote} from '../src/github.mjs';
import {paths, readJSON, writeJSON, repoName, githubToken, codexExe, saveCodexPath, probeMinutes, saveProbeMinutes} from '../src/local.mjs';
import {install, uninstall, isInstalled} from '../src/setup.mjs';
import {ageMinutes, carryFable, observation, MAX_AGE_MS, SERVICES} from '../src/record.mjs';

const PUSH_DEBOUNCE_MS = 30 * 1000;

function defaults(d = {}) {
  return {
    p: paths(), now: () => Date.now(), env: process.env, fetch: globalThis.fetch,
    token: () => githubToken(d.p || paths()),
    readCodex, probeClaude,
    spawnPush: p => spawn(process.execPath, [p.monitor, 'push', 'claude'], {detached: true, stdio: 'ignore', windowsHide: true, cwd: p.root}).unref(),
    runChain: (command, input) => new Promise(resolve => {
      const child = exec(command, {timeout: 3000, windowsHide: true}, (err, stdout) => resolve(err && !stdout ? '' : String(stdout).replace(/\s+$/, '')));
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }),
    ...d,
  };
}

export async function statusline(raw, deps) {
  const d = defaults(deps);
  let input = {};
  try { input = JSON.parse(raw); } catch {}
  const state = readJSON(d.p.claude, {});
  const now = d.now();
  const c = captureClaude(input, state, now);
  if (c.isNew) {
    const spawnNow = !state.lastPushSpawn || now - state.lastPushSpawn >= PUSH_DEBOUNCE_MS;
    writeJSON(d.p.claude, {key: c.key, record: carryFable(c.record, state.record), lastPushSpawn: spawnNow ? now : state.lastPushSpawn});
    if (spawnNow) try { d.spawnPush(d.p); } catch {}
  } else if (c.key !== state.key) writeJSON(d.p.claude, {...state, key: c.key});
  const chain = readJSON(d.p.chain);
  if (chain?.command) return await d.runChain(chain.command, raw);
  return statusText(c.record);
}

export async function push(which = 'all', deps) {
  const d = defaults(deps);
  const repo = repoName(d.p, d.env);
  const token = await d.token();
  const results = {};
  for (const service of which === 'all' ? SERVICES : [which]) {
    const record = readJSON(d.p[service])?.record;
    if (!record) { results[service] = 'no_local_observation'; continue; }
    try { results[service] = await pushRecord({repo, token, service, record, fetch: d.fetch, now: d.now()}); }
    catch (e) { results[service] = String(e.message).replace(/[^A-Z0-9_]/g, '') || 'FAILED'; }
  }
  const log = readJSON(d.p.log, {});
  for (const [s, r] of Object.entries(results)) log[s] = {result: r, at: new Date(d.now()).toISOString()};
  writeJSON(d.p.log, log);
  return results;
}

// The scheduled task runs every 10 minutes; allow one minute of jitter so a 30-minute
// setting fires on every third run.
const PROBE_SLACK_MS = 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Which usage scope is Fable's (the id is opaque). Only when the Haiku probe lists scopes and none of them is the saved
 * Fable id, the same tiny request is sent once to Fable: the scope it counts toward is Fable's, and the id is kept in
 * config.json, so later Haiku probes read Fable from it. Retried at most once a day (once a week when Fable had none).
 * `fableReason` in the record says why there is no value: no_scopes | no_limit | calibration_failed | not_found.
 */
async function fableCheck(d, record, info, cal, now) {
  const ids = scopeIds(info);
  if (!record) return record;
  // No usageScopes at all (e.g. Claude Code before 2.1.347): keep any earlier Fable value, note why nothing is new.
  if (ids === null) return {...record, fableReason: 'no_scopes'};
  const at = Date.parse(record.updatedAt);
  const rebuild = (w, reason) => ({...(observation('claude', w, at) || record), fableReason: reason});
  if (!ids.length) return rebuild({...windowsFromRateLimit(info), fable: null}, 'no_limit');
  if (cal?.scope && ids.includes(cal.scope)) return {...record, fableReason: record.fableWeekly == null ? 'not_found' : 'ok'};
  if (cal && now - (cal.at || 0) < (cal.none ? 7 : 1) * DAY_MS) return rebuild({...windowsFromRateLimit(info), fable: null}, cal.none ? 'no_limit' : 'calibration_failed');
  let calInfo = null;
  try { await d.probeClaude({now: d.now, cwd: d.p.root, args: FABLE_CALIBRATION_ARGS, onInfo: i => { calInfo = i; }}); } catch {}
  const id = calInfo?.usageScopes?.claimed?.usage_scope;
  const config = readJSON(d.p.config, {});
  if (typeof id === 'string' && SCOPE_ID.test(id)) {
    writeJSON(d.p.config, {...config, fableCalibration: {scope: id, at: now}});
    let w = windowsFromRateLimit(info, {fableScope: id});
    if (!w.fable) w = {...w, fable: windowsFromRateLimit(calInfo, {fableScope: id}).fable};
    return rebuild(w, w.fable ? 'ok' : 'not_found');
  }
  // Fable answered with usageScopes but counted toward no limit of its own. (No usageScopes at all proves nothing.)
  const none = !!calInfo?.usageScopes && typeof calInfo.usageScopes === 'object';
  writeJSON(d.p.config, {...config, fableCalibration: {scope: null, none, at: now}});
  return rebuild({...windowsFromRateLimit(info), fable: null}, none ? 'no_limit' : 'calibration_failed');
}

/** Claude probe: only when enabled and nothing (status line or probe) observed within the interval. */
async function maybeProbeClaude(d) {
  const minutes = probeMinutes(d.p);
  if (!minutes) return 'off';
  const now = d.now(), st = readJSON(d.p.claude, {});
  // The status line carries no Fable limit, so a Fable value it only carried over also makes the probe due.
  const seen = Date.parse(st.record?.updatedAt || '') || 0, fableSeen = Date.parse(st.record?.fableUpdatedAt || '') || 0;
  const lastSeen = Math.max(fableSeen ? Math.min(seen, fableSeen) : seen, st.lastProbe || 0);
  if (now - lastSeen < minutes * 60e3 - PROBE_SLACK_MS) return 'not_due';
  try {
    let info = null;
    const cal = readJSON(d.p.config, {})?.fableCalibration || null;
    let record = await d.probeClaude({now: d.now, cwd: d.p.root, fableScope: cal?.scope || null, onInfo: i => { info = i; }});
    record = await fableCheck(d, record, info, cal, now);
    const current = readJSON(d.p.claude, {});
    writeJSON(d.p.claude, {...current, record: carryFable(record, current.record), lastProbe: now, probeError: null});
    return 'ok';
  } catch (e) {
    const code = String(e.message).replace(/[^A-Z0-9_]/g, '') || 'FAILED';
    writeJSON(d.p.claude, {...readJSON(d.p.claude, {}), lastProbe: now, probeError: code});
    return code;
  }
}

export async function sync(deps) {
  const d = defaults(deps);
  await maybeProbeClaude(d);
  const previous = readJSON(d.p.codex, {});
  try { writeJSON(d.p.codex, {record: await d.readCodex({now: d.now, exe: codexExe(d.p, d.env)})}); }
  catch (e) { writeJSON(d.p.codex, {record: previous.record ?? null, error: String(e.message).replace(/[^A-Z0-9_]/g, '')}); }
  return push('all', d);
}

export async function doctor(deps) {
  const d = defaults(deps);
  const now = d.now();
  const repo = repoName(d.p, d.env);
  const token = await d.token();
  const why = r => (r?.fableReason ? ` (${r.fableReason})` : '');
  const fable = r => (r?.fableUpdatedAt ? ` / Fable weekly ${r.fableWeekly ?? '--'}% observed ${Math.floor((now - Date.parse(r.fableUpdatedAt)) / 60000)} min ago${why(r)}` : r?.fableReason ? ` / Fable --${why(r)}` : '');
  const describe = r => (!r ? 'none' : `${r.fiveHour ?? '--'}% / ${r.weekly ?? '--'}% observed ${ageMinutes(r, now)} min ago${now - Date.parse(r.updatedAt) >= MAX_AGE_MS ? ' (STALE: widget hides it)' : ''}${fable(r)}`);
  const report = {
    repo: repo || 'NOT SET (run setup --repo owner/ai-usage-monitor)',
    githubToken: token ? 'available' : 'MISSING',
    statusLineInstalled: isInstalled(),
    local: {claude: describe(readJSON(d.p.claude)?.record), codex: describe(readJSON(d.p.codex)?.record), codexError: readJSON(d.p.codex)?.error ?? null},
    codexBinary: codexExe(d.p, d.env),
    fableCalibration: readJSON(d.p.config, {})?.fableCalibration ?? null,
    claudeProbe: {everyMinutes: probeMinutes(d.p), last: readJSON(d.p.claude)?.lastProbe ? new Date(readJSON(d.p.claude).lastProbe).toISOString() : null, error: readJSON(d.p.claude)?.probeError ?? null},
    lastSync: readJSON(d.p.log, {}),
  };
  if (repo && token) {
    try { const remote = await readRemote({repo, token, fetch: d.fetch}); report.remote = {claude: describe(remote.claude?.updatedAt ? remote.claude : null), codex: describe(remote.codex?.updatedAt ? remote.codex : null)}; }
    catch (e) { report.remote = String(e.message); }
  }
  return report;
}

async function main(argv) {
  const [cmd, arg] = argv;
  if (cmd === 'statusline') {
    let raw = '';
    for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 2 * 1024 * 1024) break; }
    try { process.stdout.write((await statusline(raw)) + '\n'); } catch { process.stdout.write('\n'); }
    return; // never fail: Claude Code would show an error instead of the status line
  }
  if (cmd === 'push') { const r = await push(['claude', 'codex'].includes(arg) ? arg : 'all'); console.log(JSON.stringify(r)); if (Object.values(r).some(v => !['published', 'unchanged', 'no_local_observation'].includes(v))) process.exitCode = 1; return; }
  if (cmd === 'sync') { const r = await sync(); console.log(JSON.stringify(r)); return; }
  if (cmd === 'setup') { const i = argv.indexOf('--repo'); console.log(JSON.stringify(install({repo: i > 0 ? argv[i + 1] : undefined}), null, 2)); return; }
  if (cmd === 'claude-probe') { const r = saveProbeMinutes(arg); console.log(JSON.stringify(r)); if (r.status !== 'saved') process.exitCode = 1; return; }
  if (cmd === 'codex-path') { const r = saveCodexPath(arg); console.log(JSON.stringify(r)); if (r.status !== 'saved') process.exitCode = 1; return; }
  if (cmd === 'uninstall') { console.log(JSON.stringify(uninstall())); return; }
  if (cmd === 'doctor') { console.log(JSON.stringify(await doctor(), null, 2)); return; }
  console.log('usage: monitor.mjs statusline | push [claude|codex|all] | sync | setup [--repo owner/ai-usage-monitor] | claude-probe <minutes|0> | codex-path <codex.exe> | uninstall | doctor');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
