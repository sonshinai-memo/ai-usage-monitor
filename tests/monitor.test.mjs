// All tests use simulated inputs (dummy quota, mock GitHub). No real account is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {observation, mergeUsage, isValidRecord, emptyRecord, carryFable} from '../src/record.mjs';
import {captureClaude, statusText} from '../src/claude.mjs';
import {codexWindows, readCodex, launchSpec, APP_SERVER_ARGS} from '../src/codex.mjs';
import {pushRecord} from '../src/github.mjs';
import {paths, writeJSON, readJSON, githubToken, codexExe, saveCodexPath, codexAppBinary, probeMinutes, saveProbeMinutes} from '../src/local.mjs';
import {install, uninstall, monitorCommand} from '../src/setup.mjs';
import {statusline, push, sync, doctor} from '../bin/monitor.mjs';
import {probeClaude, windowsFromRateLimit, fableFromScopes, toPercent, PROBE_ARGS, FABLE_CALIBRATION_ARGS} from '../src/claude-probe.mjs';
import {executeWidget} from './widget-harness.mjs';

const APPROVED_WIDGET_SHA256 = 'fba9884cfe1dcf37e27cc905f3ed3cbdf16dd93504ccc6e51876d6b14084cd82';
const NOW = Math.floor(Date.now() / 60000) * 60000;
const sec = ms => Math.floor(ms / 1000);
const slInput = (five, week, apiMs = 1000, session = 'DUMMY_SESSION') => ({
  session_id: session, transcript_path: '/PRIVATE/transcript.jsonl', cost: {total_api_duration_ms: apiMs, total_cost_usd: 1.23},
  rate_limits: {five_hour: {used_percentage: five, resets_at: sec(NOW + 3600e3)}, seven_day: {used_percentage: week, resets_at: sec(NOW + 5 * 86400e3)}},
});
function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aium-'));
  fs.mkdirSync(path.join(root, 'bin'));
  return {root, p: paths(root), home: path.join(root, 'home'), done: () => fs.rmSync(root, {recursive: true, force: true})};
}
// Mock of the GitHub Contents API for one private repo.
function mockGitHub({remote = null, privateRepo = true, conflicts = 0, putStatus = 200} = {}) {
  const s = {remote, puts: 0, requests: []};
  s.fetch = async (url, opt = {}) => {
    s.requests.push({url, method: opt.method || 'GET', auth: opt.headers?.Authorization});
    const json = (status, body) => ({status, json: async () => body});
    if (url.endsWith('/ai-usage-monitor')) return json(200, {private: privateRepo, default_branch: 'main'});
    if ((opt.method || 'GET') === 'GET') return s.remote ? json(200, {sha: 'sha' + s.puts, content: Buffer.from(JSON.stringify(s.remote)).toString('base64')}) : json(404, {});
    s.puts++;
    if (s.puts <= conflicts) return json(409, {});
    if (putStatus !== 200) return json(putStatus, {});
    const body = JSON.parse(opt.body);
    assert.equal(body.branch, 'main');
    s.remote = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
    return json(200, {});
  };
  return s;
}
const REPO = 'owner/ai-usage-monitor';
const noProbe = async () => { throw Error('CLAUDE_PROBE_DISABLED_IN_TEST'); };

// ---- design is frozen ----
test('approved v0.7.1 widget is kept as the reference copy', () => {
  const sha = createHash('sha256').update(fs.readFileSync(fileURLToPath(new URL('./fixtures/approved-widget-v071.js', import.meta.url)))).digest('hex');
  assert.equal(sha, APPROVED_WIDGET_SHA256);
});
const APPROVED_SOURCE = fs.readFileSync(fileURLToPath(new URL('./fixtures/approved-widget-v071.js', import.meta.url)), 'utf8');
// v0.8.2 adds one header row per service: [name, spacer, "リセット …"]. Undo exactly that, then the rest must equal v0.7.1.
const unwrapResetRow = n => {
  if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return n;
  const kids = n.children.map(unwrapResetRow).filter(c => !(c?.type === 'text' && String(c.text).startsWith('リセット ')));
  return {...n, children: kids.map(c => (c?.type === 'stack' && c.direction === 'horizontal' && c.children?.[0]?.type === 'text' && (c.children.length === 1 || (c.children.length === 2 && c.children[1].type === 'spacer')) && ['Codex', 'Claude Code'].includes(c.children[0].text)) ? c.children[0] : c)};
};
const drawing = w => JSON.stringify(unwrapResetRow(w.roots[0]), (k, v) => (k === 'url' || k === 'refreshAfterDate' ? undefined : v)); // refresh time differs by milliseconds only
test('v0.8.2 draws exactly like the approved v0.7.1 apart from the reset-time text (text, fonts, colors, sizes, gauges)', async () => {
  const iso = ms => new Date(ms).toISOString();
  const rec = (src, f, w, ageMin = 5) => ({fiveHour: f, weekly: w, reset5h: iso(Date.now() + 3600e3), resetWeek: iso(Date.now() + 86400e3), updatedAt: iso(Date.now() - ageMin * 60e3), attemptedAt: iso(Date.now() - ageMin * 60e3), source: src, status: 'ok'});
  const states = [
    {codex: rec('codex-app-server', 75, 12), claude: rec('claude-statusline', 86, 54)},
    {codex: rec('codex-app-server', 0, 100), claude: rec('claude-statusline', 100, 56)},
    {codex: rec('codex-app-server', 40, 10, 200), claude: {...rec('claude-statusline', null, null), status: 'unavailable'}},
    {},
  ];
  for (const stored of states) for (const family of ['small', 'medium', 'large']) {
    const approved = await executeWidget({family, stored, source: APPROVED_SOURCE});
    const current = await executeWidget({family, stored, settings: {showFable: false}}); // v0.9.1: Fable row off (on by default)
    assert.equal(drawing(current), drawing(approved), family + ' ' + JSON.stringify(stored).slice(0, 60));
  }
});

// ---- record contract ----
test('observation drops invalid and already-reset windows, never inventing 0', () => {
  const r = observation('claude', {fiveHour: {percent: 12, resetsAt: sec(NOW + 1e6)}, weekly: {percent: 19, resetsAt: sec(NOW - 1000)}}, NOW);
  assert.deepEqual([r.fiveHour, r.weekly, r.status, r.source], [12, null, 'partial', 'claude-statusline']);
  assert.equal(observation('claude', {fiveHour: {percent: 120, resetsAt: sec(NOW + 1e6)}}, NOW), null);
  assert.equal(observation('claude', {fiveHour: {percent: '5', resetsAt: sec(NOW + 1e6)}}, NOW), null);
  assert.equal(observation('claude', {}, NOW), null);
});
test('merge only accepts strictly newer observations and keeps the other service', () => {
  const codex = observation('codex', {fiveHour: {percent: 54, resetsAt: sec(NOW + 1e6)}}, NOW - 60e3);
  const a = observation('claude', {fiveHour: {percent: 10, resetsAt: sec(NOW + 1e6)}}, NOW - 30e3);
  const b = observation('claude', {fiveHour: {percent: 5, resetsAt: sec(NOW + 1e6)}}, NOW - 90e3);
  const m1 = mergeUsage({schemaVersion: 1, codex}, 'claude', a, NOW);
  assert(m1.changed); assert.deepEqual(m1.payload.codex, codex);
  assert.equal(mergeUsage(m1.payload, 'claude', b, NOW).changed, false, 'older must not replace newer');
  assert.equal(mergeUsage(m1.payload, 'claude', a, NOW).changed, false, 're-send is a no-op');
  const future = observation('claude', {fiveHour: {percent: 1, resetsAt: sec(NOW + 1e6)}}, NOW + 10 * 60e3);
  assert.equal(mergeUsage(m1.payload, 'claude', future, NOW).changed, false);
});
test('a corrupt remote record is replaced so the widget never rejects the whole file', () => {
  const m = mergeUsage({codex: {fiveHour: 'x'}, claude: {status: 'weird'}}, 'claude', observation('claude', {fiveHour: {percent: 1, resetsAt: sec(NOW + 1e6)}}, NOW), NOW);
  assert.deepEqual(m.payload.codex, emptyRecord());
  assert(isValidRecord(m.payload.claude));
});

// ---- Claude status line ----
test('status line: redraw does not move the observation time; a new API response does', () => {
  const a = captureClaude(slInput(12, 19, 1000), null, NOW);
  assert(a.isNew); assert.equal(a.record.updatedAt, new Date(NOW).toISOString());
  const redraw = captureClaude(slInput(12, 19, 1000), a, NOW + 600e3);
  assert.equal(redraw.isNew, false); assert.equal(redraw.record.updatedAt, new Date(NOW).toISOString());
  const next = captureClaude(slInput(12, 19, 2500), a, NOW + 700e3);
  assert(next.isNew); assert.equal(next.record.updatedAt, new Date(NOW + 700e3).toISOString());
});
test('status line without rate_limits (before first response / API key users) keeps last value', () => {
  const a = captureClaude(slInput(12, 19), null, NOW);
  const b = captureClaude({session_id: 'x'}, a, NOW + 1000);
  assert.equal(b.isNew, false); assert.equal(b.record, a.record);
  assert.equal(captureClaude({}, null, NOW).record, null);
});
test('status line record contains no session data', () => {
  const r = captureClaude(slInput(12, 19), null, NOW).record;
  assert(!/DUMMY_SESSION|PRIVATE|cost/.test(JSON.stringify(r)));
  assert.equal(statusText(r), '5h 12% · 7d 19%');
});
test('statusline command: saves, spawns one debounced push, prints quota', async () => {
  const t = tmp(); let spawned = 0;
  try {
    const deps = {p: t.p, now: () => NOW, spawnPush: () => spawned++};
    assert.equal(await statusline(JSON.stringify(slInput(12, 19, 1)), deps), '5h 12% · 7d 19%');
    await statusline(JSON.stringify(slInput(13, 19, 2)), {...deps, now: () => NOW + 5000});
    assert.equal(spawned, 1, 'second update within 30s is debounced');
    await statusline(JSON.stringify(slInput(14, 19, 3)), {...deps, now: () => NOW + 40e3});
    assert.equal(spawned, 2);
    assert.equal(readJSON(t.p.claude).record.fiveHour, 14);
    assert.equal(await statusline('not json', deps), '5h 14% · 7d 19%');
  } finally { t.done(); }
});
test('statusline command: an existing user status line keeps running with the same stdin', async () => {
  const t = tmp();
  try {
    writeJSON(t.p.chain, {command: 'user-command'});
    let got;
    const out = await statusline(JSON.stringify(slInput(12, 19)), {p: t.p, now: () => NOW, spawnPush: () => {}, runChain: async (cmd, input) => { got = [cmd, input]; return 'USER LINE'; }});
    assert.equal(out, 'USER LINE'); assert.equal(got[0], 'user-command'); assert.equal(JSON.parse(got[1]).rate_limits.five_hour.used_percentage, 12);
    assert.equal(readJSON(t.p.claude).record.fiveHour, 12, 'quota still captured');
  } finally { t.done(); }
});

// ---- Codex ----
test('codex: only the codex bucket, 300/10080-minute windows', () => {
  const w = codexWindows({rateLimitsByLimitId: {codex: {primary: {usedPercent: 1, windowDurationMins: 300, resetsAt: 9}, secondary: {usedPercent: 2, windowDurationMins: 10080, resetsAt: 9}}, x: {}}});
  assert.deepEqual(w, {fiveHour: {percent: 1, resetsAt: 9}, weekly: {percent: 2, resetsAt: 9}});
  assert.throws(() => codexWindows({rateLimitsByLimitId: {other: {}}}), /BUCKET/);
  assert.throws(() => codexWindows({rateLimits: {primary: {windowDurationMins: 300}, secondary: {windowDurationMins: 300}}}), /AMBIGUOUS/);
});
const fake = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
test('codex app-server (fake process): reads quota without any turn', async () => {
  const r = await readCodex({exe: process.execPath, args: [fake, 'ok']});
  assert.deepEqual([r.fiveHour, r.weekly, r.source, r.status], [54, 8, 'codex-app-server', 'ok']);
});
test('codex app-server: API-key login and auth errors are reported, not turned into data', async () => {
  await assert.rejects(readCodex({exe: process.execPath, args: [fake, 'apikey']}), /CODEX_AUTH_REQUIRED/);
  await assert.rejects(readCodex({exe: process.execPath, args: [fake, 'auth']}), /CODEX_AUTH_REQUIRED/);
  await assert.rejects(readCodex({exe: path.join(os.tmpdir(), 'no-such-codex-binary')}), /CODEX_/);
});

test('codex launch: same args as the version proven on the PC; Windows .cmd without args+shell', () => {
  assert.deepEqual(APP_SERVER_ARGS, ['app-server', '--listen', 'stdio://']);
  const t = tmp();
  try {
    const npmDir = path.join(t.root, 'npm'), exeDir = path.join(t.root, 'native');
    fs.mkdirSync(npmDir); fs.mkdirSync(exeDir);
    fs.writeFileSync(path.join(npmDir, 'codex.cmd'), ''); fs.writeFileSync(path.join(npmDir, 'codex'), '');
    const cmd = launchSpec('codex', APP_SERVER_ARGS, {platform: 'win32', env: {PATH: npmDir}});
    assert.equal(cmd.shell, true); assert.deepEqual(cmd.args, []);
    assert.equal(cmd.file, '"' + path.join(npmDir, 'codex.cmd') + '" app-server --listen stdio://');
    fs.writeFileSync(path.join(exeDir, 'codex.exe'), '');
    const exe = launchSpec('codex', APP_SERVER_ARGS, {platform: 'win32', env: {Path: exeDir + ';' + npmDir}});
    assert.deepEqual(exe, {file: path.join(exeDir, 'codex.exe'), args: APP_SERVER_ARGS, shell: false});
    assert.throws(() => launchSpec('codex', APP_SERVER_ARGS, {platform: 'win32', env: {PATH: t.home}}), /CODEX_NOT_FOUND/);
    assert.throws(() => launchSpec(path.join(npmDir, 'codex.cmd'), ['a&b'], {platform: 'win32', env: {}}), /UNSAFE/);
    assert.deepEqual(launchSpec('codex', ['x'], {platform: 'linux'}), {file: 'codex', args: ['x'], shell: false});
  } finally { t.done(); }
});
test('codex: an early exit is classified from stderr (bad args) without storing raw output', async () => {
  const t = tmp();
  try {
    const script = path.join(t.root, 'bad.mjs');
    fs.writeFileSync(script, "process.stderr.write('error: unexpected argument --listen found\\nUsage: codex app-server'); process.exit(2);");
    await assert.rejects(readCodex({exe: process.execPath, args: [script]}), /^Error: CODEX_BAD_ARGS$/);
    fs.writeFileSync(script, 'process.exit(3);');
    await assert.rejects(readCodex({exe: process.execPath, args: [script]}), /CODEX_EXITED_3/);
  } finally { t.done(); }
});

test('codex path: saved location is used by sync; env wins; only an existing .exe/.cmd is accepted', async () => {
  const t = tmp();
  try {
    assert.equal(codexExe(t.p, {}), 'codex');
    assert.equal(saveCodexPath(path.join(t.root, 'missing.exe'), t.p).status, 'not_found');
    const exe = path.join(t.root, 'codex.exe'); fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(t.root, 'notes.txt'), '');
    assert.equal(saveCodexPath(path.join(t.root, 'notes.txt'), t.p).status, 'not_found');
    assert.equal(saveCodexPath('"' + exe + '"', t.p).status, 'saved');
    writeJSON(t.p.config, {...readJSON(t.p.config), repo: REPO});
    assert.equal(codexExe(t.p, {}), exe); assert.equal(readJSON(t.p.config).repo, REPO);
    assert.equal(codexExe(t.p, {CODEX_BINARY: 'X'}), 'X');
    let used;
    await sync({p: t.p, now: () => NOW, env: {}, token: async () => null, probeClaude: noProbe, readCodex: async o => { used = o.exe; throw Error('CODEX_TEST'); }});
    assert.equal(used, exe);
  } finally { t.done(); }
});

test('codex path: finds the Codex app binary after an app update changes the hash folder', () => {
  const t = tmp();
  try {
    const bin = path.join(t.root, 'LocalAppData', 'OpenAI', 'Codex', 'bin');
    const mk = (h, mtime) => { fs.mkdirSync(path.join(bin, h), {recursive: true}); const f = path.join(bin, h, 'codex.exe'); fs.writeFileSync(f, ''); fs.utimesSync(f, mtime, mtime); return f; };
    const env = {LOCALAPPDATA: path.join(t.root, 'LocalAppData')};
    assert.equal(codexAppBinary({}), null); assert.equal(codexAppBinary(env), null);
    const old = mk('0123abcd4567ef89', 1000);
    assert.equal(codexExe(t.p, env), old, 'auto-detected without codex-path');
    assert.equal(saveCodexPath(old, t.p).status, 'saved');
    fs.rmSync(path.dirname(old), {recursive: true});
    const fresh = mk('0123456789abcdef', 3000); mk('aaaaaaaaaaaaaaaa', 2000);
    assert.equal(codexExe(t.p, env), fresh, 'saved path vanished after update -> newest app binary');
    assert.equal(codexExe(t.p, {}), old, 'nothing found -> keep the saved path so the error stays visible');
  } finally { t.done(); }
});
test('merge: an identical reading is re-published only after 60 minutes, any change immediately', () => {
  const at = m => observation('codex', {fiveHour: {percent: 14, resetsAt: sec(NOW + 1e7)}, weekly: {percent: 24, resetsAt: sec(NOW + 2e7)}}, NOW + m * 60e3);
  const base = mergeUsage({}, 'codex', at(0), NOW + 1e7).payload;
  assert.equal(mergeUsage(base, 'codex', at(10), NOW + 1e7).changed, false, 'same values after 10 min: no commit');
  assert.equal(mergeUsage(base, 'codex', at(59), NOW + 1e7).changed, false);
  assert.equal(mergeUsage(base, 'codex', at(60), NOW + 1e7).changed, true, 'same values after 60 min: refresh');
  const moved = observation('codex', {fiveHour: {percent: 15, resetsAt: sec(NOW + 1e7)}, weekly: {percent: 24, resetsAt: sec(NOW + 2e7)}}, NOW + 10 * 60e3);
  assert.equal(mergeUsage(base, 'codex', moved, NOW + 1e7).changed, true, 'changed value: immediate');
});
test('simulated day: Codex read every 10 min with no change makes 1 commit per hour and never goes stale', async () => {
  const t = tmp();
  try {
    const gh = mockGitHub();
    let clock = NOW;
    const deps = {p: t.p, now: () => clock, fetch: gh.fetch, token: async () => 'T', env: {AI_USAGE_GITHUB_REPO: REPO}, probeClaude: noProbe,
      readCodex: async ({now}) => observation('codex', {fiveHour: {percent: 14, resetsAt: sec(NOW + 1e8)}, weekly: {percent: 24, resetsAt: sec(NOW + 2e8)}}, now())};
    let maxAge = 0;
    for (let i = 0; i < 18; i++, clock += 10 * 60e3) { await sync(deps); maxAge = Math.max(maxAge, clock - Date.parse(gh.remote.codex.updatedAt)); }
    assert.equal(gh.puts, 3, '3 hours of 10-minute reads -> 3 commits');
    assert(maxAge < 2 * 3600e3, 'stored observation always younger than the widget limit');
  } finally { t.done(); }
});

// ---- GitHub ----
const rec = (five, at = NOW) => observation('claude', {fiveHour: {percent: five, resetsAt: sec(NOW + 3600e3)}, weekly: {percent: 19, resetsAt: sec(NOW + 86400e3)}}, at);
test('github: creates, merges, is idempotent, preserves Codex', async () => {
  const codex = observation('codex', {fiveHour: {percent: 54, resetsAt: sec(NOW + 1e6)}}, NOW - 1000);
  const gh = mockGitHub({remote: {schemaVersion: 1, codex, claude: emptyRecord()}});
  assert.equal(await pushRecord({repo: REPO, token: 'T', service: 'claude', record: rec(12), fetch: gh.fetch, now: NOW}), 'published');
  assert.equal(gh.remote.claude.fiveHour, 12); assert.deepEqual(gh.remote.codex, codex);
  assert.equal(await pushRecord({repo: REPO, token: 'T', service: 'claude', record: rec(12), fetch: gh.fetch, now: NOW}), 'unchanged');
  assert.equal(gh.puts, 1);
  assert(gh.requests.every(r => r.auth === 'Bearer T'));
});
test('github: retries SHA conflicts, refuses public repos and wrong names, reports denied writes', async () => {
  const gh = mockGitHub({conflicts: 2});
  assert.equal(await pushRecord({repo: REPO, token: 'T', service: 'claude', record: rec(12), fetch: gh.fetch, now: NOW}), 'published');
  const pub = mockGitHub({privateRepo: false});
  await assert.rejects(pushRecord({repo: REPO, token: 'T', service: 'claude', record: rec(1), fetch: pub.fetch, now: NOW}), /PRIVATE_MAIN_REQUIRED/);
  assert.equal(pub.puts, 0);
  await assert.rejects(pushRecord({repo: 'owner/other', token: 'T', service: 'claude', record: rec(1), fetch: pub.fetch}), /INVALID_REPOSITORY/);
  await assert.rejects(pushRecord({repo: REPO, token: '', service: 'claude', record: rec(1), fetch: pub.fetch}), /TOKEN_MISSING/);
  const denied = mockGitHub({putStatus: 403});
  await assert.rejects(pushRecord({repo: REPO, token: 'T', service: 'claude', record: rec(1), fetch: denied.fetch, now: NOW}), /WRITE_DENIED/);
});

// ---- end to end (simulated) ----
test('E2E (simulated): status line + Codex sync -> GitHub -> real widget code shows the values', async () => {
  const t = tmp();
  try {
    const gh = mockGitHub();
    const deps = {p: t.p, now: () => NOW, fetch: gh.fetch, token: async () => 'T', env: {AI_USAGE_GITHUB_REPO: REPO}, spawnPush: () => {}, probeClaude: noProbe,
      readCodex: () => readCodex({exe: process.execPath, args: [fake, 'ok']})};
    await statusline(JSON.stringify(slInput(12, 19)), deps);
    assert.deepEqual(await sync(deps), {claude: 'published', codex: 'published'});
    const w = await executeWidget({settings: {githubRepo: REPO}, remote: gh.remote});
    assert.equal(w.settings.lastError, '');
    for (const v of ['54%', '8%', '12%', '19%']) assert(w.allText.includes(v), v + ' shown');
    assert(w.allText.some(t => t.startsWith('自動同期')), '自動同期 shown'); // v0.9.1: medium with the Fable row puts the update time next to it
    assert.equal(w.stored.claude.updatedAt, new Date(NOW).toISOString(), 'widget keeps the observation time');
  } finally { t.done(); }
});
test('E2E (simulated): Codex failure keeps the last real Codex value and still pushes Claude', async () => {
  const t = tmp();
  try {
    const gh = mockGitHub();
    const deps = {p: t.p, now: () => NOW, fetch: gh.fetch, token: async () => 'T', env: {AI_USAGE_GITHUB_REPO: REPO}, spawnPush: () => {}, probeClaude: noProbe,
      readCodex: async () => { throw Error('CODEX_AUTH_REQUIRED'); }};
    await statusline(JSON.stringify(slInput(12, 19)), deps);
    assert.deepEqual(await sync(deps), {claude: 'published', codex: 'no_local_observation'});
    assert.equal(readJSON(t.p.codex).error, 'CODEX_AUTH_REQUIRED');
    assert.equal(gh.remote.codex.status, 'unavailable');
  } finally { t.done(); }
});
test('push without token records a clear error and writes nothing', async () => {
  const t = tmp();
  try {
    writeJSON(t.p.claude, {record: rec(12)});
    const gh = mockGitHub();
    assert.deepEqual(await push('claude', {p: t.p, now: () => NOW, fetch: gh.fetch, token: async () => null, env: {AI_USAGE_GITHUB_REPO: REPO}}), {claude: 'GITHUB_TOKEN_MISSING'});
    assert.equal(gh.requests.length, 0);
  } finally { t.done(); }
});
test('the widget hides a value once it is 2h old (no fake freshness)', async () => {
  const gh = mockGitHub();
  await pushRecord({repo: REPO, token: 'T', service: 'claude', record: rec(12, NOW - 2 * 3600e3 - 1000), fetch: gh.fetch, now: NOW});
  const w = await executeWidget({settings: {githubRepo: REPO}, remote: gh.remote});
  assert(!w.allText.includes('12%'));
});

// ---- setup ----
test('setup: installs for all sessions, keeps other settings and an existing status line, uninstall restores', () => {
  const t = tmp();
  try {
    const file = path.join(t.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify({model: 'opus', statusLine: {type: 'command', command: 'my-line', padding: 1}}));
    assert.equal(install({p: t.p, home: t.home, repo: REPO, now: 1}).status, 'installed');
    const s = readJSON(file);
    assert.equal(s.model, 'opus'); assert.equal(s.statusLine.command, monitorCommand(t.p)); assert.equal(s.statusLine.padding, 1);
    assert.equal(readJSON(t.p.chain).command, 'my-line'); assert.equal(readJSON(t.p.config).repo, REPO);
    assert(fs.existsSync(file + '.ai-usage-backup-1'));
    install({p: t.p, home: t.home, now: 2});
    assert.equal(readJSON(t.p.chain).command, 'my-line', 're-running setup does not chain to itself');
    assert.equal(uninstall({p: t.p, home: t.home}).status, 'uninstalled');
    assert.equal(readJSON(file).statusLine.command, 'my-line');
  } finally { t.done(); }
});
test('setup refuses to overwrite an unreadable settings file', () => {
  const t = tmp();
  try {
    const file = path.join(t.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, '{broken');
    assert.equal(install({p: t.p, home: t.home}).status, 'settings_unreadable');
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  } finally { t.done(); }
});
test('token: env first; Windows DPAPI file decrypted only via PowerShell of the same user', async () => {
  const t = tmp();
  try {
    assert.equal(await githubToken(t.p, {env: {AI_USAGE_GITHUB_TOKEN: 'E'}, platform: 'linux'}), 'E');
    assert.equal(await githubToken(t.p, {env: {}, platform: 'linux'}), null);
    writeJSON(t.p.tokenFile, 'cipher');
    let call;
    const tok = await githubToken(t.p, {env: {}, platform: 'win32', run: (exe, args, opt, cb) => { call = {exe, args, opt}; cb(null, 'DECRYPTED\r\n'); }});
    assert.equal(tok, 'DECRYPTED'); assert.equal(call.exe, 'powershell.exe'); assert.equal(call.opt.env.AIUM_TOKEN_FILE, t.p.tokenFile);
    assert(!call.args.join(' ').includes(t.p.tokenFile), 'path passed via env, not argv');
  } finally { t.done(); }
});

// ---- policy guards ----
test('source code: no provider HTTP, no cookies/OAuth files; the only model request is the opt-in Claude probe', () => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url));
  const all = fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n') + fs.readFileSync(fileURLToPath(new URL('../bin/monitor.mjs', import.meta.url)), 'utf8');
  assert(!/anthropic\.com|claude\.ai|openai\.com|chatgpt\.com|cookie|\.credentials|auth\.json|\/v1\/messages|turn\/start|thread\/start/i.test(all));
  const startsClaude = fs.readdirSync(dir).filter(f => /PROBE_ARGS|'-p'/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(startsClaude, ['claude-probe.mjs']);
});

// ---- Windows launcher (static checks only: VBScript/PowerShell cannot run in this test environment) ----
test('scheduled task starts through the hidden VBS launcher, not conhost', () => {
  const ps = fs.readFileSync(fileURLToPath(new URL('../Windows/Install.ps1', import.meta.url)), 'utf8');
  assert(/-Execute 'wscript\.exe'/.test(ps) && ps.includes("'run-hidden.vbs'") && !/-Execute 'conhost/.test(ps));
  assert(/^param\(/m.test(ps) && ps.indexOf('param(') < ps.indexOf('$ErrorActionPreference'), 'param() must come first');
  const vbs = fs.readFileSync(fileURLToPath(new URL('../Windows/run-hidden.vbs', import.meta.url)), 'utf8');
  assert(vbs.includes('\r\n'), 'CRLF line endings');
  for (const line of vbs.split('\r\n').filter(l => l && !l.startsWith("'"))) assert.equal((line.match(/"/g) || []).length % 2, 0, 'balanced quotes: ' + line);
  assert(/\.Run\(Trim\(cmd\), 0, True\)/.test(vbs), 'window style 0 (hidden), wait for exit');
});

// ---- Claude probe (desktop-app users) ----
const fakeClaude = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
test('probe args are the verified ones', () => {
  assert.deepEqual(PROBE_ARGS, ['-p', 'ok', '--model', 'haiku', '--tools', 'Read', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'stream-json', '--verbose']);
});
test('rate_limit_info: unifiedWindows -> both windows; documented single field as fallback', () => {
  assert.equal(toPercent(0.24), 24); assert.equal(toPercent(1.3), 100); assert.equal(toPercent(-1), null);
  assert.deepEqual(windowsFromRateLimit({rateLimitType: 'five_hour', utilization: 0.9, resetsAt: 5, unifiedWindows: {five_hour: {utilization: 0.24, resetsAt: 1}, seven_day: {utilization: 0.46, resetsAt: 2}}}),
    {fiveHour: {percent: 24, resetsAt: 1}, weekly: {percent: 46, resetsAt: 2}});
  assert.deepEqual(windowsFromRateLimit({rateLimitType: 'five_hour', utilization: 0.3, resetsAt: 9}), {fiveHour: {percent: 30, resetsAt: 9}});
  assert.deepEqual(windowsFromRateLimit({status: 'allowed'}), {});
});
test('probe (fake CLI replaying the real output shape): reads 24% / 46%, ignores the reply text', async () => {
  const r = await probeClaude({exe: process.execPath, args: [fakeClaude, 'ok'], now: () => NOW});
  assert.deepEqual([r.fiveHour, r.weekly, r.source, r.status, r.updatedAt], [24, 46, 'claude-statusline', 'ok', new Date(NOW).toISOString()]);
  assert(!/Got it|session/i.test(JSON.stringify(r)));
});
test('probe failures are errors, never data', async () => {
  await assert.rejects(probeClaude({exe: process.execPath, args: [fakeClaude, 'none']}), /CLAUDE_NO_RATE_LIMIT_EVENT/);
  await assert.rejects(probeClaude({exe: process.execPath, args: [fakeClaude, 'hang'], timeoutMs: 300}), /CLAUDE_TIMEOUT/);
  await assert.rejects(probeClaude({exe: path.join(os.tmpdir(), 'no-such-claude-binary')}), /CLAUDE_/);
});
test('probe interval: off by default (opt-in), settable 0 or 10-1440', () => {
  const t = tmp();
  try {
    assert.equal(probeMinutes(t.p), 0, 'opt-in: no AI request unless the user enables it');
    assert.equal(saveProbeMinutes('5', t.p).status, 'invalid'); assert.equal(saveProbeMinutes('abc', t.p).status, 'invalid');
    assert.equal(saveProbeMinutes('0', t.p).status, 'saved'); assert.equal(probeMinutes(t.p), 0);
    assert.equal(saveProbeMinutes('60', t.p).status, 'saved'); assert.equal(probeMinutes(t.p), 60);
  } finally { t.done(); }
});
test('sync probes Claude every 3rd 10-minute run, skips when the status line is fresh, and publishes', async () => {
  const t = tmp();
  try {
    saveProbeMinutes('30', t.p); // enabled by the user
    const gh = mockGitHub();
    let clock = NOW, calls = 0;
    const deps = {p: t.p, now: () => clock, fetch: gh.fetch, token: async () => 'T', env: {AI_USAGE_GITHUB_REPO: REPO}, spawnPush: () => {},
      readCodex: async () => { throw Error('CODEX_TEST'); },
      probeClaude: async ({now, cwd}) => { calls++; assert.equal(cwd, t.p.root); return observation('claude', {fiveHour: {percent: 24 + calls, resetsAt: sec(NOW + 1e8)}, weekly: {percent: 46, resetsAt: sec(NOW + 2e8)}}, now()); }};
    for (let i = 0; i < 6; i++, clock += 10 * 60e3) await sync(deps);
    assert.equal(calls, 2, '60 minutes at 30-minute interval -> 2 probes');
    assert.equal(gh.remote.claude.fiveHour, 26);
    // The status line saw a fresh value: no probe needed.
    await statusline(JSON.stringify(slInput(30, 50, 99)), {...deps, now: () => clock});
    await sync(deps);
    assert.equal(calls, 2);
    saveProbeMinutes('0', t.p);
    clock += 120 * 60e3; await sync(deps);
    assert.equal(calls, 2, 'off means off');
  } finally { t.done(); }
});
test('probe failure is recorded for doctor, keeps the last real value, and retries only next interval', async () => {
  const t = tmp();
  try {
    saveProbeMinutes('30', t.p); // enabled by the user
    let clock = NOW, calls = 0;
    writeJSON(t.p.claude, {record: rec(12, NOW - 3600e3)});
    const deps = {p: t.p, now: () => clock, token: async () => null, env: {}, readCodex: async () => { throw Error('X'); }, probeClaude: async () => { calls++; throw Error('CLAUDE_TIMEOUT'); }};
    await sync(deps);
    assert.equal(readJSON(t.p.claude).probeError, 'CLAUDE_TIMEOUT'); assert.equal(readJSON(t.p.claude).record.fiveHour, 12);
    clock += 10 * 60e3; await sync(deps);
    assert.equal(calls, 1, 'no retry storm');
    const report = await doctor({...deps, fetch: null});
    assert.equal(report.claudeProbe.error, 'CLAUDE_TIMEOUT'); assert.equal(report.claudeProbe.everyMinutes, 30);
  } finally { t.done(); }
});

// ---- v0.8.1 usage alerts (simulated iPhone) ----
const iso = ms => new Date(ms).toISOString();
const widgetRec = (src, f, w, {ageMin = 2, reset5h = Date.now() + 3600e3} = {}) => ({fiveHour: f, weekly: w, reset5h: iso(reset5h), resetWeek: iso(Date.now() + 3 * 86400e3), updatedAt: iso(Date.now() - ageMin * 60e3), attemptedAt: iso(Date.now() - ageMin * 60e3), source: src, status: 'ok'});
test('alert at 85% once per window; again at 100%; weekly separately; low values never', async () => {
  const reset5h = Math.floor((Date.now() + 3600e3) / 1000) * 1000; // the provider gives a fixed reset time per window
  const rc = (f, w) => widgetRec('claude-statusline', f, w, {reset5h});
  const s1 = {codex: widgetRec('codex-app-server', 40, 12), claude: rc(86, 54)};
  const r1 = await executeWidget({stored: s1});
  assert.deepEqual(r1.notifications.map(n => n.title), ['Claude Code 5時間枠 86%']);
  assert(r1.notifications[0].body.startsWith('上限が近づいています。リセット '));
  const keep = {'/docs/AIWidgetMonitor/alerts-v081.json': r1.files.get('/docs/AIWidgetMonitor/alerts-v081.json')};
  const r2 = await executeWidget({stored: {...s1, claude: rc(90, 54)}, extraFiles: keep});
  assert.equal(r2.notifications.length, 0, 'same window, same level: no repeat');
  const r3 = await executeWidget({stored: {...s1, claude: rc(100, 86)}, extraFiles: keep});
  assert.deepEqual(r3.notifications.map(n => n.title).sort(), ['Claude Code 5時間枠 100%（上限）', 'Claude Code 週間枠 86%']);
  assert(r3.notifications.find(n => n.title.includes('上限')).body.startsWith('上限に達しました。'));
});
test('a new 5-hour window alerts again; stale, reset, manual or missing values never alert', async () => {
  const first = await executeWidget({stored: {claude: widgetRec('claude-statusline', 88, 10)}});
  const keep = {'/docs/AIWidgetMonitor/alerts-v081.json': first.files.get('/docs/AIWidgetMonitor/alerts-v081.json')};
  const next = await executeWidget({stored: {claude: widgetRec('claude-statusline', 88, 10, {reset5h: Date.now() + 5 * 3600e3})}, extraFiles: keep});
  assert.equal(next.notifications.length, 1);
  for (const stored of [
    {claude: widgetRec('claude-statusline', 95, 95, {ageMin: 121})},
    {claude: widgetRec('claude-statusline', 95, 10, {reset5h: Date.now() - 1000})},
    {claude: {...widgetRec('claude-statusline', 95, 95), source: 'manual'}},
    {claude: {...widgetRec('claude-statusline', null, null), status: 'unavailable'}},
  ]) assert.equal((await executeWidget({stored})).notifications.length, 0, JSON.stringify(stored).slice(0, 80));
});
test('pace: notification includes the estimated time to the limit from real observation history', async () => {
  const reset = Date.now() + 2 * 3600e3;
  const resetIso = iso(reset);
  const history = {claude: [
    {at: iso(Date.now() - 62 * 60e3), five: 55, reset5h: resetIso},
    {at: iso(Date.now() - 32 * 60e3), five: 70, reset5h: resetIso},
  ]};
  const r = await executeWidget({stored: {claude: widgetRec('claude-statusline', 86, 40, {reset5h: reset})}, extraFiles: {'/docs/AIWidgetMonitor/history-v081.json': history}});
  assert.equal(r.notifications.length, 1);
  assert(/このペースだと .* ごろ上限（リセット .*）/.test(r.notifications[0].body), r.notifications[0].body);
  const h = JSON.parse(r.files.get('/docs/AIWidgetMonitor/history-v081.json'));
  assert.equal(h.claude.length, 3, 'the new observation is recorded once');
});
test('notification failure (not allowed on the iPhone) never breaks the widget', async () => {
  const r = await executeWidget({stored: {claude: widgetRec('claude-statusline', 99, 99)}, notifyError: true});
  assert.equal(r.roots.length, 1); assert.equal(r.alerts.length, 0);
});

// ---- v0.8.2 reset times ----
const resetTexts = r => r.allText.filter(t => t.startsWith('リセット '));
test('reset times: 5h as clock time only (even on another day), weekly with date and time; medium/large only', async () => {
  const today = new Date(); today.setHours(23, 15, 0, 0);
  const five = today.getTime() > Date.now() ? today.getTime() : Date.now() + 30 * 60e3;
  const week = new Date(2026, 10, 30, 14, 0, 0).getTime() > Date.now() ? new Date(2026, 10, 30, 14, 0, 0).getTime() : Date.now() + 3 * 86400e3;
  const rec = (f, w, r5, rw) => ({...widgetRec('claude-statusline', f, w), reset5h: iso(r5), resetWeek: iso(rw)});
  const fmt = (ms, date) => { const d = new Date(ms); const hm = d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); return date ? (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm : hm; };
  const r = await executeWidget({family: 'medium', stored: {claude: rec(86, 54, five, week)}});
  assert.deepEqual(resetTexts(r), ['リセット 5h ' + fmt(five, false) + ' · 週 ' + fmt(week, true)]);
  assert(/^リセット 5h \d{1,2}:\d\d · 週 \d{1,2}\/\d{1,2} \d{1,2}:\d\d$/.test(resetTexts(r)[0]), resetTexts(r)[0]);
  const tomorrow = Date.now() + 26 * 3600e3;
  const r2 = await executeWidget({family: 'large', stored: {claude: rec(10, 54, tomorrow, week)}});
  assert(resetTexts(r2)[0].startsWith('リセット 5h ' + fmt(tomorrow, false) + ' · '), 'a 5h reset on another day still shows the time only');
  const small = await executeWidget({family: 'small', stored: {claude: rec(86, 54, five, week)}});
  assert.equal(resetTexts(small).length, 0);
});
test('reset times are hidden when the value is not shown (stale, already reset, missing)', async () => {
  for (const stored of [
    {claude: widgetRec('claude-statusline', 50, 50, {ageMin: 121})},
    {claude: {...widgetRec('claude-statusline', null, null), status: 'unavailable'}},
    {},
  ]) assert.equal(resetTexts(await executeWidget({family: 'medium', stored})).length, 0, JSON.stringify(stored).slice(0, 60));
  const onlyWeek = await executeWidget({family: 'medium', stored: {claude: widgetRec('claude-statusline', 50, 50, {reset5h: Date.now() - 1000})}});
  assert(resetTexts(onlyWeek)[0].startsWith('リセット 週 '), 'expired 5h reset is dropped, weekly stays');
});

test('menu: test notification (lets iOS ask for permission; widgets cannot ask)', async () => {
  const r = await executeWidget({app: true, choice: 7});
  assert.deepEqual(r.notifications.map(n => n.title), ['AI USAGE MONITOR']);
  assert(r.alerts.some(a => a.title === 'テスト通知を送りました'));
  const denied = await executeWidget({app: true, choice: 7, notifyError: true});
  assert(denied.alerts.some(a => a.title === '通知できません'));
});

// ---- v0.8.3 self-update (simulated iPhone) ----
const GH = {githubRepo: 'test/ai-usage-monitor'};
const newer = '// AI USAGE MONITOR widget v9.0.0 — test\nconst x = 1;\n';
const updateFiles = r => ({script: r.files.get('/docs/AI-Usage-v07.js'), state: JSON.parse(r.files.get('/docs/AIWidgetMonitor/update-state.json') || '{}')});
test('self-update: a newer, valid widget on main replaces this script; the old code is kept as a backup', async () => {
  const r = await executeWidget({settings: GH, remote: {schemaVersion: 1}, updateCode: newer});
  assert.equal(r.roots.length, 1, 'the widget is drawn first');
  const u = updateFiles(r);
  assert.equal(u.script, newer); assert.equal(u.state.updatedTo, '9.0.0');
  assert.equal(r.files.get('/docs/AIWidgetMonitor/backup-AI-Usage-v0.9.1.js'), '// current script');
  const q = r.requests.find(x => x.url.includes('/contents/widget/AI-Usage-v07.js'));
  assert(q.url.endsWith('?ref=main') && q.method === 'GET' && q.onRedirect() === null && q.headers.Authorization === 'Bearer TEST_ONLY_PHONE_TOKEN');
});
test('self-update never applies: same or older version, broken syntax, non-widget file, HTTP error', async () => {
  for (const [code, status] of [
    ['// AI USAGE MONITOR widget v0.8.3 — same\n', 200],
    ['// AI USAGE MONITOR widget v0.8.0 — older\n', 200],
    ['// AI USAGE MONITOR widget v9.9.9 — broken\nconst = ;', 200],
    ['console.log("not a widget")', 200],
    [newer, 404],
  ]) {
    const r = await executeWidget({settings: GH, remote: {schemaVersion: 1}, updateCode: code, updateStatus: status});
    assert.equal(updateFiles(r).script, '// current script', code.slice(0, 40));
    assert.equal(r.roots.length, 1);
  }
});
test('self-update checks at most every 6 hours, and not without a configured private repo', async () => {
  const first = await executeWidget({settings: GH, remote: {schemaVersion: 1}, updateCode: '// AI USAGE MONITOR widget v0.8.3\n'});
  const keep = {'/docs/AIWidgetMonitor/update-state.json': first.files.get('/docs/AIWidgetMonitor/update-state.json')};
  const again = await executeWidget({settings: GH, remote: {schemaVersion: 1}, updateCode: newer, extraFiles: keep});
  assert.equal(again.requests.filter(x => x.url.includes('/contents/widget/')).length, 0);
  assert.equal(updateFiles(again).script, '// current script');
  const none = await executeWidget({updateCode: newer});
  assert.equal(none.requests.length, 0);
});
test('menu "更新を確認" checks now and reports the result', async () => {
  const keep = {'/docs/AIWidgetMonitor/update-state.json': {checkedAt: new Date().toISOString()}};
  const r = await executeWidget({app: true, choice: 8, settings: GH, updateCode: newer, extraFiles: keep});
  assert.equal(updateFiles(r).script, newer, 'force ignores the 6-hour wait');
  assert(r.alerts.some(a => a.title === '更新の確認'));
});

// ---- v0.9.1 Fable weekly limit (usageScopes in the probe's rate_limit_event; Claude Code 2.1.347 or later) ----
test('Fable: usageScopes -> the single limit in "others", or the saved scope id; never a guess', () => {
  assert.equal(fableFromScopes(undefined), undefined, 'no usageScopes: nothing known');
  assert.deepEqual(fableFromScopes({others: {id1: {utilization: 0.15, resets_at: 9, at_limit: false}}}), {percent: 15, resetsAt: 9});
  assert.equal(fableFromScopes({others: {}}), null, 'plan without such a limit');
  assert.equal(fableFromScopes({others: {a: {utilization: 0.1, resets_at: 9}, b: {utilization: 0.2, resets_at: 9}}}), null, 'two limits: which is Fable is unknown');
  assert.deepEqual(fableFromScopes({others: {a: {utilization: 0.1, resets_at: 9}, b: {utilization: 0.2, resets_at: 9}}}, 'b'), {percent: 20, resetsAt: 9}, 'saved id');
  assert.equal(fableFromScopes({claimed: {usage_scope: 'x', utilization: 0.5, resets_at: 9}, others: {}}), null, 'the probe request itself counted toward it: not Fable');
  assert.equal('fable' in windowsFromRateLimit({unifiedWindows: {five_hour: {utilization: 0.11, resetsAt: 1}}}), false);
});
test('Fable: record fields are optional and backward compatible; a Fable-only change is published', () => {
  const base = {fiveHour: {percent: 10, resetsAt: sec(NOW + 3600e3)}, weekly: {percent: 20, resetsAt: sec(NOW + 86400e3)}};
  const r = observation('claude', {...base, fable: {percent: 15, resetsAt: sec(NOW + 86400e3)}}, NOW);
  assert.deepEqual([r.fableWeekly, r.fableUpdatedAt], [15, new Date(NOW).toISOString()]);
  assert(isValidRecord(r)); assert(!isValidRecord({...r, fableWeekly: 120}));
  assert.equal('fableWeekly' in observation('claude', base, NOW), false, 'no usageScopes: no Fable fields at all');
  const none = observation('claude', {...base, fable: null}, NOW);
  assert.deepEqual([none.fableWeekly, none.resetFable, none.fableUpdatedAt, none.fiveHour, none.weekly], [null, null, null, 10, 20], 'no Fable value: 5h / weekly unaffected');
  const carried = carryFable(observation('claude', base, NOW + 600e3), r);
  assert.deepEqual([carried.fableWeekly, carried.fableUpdatedAt], [15, r.fableUpdatedAt], 'carried with its own observation time');
  const moved = observation('claude', {...base, fable: {percent: 16, resetsAt: sec(NOW + 86400e3)}}, NOW + 60e3);
  assert.equal(mergeUsage({schemaVersion: 1, claude: r}, 'claude', moved, NOW + 60e3).changed, true);
});
test('Fable collector (simulated): the one-time Fable check finds the scope; later probes read it; status line keeps it', async () => {
  const t = tmp();
  try {
    const gh = mockGitHub();
    let clock = NOW; const sent = [];
    const deps = {p: t.p, now: () => clock, fetch: gh.fetch, token: async () => 'T', env: {AI_USAGE_GITHUB_REPO: REPO}, spawnPush: () => {},
      readCodex: async () => { throw Error('CODEX_TEST'); },
      probeClaude: async o => { const m = o.args === FABLE_CALIBRATION_ARGS ? 'fablecal' : 'twoscopes'; sent.push(m); return probeClaude({...o, exe: process.execPath, args: [fakeClaude, m]}); }};
    await sync(deps);
    assert.deepEqual(sent, [], 'probe is off by default: no request, no Fable value');
    saveProbeMinutes('30', t.p); // enabled by the user
    await sync(deps);
    assert.deepEqual(sent, ['twoscopes', 'fablecal'], 'two limits: Fable is asked once which one is its own');
    assert.deepEqual([gh.remote.claude.fableWeekly, gh.remote.claude.fableReason, gh.remote.claude.fiveHour], [15, 'ok', 24]);
    clock += 20 * 60e3;
    await statusline(JSON.stringify(slInput(30, 50, 77)), deps);
    assert.deepEqual([readJSON(t.p.claude).record.fiveHour, readJSON(t.p.claude).record.fableWeekly, readJSON(t.p.claude).record.fableUpdatedAt], [30, 15, new Date(NOW).toISOString()]);
    clock += 20 * 60e3; await sync(deps);
    assert.deepEqual(sent.slice(2), ['twoscopes'], 'saved id: no second Fable request');
    assert(/Fable weekly 15% observed 0 min ago \(ok\)/.test((await doctor({...deps, fetch: null})).local.claude));
  } finally { t.done(); }
});
test('Fable collector (simulated): no Fable limit, failed check and old Claude Code are recorded; retries are limited', async () => {
  for (const [haiku, fable, reason, retry] of [['fable', 'nofable', 'no_limit', 7], ['fable', 'fail', 'calibration_failed', 1], ['ok', null, 'no_scopes', 0], ['nofable', null, 'no_limit', 0]]) {
    const t = tmp();
    try {
      let clock = NOW; const sent = [];
      const deps = {p: t.p, now: () => clock, token: async () => null, env: {}, readCodex: async () => { throw Error('X'); },
        probeClaude: async o => { const m = o.args === FABLE_CALIBRATION_ARGS ? fable : haiku; sent.push(m); if (m === 'fail') throw Error('CLAUDE_TIMEOUT'); return probeClaude({...o, exe: process.execPath, args: [fakeClaude, m]}); }};
      saveProbeMinutes('30', t.p);
      await sync(deps);
      const r = readJSON(t.p.claude).record;
      assert.deepEqual([r.fableWeekly ?? null, r.fableReason, r.fiveHour, r.weekly], [null, reason, 24, 46], haiku + '/' + fable + ': 5h and weekly unaffected');
      const first = sent.length;
      assert.equal(first, fable ? 2 : 1, 'no Fable request without scopes');
      clock += 30 * 60e3; await sync(deps);
      assert.equal(sent.length, first + 1, 'no second Fable request right away');
      if (retry) { // the fake CLI's reset times follow the real clock, so the saved check time is moved back instead
        const setAt = ms => { const c = readJSON(t.p.config); c.fableCalibration.at = ms; writeJSON(t.p.config, c); };
        clock += 30 * 60e3; setAt(clock - retry * 86400e3 + 60e3); await sync(deps);
        assert.equal(sent.length, first + 2, 'not yet: one minute short of ' + retry + ' day(s)');
        clock += 30 * 60e3; setAt(clock - retry * 86400e3 - 60e3); await sync(deps);
        assert.equal(sent.length, first + 4, 'retried after ' + retry + ' day(s)');
      }
    } finally { t.done(); }
  }
});
const textsOf = n => { const out = []; const walk = x => { if (x?.type === 'text') out.push(x.text); (x?.children || []).forEach(walk); }; walk(n); return out; };
const sectionOf = (r, name) => r.roots[0].children.find(c => c?.type === 'stack' && c.direction === 'vertical' && textsOf(c)[0] === name);
const fableRec = ({pct = 15, ageMin = 2, resetMs = Date.now() + 3 * 86400e3} = {}) => ({...widgetRec('claude-statusline', 30, 54), fableWeekly: pct, resetFable: iso(resetMs), fableUpdatedAt: iso(Date.now() - ageMin * 60e3)});
const withFable = opts => ({codex: widgetRec('codex-app-server', 40, 12), claude: fableRec(opts)});
test('Fable widget: Claude Code shows 5時間 / 週間 / Fable (medium, large); small unchanged; "--" without a value', async () => {
  for (const family of ['medium', 'large']) {
    const r = await executeWidget({family, settings: GH, remote: {schemaVersion: 1, ...withFable()}, stored: withFable()});
    assert.deepEqual(textsOf(sectionOf(r, 'Claude Code')).slice(-6), ['5時間', '30%', '週間', '54%', 'Fable', '15%'], family);
    assert(!textsOf(sectionOf(r, 'Codex')).includes('Fable'));
    const plain = {codex: widgetRec('codex-app-server', 40, 12), claude: widgetRec('claude-statusline', 30, 54)};
    const none = await executeWidget({family, settings: GH, remote: {schemaVersion: 1, ...plain}, stored: plain});
    assert.deepEqual(textsOf(sectionOf(none, 'Claude Code')).slice(-6), ['5時間', '30%', '週間', '54%', 'Fable', '--'], family + ': no Fable data -> "--", the rest shown');
    assert.equal(none.settings.lastError, '');
  }
  const small = await executeWidget({family: 'small', settings: GH, remote: {schemaVersion: 1, ...withFable()}, stored: withFable()});
  assert(!small.allText.includes('Fable'), 'small has no room');
});
test('Fable widget: over 2 hours or past its reset shows "--"; reset time added only when it differs from the weekly one', async () => {
  const fable = async opts => textsOf(sectionOf(await executeWidget({settings: GH, remote: {schemaVersion: 1, ...withFable(opts)}, stored: withFable(opts)}), 'Claude Code'));
  assert.equal((await fable({ageMin: 119})).at(-1), '15%');
  assert.equal((await fable({ageMin: 121})).at(-1), '--');
  assert.equal((await fable({resetMs: Date.now() - 1000})).at(-1), '--');
  assert(!(await fable()).some(t => t.includes('Fable ')), 'same reset as weekly: not repeated');
  const d = new Date(Date.now() + 5 * 86400e3); d.setSeconds(0, 0);
  const differs = (await fable({resetMs: d.getTime()})).find(t => t.startsWith('リセット '));
  assert(differs.endsWith(' · Fable ' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0')), differs);
});
test('Fable widget: no effect on status text, notifications or pace; old widgets accept the payload', async () => {
  const stored = withFable({pct: 99, ageMin: 300});
  const r = await executeWidget({family: 'large', settings: GH, remote: {schemaVersion: 1, ...stored}, stored});
  assert.equal(r.roots[0].children[0].children.filter(c => c.type === 'text').map(c => c.text)[1], '自動同期', 'a stale Fable value does not change the status');
  assert.equal(r.notifications.length, 0, 'Fable at 99% does not notify');
  const old = await executeWidget({source: APPROVED_SOURCE, settings: GH, remote: {schemaVersion: 1, ...withFable()}, stored: {}});
  assert.equal(old.settings.lastError, '', 'approved v0.7.1 widget accepts records with Fable fields');
  assert(old.allText.includes('54%'));
});
test('Fable widget: menu 表示するAIを選ぶ toggles the Fable row (and Muse); off draws exactly like before', async () => {
  const r = await executeWidget({app: true, choices: [10, 1, 2]}); // open, Fable off, save
  const saved = JSON.parse(r.files.get('/docs/AIWidgetMonitor/connection-v05.json'));
  assert.deepEqual([saved.showFable, saved.showMuse], [false, false]);
  assert(r.alerts.some(a => String(a.message).includes('Claude Code の Fable 枠: 非表示')));
  const cancel = await executeWidget({app: true, choices: [10, 0, 1, -1], settings: {showMuse: true}});
  assert.equal(JSON.parse(cancel.files.get('/docs/AIWidgetMonitor/connection-v05.json')).showMuse, true, 'cancel keeps the old setting');
  for (const family of ['medium', 'large']) {
    const stored = withFable();
    const off = await executeWidget({family, settings: {...GH, showFable: false}, remote: {schemaVersion: 1, ...stored}, stored});
    const plain = {codex: stored.codex, claude: widgetRec('claude-statusline', 30, 54)};
    const before = await executeWidget({family, settings: {...GH, showFable: false}, remote: {schemaVersion: 1, ...plain}, stored: plain});
    assert(!off.allText.includes('Fable'));
    assert.equal(drawing(off).replace(/"text":"更新 [^"]*"/g, ''), drawing(before).replace(/"text":"更新 [^"]*"/g, ''), family + ': off = v0.9.0 drawing');
  }
  const status = await executeWidget({app: true, choice: 5, stored: withFable()});
  assert(status.alerts.some(a => String(a.message).includes('Claude Code Fable枠: 表示 / 週間 15%')));
});
test('Fable widget layout: the Fable row tightens spacing (medium five / six rows, large with Muse); large without Muse keeps the approved spacing', async () => {
  const spacing = r => ({pad: r.roots[0].padding, spacers: r.roots[0].children.filter(c => c.type === 'spacer').map(c => c.value ?? 'flex')});
  const stored = withFable(), muse = {...widgetRec('muse-self-report', null, 3), source: 'github'};
  const m5 = await executeWidget({family: 'medium', settings: GH, remote: {schemaVersion: 1, ...stored}, stored});
  assert.deepEqual(spacing(m5), {pad: [9, 15, 7, 15], spacers: [4, 6, 'flex']});
  assert(!m5.allText.includes('使用率  緑 → 黄 → 赤') && m5.allText.some(t => /^自動同期 · 更新 /.test(t)), 'medium: footer moves to the header');
  const m6 = await executeWidget({family: 'medium', settings: {...GH, showMuse: true}, remote: {schemaVersion: 1, ...stored}, stored: {...stored, muse}});
  assert.deepEqual(spacing(m6), {pad: [8, 15, 6, 15], spacers: [2, 3, 3, 'flex']});
  const l2 = await executeWidget({family: 'large', settings: GH, remote: {schemaVersion: 1, ...stored}, stored});
  assert.deepEqual(spacing(l2), {pad: [19, 19, 17, 19], spacers: [22, 21, 'flex']});
  assert(l2.allText.includes('使用率  緑 → 黄 → 赤'));
  const l3 = await executeWidget({family: 'large', settings: {...GH, showMuse: true}, remote: {schemaVersion: 1, ...stored}, stored: {...stored, muse}});
  assert.deepEqual(spacing(l3), {pad: [19, 19, 17, 19], spacers: [14, 14, 14, 'flex']});
});
