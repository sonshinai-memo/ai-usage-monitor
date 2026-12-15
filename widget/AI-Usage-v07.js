// AI USAGE MONITOR widget v0.9.1 — approved v0.7.1 drawing + reset times next to each service name (medium/large); usage alerts and pace; Fable weekly limit in Claude Code (edit this file directly)
// Shared by collectors and the generated single-file Scriptable widget.
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const AUTO_SOURCES = ['codex-app-server', 'claude-statusline'];
const RECORD_STATUSES = ['ok', 'partial', 'unavailable', 'auth_required', 'network_error', 'protocol_error', 'policy_blocked'];
function percent(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}
function isoDate(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  if (typeof v === 'number' && (!Number.isFinite(v) || v <= 0)) return null;
  if (typeof v === 'string' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v)) return null;
  if (typeof v === 'string') {
    const y=Number(v.slice(0,4)),m=Number(v.slice(5,7)),day=Number(v.slice(8,10));
    if(m<1||m>12||day<1||day>new Date(Date.UTC(y,m,0)).getUTCDate())return null;
  }
  const d = new Date(typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
function emptyRecord(source = 'unknown', status = 'unavailable') {
  return {fiveHour:null, weekly:null, reset5h:null, resetWeek:null, updatedAt:null, attemptedAt:null, source, status};
}
function sanitizeRecord(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_RECORD');
  const r = emptyRecord();
  r.source = [...AUTO_SOURCES, 'manual', 'import', 'github', 'remote', 'unknown'].includes(input.source) ? input.source : 'unknown';
  for (const k of ['fiveHour', 'weekly']) {
    if (input[k] != null && percent(input[k]) === null) throw Error('INVALID_PERCENT');
    r[k] = percent(input[k]);
  }
  for (const k of ['reset5h', 'resetWeek', 'updatedAt', 'attemptedAt']) {
    if (input[k] != null && !isoDate(input[k])) throw Error('INVALID_TIME');
    r[k] = isoDate(input[k]);
  }
  if(input.status != null && !RECORD_STATUSES.includes(input.status))throw Error('INVALID_STATUS');
  r.status = RECORD_STATUSES.includes(input.status) ? input.status : (r.fiveHour !== null && r.weekly !== null ? 'ok' : r.fiveHour !== null || r.weekly !== null ? 'partial' : 'unavailable');
  // v0.9.1: Claude Code's Fable weekly limit (optional; a bad value only drops Fable, never the record).
  if ('fableWeekly' in input || 'fableUpdatedAt' in input) {
    r.fableWeekly = percent(input.fableWeekly); r.resetFable = isoDate(input.resetFable); r.fableUpdatedAt = isoDate(input.fableUpdatedAt);
  }
  return r;
}
function windowState(record, key, now = Date.now()) {
  const r = record || {}, resetKey = key === 'fiveHour' ? 'reset5h' : 'resetWeek';
  const v = percent(r[key]), at = isoDate(r.updatedAt), reset = isoDate(r[resetKey]);
  const state = reason => ({value:null, reason});
  if (RECORD_STATUSES.includes(r.status) && !['ok', 'partial'].includes(r.status)) return state(r.status);
  if (v === null || !at) return state('unavailable');
  if(![...AUTO_SOURCES,'manual','import','github','remote'].includes(r.source))return state('unavailable');
  const ms = Date.parse(at);
  if (ms > now + CLOCK_SKEW_MS) return state('clock_skew');
  if (now - ms >= MAX_AGE_MS) return state('stale');
  if (r.source !== 'manual' && !reset) return state('missing_reset');
  if (reset && Date.parse(reset) <= now) return state('reset');
  return {value:v, reason:r.source === 'manual' ? 'manual' : 'ok'};
}
function sanitizePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error('INVALID_PAYLOAD');
  if (payload.schemaVersion != null && payload.schemaVersion !== 1) throw Error('SCHEMA_VERSION');
  const out = {};
  for (const name of ['codex', 'claude']) if (payload[name] != null) out[name] = sanitizeRecord(payload[name]);
  if (!Object.keys(out).length) throw Error('EMPTY_PAYLOAD');
  return out;
}
function mergeRecord(previous, incoming, now = Date.now()) {
  const next = sanitizeRecord(incoming);
  let old;
  try { old = sanitizeRecord(previous); } catch { return next; }
  const oldAuto = AUTO_SOURCES.includes(old.source) || ['github','remote'].includes(old.source);
  const nextAuto = AUTO_SOURCES.includes(next.source) || ['github','remote'].includes(next.source);
  if (oldAuto && !nextAuto) return old;
  const oldEvent = Date.parse(old.attemptedAt || old.updatedAt || '') || 0;
  const nextEvent = Date.parse(next.attemptedAt || next.updatedAt || '') || 0;
  if (nextEvent > now + CLOCK_SKEW_MS || nextEvent < oldEvent) return old;
  return next;
}
function failureRecord(previous, status, source, now = Date.now()) {
  let r;
  try { r = sanitizeRecord(previous); } catch { r = emptyRecord(source); }
  return {...r, source, status:RECORD_STATUSES.includes(status) ? status : 'protocol_error', attemptedAt:new Date(now).toISOString()};
}

const allowed = percent;
function normalizeCodex(response, {now = Date.now(), limitId = 'codex'} = {}) {
  const obj = response?.result ?? response;
  let rate;
  if (obj?.rateLimitsByLimitId && Object.keys(obj.rateLimitsByLimitId).length) {
    rate = obj.rateLimitsByLimitId[limitId];
    if (!rate) throw Error('CODEX_BUCKET_UNAVAILABLE');
  } else {
    rate = obj?.rateLimits;
    if (rate?.limitId && rate.limitId !== limitId) throw Error('CODEX_BUCKET_UNAVAILABLE');
  }
  if (!rate) throw Error('CODEX_BUCKET_UNAVAILABLE');
  const out = {...emptyRecord('codex-app-server'), updatedAt:new Date(now).toISOString(), attemptedAt:new Date(now).toISOString()};
  const found = new Set();
  for (const w of [rate.primary, rate.secondary]) {
    const key = w?.windowDurationMins === 300 ? 'fiveHour' : w?.windowDurationMins === 10080 ? 'weekly' : null;
    if (!key) continue;
    if (found.has(key)) throw Error('CODEX_AMBIGUOUS_WINDOW');
    found.add(key);
    const resetKey = key === 'fiveHour' ? 'reset5h' : 'resetWeek';
    out[key] = percent(w.usedPercent);
    out[resetKey] = isoDate(w.resetsAt);
    if (out[key] === null || !out[resetKey] || Date.parse(out[resetKey]) <= now) {out[key] = null; out[resetKey] = null;}
  }
  out.status = out.fiveHour !== null && out.weekly !== null ? 'ok' : out.fiveHour !== null || out.weekly !== null ? 'partial' : 'unavailable';
  if (out.status === 'unavailable') throw Error('CODEX_WINDOWS_UNAVAILABLE');
  return out;
}
function normalizeClaude(data, {now = Date.now(), observedAt = now} = {}) {
  const rl = data?.rate_limits;
  if (!rl || typeof rl !== 'object') throw Error('CLAUDE_WINDOWS_UNAVAILABLE');
  const at = isoDate(observedAt);
  if (!at || Date.parse(at) > now + 300000) throw Error('INVALID_OBSERVATION_TIME');
  const out = {...emptyRecord('claude-statusline'), updatedAt:at, attemptedAt:at};
  for (const [input, key, resetKey] of [['five_hour','fiveHour','reset5h'],['seven_day','weekly','resetWeek']]) {
    const w = rl[input];
    out[key] = percent(w?.used_percentage);
    out[resetKey] = isoDate(w?.resets_at);
    if (out[key] === null || !out[resetKey] || Date.parse(out[resetKey]) <= now) {out[key] = null; out[resetKey] = null;}
  }
  out.status = out.fiveHour !== null && out.weekly !== null ? 'ok' : out.fiveHour !== null || out.weekly !== null ? 'partial' : 'unavailable';
  if (out.status === 'unavailable') throw Error('CLAUDE_WINDOWS_UNAVAILABLE');
  return out;
}

// Controller only. core/usage.mjs and renderer-and-menu.js.txt are bundled at build time.
const FM = FileManager.local();
const ROOT = FM.joinPath(FM.documentsDirectory(), 'AIWidgetMonitor');
try {if (!FM.fileExists(ROOT)) FM.createDirectory(ROOT, true);} catch {}
const DATA_PATH = FM.joinPath(ROOT,'usage.json');
const SETTINGS_PATH = FM.joinPath(ROOT,'connection-v05.json');
const MANUAL_PATH = FM.joinPath(ROOT,'manual-v071.json');
const TOKEN_KEY = 'AI_Usage_Readonly_GitHub_Token';
const DEFAULTS = {codex:emptyRecord(),claude:emptyRecord(),muse:emptyRecord()};
function loadJson(file,fallback){for(const candidate of [file,file+'.bak']){try{if(FM.fileExists(candidate))return JSON.parse(FM.readString(candidate));}catch{}}return fallback;}
function saveJson(file,value){
  const temp=file+'.tmp',backup=file+'.bak';
  try{
    FM.writeString(temp,JSON.stringify(value,null,2));
    if(FM.fileExists(file)){if(FM.fileExists(backup))FM.remove(backup);FM.move(file,backup);}
    FM.move(temp,file);
    if(FM.fileExists(backup))FM.remove(backup);
    return true;
  }catch{
    try{if(!FM.fileExists(file)&&FM.fileExists(backup))FM.move(backup,file);}catch{}
    return false;
  }
}
function isoNow(){return new Date().toISOString();}
const oldSettings = loadJson(SETTINGS_PATH,{});
let settings = {url:typeof oldSettings.url==='string'?oldSettings.url:'',githubRepo:typeof oldSettings.githubRepo==='string'?oldSettings.githubRepo:'',lastAttempt:isoDate(oldSettings.lastAttempt),lastSuccess:isoDate(oldSettings.lastSuccess),lastError:oldSettings.lastError?'PREVIOUS_SYNC_FAILED':'',showMuse:oldSettings.showMuse===true,showFable:oldSettings.showFable!==false};
let stored = {schemaVersion:1};
const diskData = loadJson(DATA_PATH,{});
for(const key of ['codex','claude','muse']){try{stored[key]=sanitizeRecord(diskData[key]);}catch{stored[key]=emptyRecord();}}
let manualRecords = loadJson(MANUAL_PATH,{});
function mergeService(key, update, source){
  if(!['codex','claude'].includes(key))throw Error('INVALID_SERVICE');
  const incoming=sanitizeRecord({...update,source});
  if(source==='manual'){
    manualRecords[key]=incoming;saveJson(MANUAL_PATH,manualRecords);
    if(!AUTO_SOURCES.includes(stored[key]?.source)&&!['github','remote'].includes(stored[key]?.source))stored[key]=incoming;
  }else stored[key]=mergeRecord(stored[key],incoming);
  return true;
}
function normalizePayload(payload,transport){
  if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Error('INVALID_PAYLOAD');
  if(payload.codex||payload.claude){
    const out=sanitizePayload(payload);
    for(const key of Object.keys(out)){
      // Old v0.7 payloads lacked source. A trusted configured endpoint supplies observations,
      // but a clipboard import never becomes automatic just because its JSON says so.
      if(transport==='import')out[key].source='import';
      else if(out[key].source==='unknown')out[key].source=transport;
    }
    return out;
  }
  const observed=isoDate(payload.collectedAt||payload.updatedAt);
  if(!observed)throw Error('OBSERVATION_TIME_REQUIRED');
  const at=Date.parse(observed);
  if(payload.rate_limits)return {claude:{...normalizeClaude(payload,{observedAt:at}),source:'import'}};
  return {codex:{...normalizeCodex(payload,{now:at}),source:'import'}};
}
function importPayload(payload,transport){
  const updates=normalizePayload(payload,transport), next={...stored};
  for(const [key,r] of Object.entries(updates))next[key]=mergeRecord(stored[key],r);
  if(!saveJson(DATA_PATH,next))throw Error('STORAGE_ERROR');
  stored=next;return Object.keys(updates).length;
}
function failSync(code){settings.lastError=code;saveJson(SETTINGS_PATH,settings);return {ok:false,message:code==='AUTH_REQUIRED'?'GitHub認証を更新してください':'同期できません。通信・設定・JSON形式を確認してください。'};}
function validHttps(url){return /^https:\/\/[^\s/@?#:]+(?::443)?(?:\/[^\s]*)?$/i.test(url);}
async function fetchFromUserEndpoint(){
  if(!validHttps(settings.url))return failSync('INVALID_URL');
  settings.lastAttempt=isoNow();
  try{
    const req=new Request(settings.url);req.method='GET';req.timeoutInterval=9;
    req.headers={Accept:'application/json','Cache-Control':'no-cache'};
    req.onRedirect=()=>null;
    const body=await req.loadJSON();
    if(req.response?.statusCode!==200)return failSync('HTTP_ERROR');
    const count=importPayload(body,'remote');
    settings.lastSuccess=isoNow();settings.lastError='';saveJson(SETTINGS_PATH,settings);
    return {ok:true,message:count+'サービスの観測データを同期しました'};
  }catch{return failSync('SYNC_ERROR');}
}
async function fetchFromGitHub(){
  if(!/^[A-Za-z0-9_.-]+\/ai-usage-monitor$/.test(settings.githubRepo||''))return failSync('INVALID_REPOSITORY');
  settings.lastAttempt=isoNow();
  let req;
  try{
    if(!Keychain.contains(TOKEN_KEY))return failSync('AUTH_REQUIRED');
    const token=Keychain.get(TOKEN_KEY);
    if(!token)return failSync('AUTH_REQUIRED');
    req=new Request('https://api.github.com/repos/'+settings.githubRepo+'/contents/data/usage.json?ref=main');
    req.method='GET';req.timeoutInterval=9;req.onRedirect=()=>null;
    req.headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28','User-Agent':'AIUsageMonitor-Scriptable','Cache-Control':'no-cache'};
    const body=await req.loadJSON();
    const code=req.response?.statusCode;
    if(code===401||code===403)return failSync('AUTH_REQUIRED');
    if(code!==200)return failSync('HTTP_ERROR');
    if(body.encoding!=='base64'||typeof body.content!=='string'||body.content.length>100000)throw Error('INVALID_PAYLOAD');
    const count=importPayload(JSON.parse(Data.fromBase64String(body.content.replace(/\s/g,'')).toRawString()),'github');
    if(settings.showMuse){try{await fetchMuseFromGitHub();}catch{}}
    settings.lastSuccess=isoNow();settings.lastError='';saveJson(SETTINGS_PATH,settings);
    return {ok:true,message:count+'サービスの観測データを同期しました'};
  }catch{return failSync([401,403].includes(req?.response?.statusCode)?'AUTH_REQUIRED':'SYNC_ERROR');}
}
// Muse (optional): your own Muse self-reports weekly % + reset to data/muse-usage.json hourly.
// Missing/stale (>2h) shows '--' via windowState and never blocks Codex/Claude Code.
async function fetchMuseFromGitHub(){
  const req=new Request('https://api.github.com/repos/'+settings.githubRepo+'/contents/data/muse-usage.json?ref=main');
  req.method='GET';req.timeoutInterval=9;req.onRedirect=()=>null;
  req.headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+Keychain.get(TOKEN_KEY),'X-GitHub-Api-Version':'2022-11-28','User-Agent':'AIUsageMonitor-Scriptable','Cache-Control':'no-cache'};
  const body=await req.loadJSON();
  if(req.response?.statusCode!==200||body.encoding!=='base64'||typeof body.content!=='string'||body.content.length>100000)return;
  const d=JSON.parse(Data.fromBase64String(body.content.replace(/\s/g,'')).toRawString());
  const rec=sanitizeRecord({weekly:percent(d.weeklyPercent),resetWeek:isoDate(d.weeklyResetAt),updatedAt:isoDate(d.updatedAt),attemptedAt:isoDate(d.updatedAt),source:'github'});
  stored.muse=mergeRecord(stored.muse,rec);saveJson(DATA_PATH,stored);
}
async function fetchActiveSource(){
  if(settings.githubRepo)return fetchFromGitHub();
  if(settings.url)return fetchFromUserEndpoint();
  return {ok:false,message:'同期元を設定してください'};
}

// ---- v0.8.3: self-update from the user's own private repository (main) ----
const WIDGET_VERSION = '0.9.1';
const UPDATE_STATE_PATH = FM.joinPath(ROOT,'update-state.json');
const UPDATE_CHECK_HOURS = 6;
function versionNumber(v){return String(v).split('.').slice(0,3).map(n=>parseInt(n,10)||0).reduce((a,n)=>a*1000+n,0);}
/**
 * Replace this script with widget/AI-Usage-v07.js from main of the configured private repository when that
 * file is a newer version. Read-only GitHub request with the existing Keychain token; the new code is only
 * syntax-checked (never executed here) and the current code is kept as a backup in AIWidgetMonitor/.
 */
async function selfUpdate({force=false}={}){
  const st=loadJson(UPDATE_STATE_PATH,{});
  if(!force&&st.checkedAt&&Date.now()-Date.parse(st.checkedAt)<UPDATE_CHECK_HOURS*3600e3)return {status:'skipped'};
  if(!/^[A-Za-z0-9_.-]+\/ai-usage-monitor$/.test(settings.githubRepo||'')||!Keychain.contains(TOKEN_KEY))return {status:'no_source'};
  st.checkedAt=isoNow();saveJson(UPDATE_STATE_PATH,st);
  try{
    const req=new Request('https://api.github.com/repos/'+settings.githubRepo+'/contents/widget/AI-Usage-v07.js?ref=main');
    req.method='GET';req.timeoutInterval=12;req.onRedirect=()=>null;
    req.headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+Keychain.get(TOKEN_KEY),'X-GitHub-Api-Version':'2022-11-28','User-Agent':'AIUsageMonitor-Scriptable','Cache-Control':'no-cache'};
    const body=await req.loadJSON();
    if(req.response?.statusCode!==200)return {status:'http_'+(req.response?.statusCode||0)};
    if(body?.encoding!=='base64'||typeof body.content!=='string'||body.content.length>600000)return {status:'invalid'};
    const code=Data.fromBase64String(body.content.replace(/\s/g,'')).toRawString();
    const m=/^\/\/ AI USAGE MONITOR widget v(\d+\.\d+\.\d+)\b/.exec(code);
    if(!m)return {status:'invalid'};
    if(versionNumber(m[1])<=versionNumber(WIDGET_VERSION))return {status:'latest',version:WIDGET_VERSION};
    new (Object.getPrototypeOf(async function(){}).constructor)(code); // syntax check only; throws on a broken file
    const path=module.filename;
    const fm=path.includes('/Mobile Documents/')?FileManager.iCloud():FileManager.local();
    try{if(fm.isFileStoredIniCloud&&fm.isFileStoredIniCloud(path))await fm.downloadFileFromiCloud(path);}catch(e){}
    FM.writeString(FM.joinPath(ROOT,'backup-AI-Usage-v'+WIDGET_VERSION+'.js'),fm.readString(path));
    fm.writeString(path,code);
    st.updatedTo=m[1];st.updatedAt=isoNow();saveJson(UPDATE_STATE_PATH,st);
    return {status:'updated',version:m[1]};
  }catch(e){return {status:'error'};}
}

// ---- v0.8.1: usage alerts and pace (no change to the approved widget drawing) ----
const HISTORY_PATH = FM.joinPath(ROOT,'history-v081.json');
const ALERTS_PATH = FM.joinPath(ROOT,'alerts-v081.json');
const SERVICE_NAME = {codex:'Codex', claude:'Claude Code'};
const ALERT_LEVELS = [85, 100]; // 85% = the red gauge threshold of the approved design
function clockText(ms){const d=new Date(ms);return `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;}
// Keep the real automatic observations (one point per observation time), for the pace estimate.
function recordHistory(){
  const h=loadJson(HISTORY_PATH,{});
  for(const key of ['codex','claude']){
    const r=stored[key]; const at=isoDate(r?.updatedAt);
    if(!r||!at||!AUTO_SOURCES.concat(['github','remote']).includes(r.source)||percent(r.fiveHour)===null)continue;
    const list=Array.isArray(h[key])?h[key]:[];
    if(!list.some(p=>p.at===at))list.push({at,five:r.fiveHour,reset5h:isoDate(r.reset5h)});
    h[key]=list.filter(p=>Date.now()-Date.parse(p.at)<6*3600e3).slice(-60);
  }
  saveJson(HISTORY_PATH,h);return h;
}
/** Linear pace of the 5-hour window from points of the same window in the last 2 hours. null when unknown. */
function paceEstimate(key,h,now=Date.now()){
  const r=stored[key]; const v=windowState(r,'fiveHour',now).value; const reset=isoDate(r?.reset5h);
  if(v===null||!reset)return null;
  const pts=(h[key]||[]).filter(p=>p.reset5h===reset&&now-Date.parse(p.at)<=2*3600e3).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  if(pts.length<2)return null;
  const a=pts[0],b=pts[pts.length-1],dt=Date.parse(b.at)-Date.parse(a.at);
  if(dt<20*60e3)return null;
  const rate=(b.five-a.five)/dt;
  if(!(rate>0))return {reachesLimit:false,text:'直近では増えていません'};
  const eta=Date.parse(b.at)+(100-b.five)/rate;
  return eta<Date.parse(reset)?{reachesLimit:true,eta,text:'このペースだと '+clockText(eta)+' ごろ上限（リセット '+clockText(Date.parse(reset))+'）'}:{reachesLimit:false,text:'このペースならリセット（'+clockText(Date.parse(reset))+'）まで上限に届かない見込み'};
}
/** Local notification once per service, window, level and reset time. Never throws. */
async function usageAlerts(){
  try{
    const h=recordHistory(); const sent=loadJson(ALERTS_PATH,{}); const keys=Array.isArray(sent.keys)?sent.keys:[];
    for(const key of ['codex','claude']){
      for(const [win,resetKey,label] of [['fiveHour','reset5h','5時間枠'],['weekly','resetWeek','週間枠']]){
        const v=windowState(stored[key],win).value; const reset=isoDate(stored[key]?.[resetKey]);
        if(v===null||!reset||!AUTO_SOURCES.concat(['github','remote']).includes(stored[key]?.source))continue;
        const level=[...ALERT_LEVELS].reverse().find(l=>v>=l); if(!level)continue;
        const id=[key,win,level,reset].join(':'); if(keys.includes(id))continue;
        keys.push(id);
        const pace=win==='fiveHour'&&level<100?paceEstimate(key,h):null;
        const n=new Notification();
        n.title=SERVICE_NAME[key]+' '+label+' '+Math.round(v)+'%'+(level>=100?'（上限）':'');
        n.body=(level>=100?'上限に達しました。':'上限が近づいています。')+'リセット '+clockText(Date.parse(reset))+(pace?'\n'+pace.text:'');
        n.threadIdentifier='ai-usage-monitor';
        n.openURL='scriptable:///run?scriptName='+encodeURIComponent(Script.name());
        try{await n.schedule();}catch(e){}
      }
    }
    saveJson(ALERTS_PATH,{keys:keys.slice(-200)});
  }catch(e){}
}

/** v0.9.1: Fable weekly limit of a Claude Code record, judged like any other window (2h age, reset, status). */
function fableValue(rec){
  if(!rec?.fableUpdatedAt)return null;
  return windowState({...rec,weekly:rec.fableWeekly,resetWeek:rec.resetFable,updatedAt:rec.fableUpdatedAt},'weekly').value;
}
const isWidget = config.runsInWidget===true;
if (isWidget) {
  // This request is optional and reads only sanitized percentages. NO credentials.
  if (settings.githubRepo || settings.url) await fetchActiveSource();
  await usageAlerts();
  const family=config.widgetFamily || 'medium';
  const small=family==='small', large=family==='large' || family==='extraLarge';
  const BG=new Color('#242424'), WHITE=new Color('#F4F5F5'), MUTED=new Color('#AAAAAA'), TRACK=new Color('#3C3D40');
  const GREEN='#68B995', YELLOW='#E5B657', RED='#EA7876';
  const screen=Device.screenSize().width;
  const barW=small?58:Math.min(191,Math.max(123,Math.floor(screen*0.43)));
  const labelW=small?20:39, valueW=small?30:40, padX=small?11:(large?19:15);
  // v0.9.1: Claude Code gets a third row for Fable's own weekly limit (medium/large; '--' until the PC reports a value).
  // Off in the menu (表示するAIを選ぶ), the widget draws exactly as v0.9.0. With the row, the content is taller, so
  // spacing is tightened (sizes checked with a 364pt-wide mock: medium 170pt, large 382pt; Japanese lines ~1.7x the font).
  const withFable=!small&&settings.showFable, withMuse=!small&&settings.showMuse;
  const rows=4+(withFable?1:0)+(withMuse?1:0);
  const LAY=!withFable?null:large?(withMuse?{padT:19,padB:17,head:14,gap:14,sec:6,name:16,lab:10,val:11,reset:10}:null)
    :rows>=6?{padT:8,padB:6,head:2,gap:3,sec:1,name:11,lab:8.5,val:10,reset:8}:{padT:9,padB:7,head:4,gap:6,sec:2,name:12,lab:10,val:11,reset:8.5};
  const compactMedium=!!LAY&&!large;
  function label(host,str,size,color=WHITE,weight='regular') {
    const t=host.addText(String(str)); t.textColor=color;
    t.font=weight==='bold'?Font.boldSystemFont(size):weight==='semibold'?Font.semiboldSystemFont(size):Font.systemFont(size);
    t.lineLimit=1; t.minimumScaleFactor=0.72; return t;
  }
  function rounded(ctx,x,y,w,h,c,r=4) {
    if(w<=0)return;
    ctx.setFillColor(c); const p=new Path();
    p.addRoundedRect(new Rect(x,y,w,h),Math.min(r,w/2),Math.min(r,h/2));
    ctx.addPath(p); ctx.fillPath();
  }
  function gauge(v){
    const n=percent(v), h=small?6:8;
    const ctx=new DrawContext(); ctx.size=new Size(barW,h); ctx.opaque=false; ctx.respectScreenScale=true;
    rounded(ctx,0,0,barW,h,TRACK,h/2);
    if(n!==null&&n>0) rounded(ctx,0,0,barW*n/100,h,new Color(n>=85?RED:n>=65?YELLOW:GREEN),h/2);
    return ctx.getImage();
  }
  function measure(parent,text,v){
    const row=parent.addStack(); row.layoutHorizontally(); row.centerAlignContent(); row.spacing=small?3:7;
    const lhs=row.addStack(); lhs.size=new Size(labelW,0);
    label(lhs,text,LAY?LAY.lab:(small?8:10),MUTED,'semibold');
    const pic=row.addImage(gauge(v)); pic.imageSize=new Size(barW,small?6:8);
    const rhs=row.addStack(); rhs.size=new Size(valueW,0);
    const n=percent(v); const t=label(rhs,n===null?'--':Math.round(n)+'%',LAY?LAY.val:(small?9:11),WHITE,'bold'); t.rightAlignText();
  }
  function displayValue(rec,key){ return settings.lastError==='AUTH_REQUIRED'?null:windowState(rec,key).value; }
  function service(parent,key,name){
    const rec=Object.assign({},DEFAULTS[key],stored[key]||{});
    const fableRow=key==='claude'&&withFable, fv=fableRow&&settings.lastError!=='AUTH_REQUIRED'?fableValue(rec):null;
    const section=parent.addStack(); section.layoutVertically(); section.spacing=LAY?LAY.sec:(small?4:(large?9:5));
    // v0.8.2: reset clock time next to the service name (medium/large only; small unchanged).
    const hd=section.addStack(); hd.layoutHorizontally(); hd.centerAlignContent();
    label(hd,name,LAY?LAY.name:(small?10:(large?16:12)),WHITE,'semibold');
    if(!small){
      const at=(v,withDate)=>{const iso=isoDate(v);const t=Date.parse(iso||'');if(!iso||t<=Date.now())return null;const d=new Date(t);
        const hm=d.getHours()+':'+String(d.getMinutes()).padStart(2,'0');
        return withDate?(d.getMonth()+1)+'/'+d.getDate()+' '+hm:hm;}; // 5h: time only; weekly: date and time
      const r5=windowState(rec,'fiveHour').value!==null?at(rec.reset5h,false):null;
      const rw=windowState(rec,'weekly').value!==null?at(rec.resetWeek,true):null;
      // Fable usually resets with the weekly limit; its time is added only when it differs.
      const rf=fv!==null?at(rec.resetFable,true):null;
      const txt='リセット '+[r5&&('5h '+r5),rw&&('週 '+rw),rf&&rf!==rw&&('Fable '+rf)].filter(Boolean).join(' · ');
      // medium: same row as the name; large: its own line under the name (the large name font is too wide to share a row).
      if(r5||rw||rf){if(large)label(section,txt,10,MUTED);else{hd.addSpacer();label(hd,txt,LAY?LAY.reset:8.5,MUTED);}}
    }
    measure(section,small?'5h':'5時間',displayValue(rec,'fiveHour','reset5h'));
    measure(section,small?'週':'週間',displayValue(rec,'weekly','resetWeek'));
    if(fableRow)measure(section,'Fable',fv);
  }
  function latestDate(){
    const dates=['codex','claude'].map(k=>isoDate(stored[k]?.updatedAt)).filter(Boolean).map(x=>new Date(x));
    if(!dates.length)return '未取得';
    const d=new Date(Math.min(...dates.map(x=>x.getTime())));
    return `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
  }
  function status(){
    if(settings.lastError)return '同期失敗';
    const states=['codex','claude'].flatMap(k=>['fiveHour','weekly'].map(w=>windowState(stored[k],w)));
    if(states.every(s=>s.value===null))return states.some(s=>['stale','reset'].includes(s.reason))?'更新停止':'未取得';
    if(states.some(s=>s.reason==='manual'))return '手入力';
    if(['codex','claude'].some(k=>stored[k]?.source==='import'))return '取込データ';
    return states.every(s=>s.value!==null)?'自動同期':'一部未取得';
  }
  const widget=new ListWidget(); widget.backgroundColor=BG;
  widget.setPadding(LAY?LAY.padT:(small?12:(large?19:18)),padX,LAY?LAY.padB:(small?9:(large?17:16)),padX); widget.spacing=0;
  const header=widget.addStack(); header.layoutHorizontally(); header.centerAlignContent(); header.spacing=small?5:7;
  try { const sf=SFSymbol.named('waveform.path.ecg'); if(sf){sf.applyFont(Font.semiboldSystemFont(small?10:13));const ico=header.addImage(sf.image);ico.imageSize=new Size(small?11:14,small?11:14);ico.tintColor=WHITE;}} catch(e){}
  label(header,small?'AI USAGE':'AI USAGE MONITOR',small?9.5:(large?14:11.5),WHITE,'bold'); header.addSpacer();
  // Medium with the Fable row: no room for the footer, so the update time moves next to the status text.
  if(!small)label(header,compactMedium?status()+' · 更新 '+latestDate():status(),large?10:8,MUTED);
  widget.addSpacer(LAY?LAY.head:(small?9:(large?22:5))); service(widget,'codex','Codex');
  widget.addSpacer(LAY?LAY.gap:(small?9:(large?21:11))); service(widget,'claude','Claude Code');
  if(settings.showMuse&&!small){widget.addSpacer(LAY?LAY.gap:(large?21:11));const rec=Object.assign({},DEFAULTS.muse,stored.muse||{});
    const sec=widget.addStack();sec.layoutVertically();sec.spacing=LAY?LAY.sec:(large?9:5);
    const hd=sec.addStack();hd.layoutHorizontally();hd.centerAlignContent();label(hd,'Muse',LAY?LAY.name:(large?16:12),WHITE,'semibold');
    const rw=windowState(rec,'weekly').value!==null?isoDate(rec.resetWeek):null;
    if(rw){const d=new Date(Date.parse(rw));const txt='リセット 週 '+(d.getMonth()+1)+'/'+d.getDate()+' '+d.getHours()+':'+String(d.getMinutes()).padStart(2,'0');
      if(large)label(sec,txt,10,MUTED);else{hd.addSpacer();label(hd,txt,LAY?LAY.reset:8.5,MUTED);}}
    measure(sec,'週間',displayValue(rec,'weekly')); }
  widget.addSpacer();
  if(!small&&!compactMedium){const footer=widget.addStack();footer.layoutHorizontally();footer.centerAlignContent();label(footer,'使用率  緑 → 黄 → 赤',large?10:8,MUTED);footer.addSpacer();label(footer,'更新 '+latestDate(),large?10:8,MUTED);}
  widget.url='scriptable:///run?scriptName='+encodeURIComponent(Script.name());
  widget.refreshAfterDate=new Date(Date.now()+15*60*1000);
  Script.setWidget(widget);
  await selfUpdate(); // takes effect on the next run
  Script.complete();
} else {
  async function say(title,body){const a=new Alert();a.title=title;a.message=body;a.addAction('OK');await a.presentAlert();}
  async function fromClipboard(){
    const value=Pasteboard.pasteString();
    if(!value) return await say('貼り付け不可','クリップボードにJSONがありません。');
    try { const n=importPayload(JSON.parse(value),'import'); await say('読み込み完了',n+'サービスのデータを更新しました。'); }
    catch(e){await say('読み込み失敗',String(e));}
  }
  async function editUrl(){
    const a=new Alert();a.title='同期URL';
    a.message='自分で管理するHTTPS JSONのURLを設定します。AIアカウントのトークン・Cookie・パスワードは入力しないでください。';
    a.addTextField('https://... （空欄で無効）',settings.url||'');a.addAction('保存');a.addCancelAction('キャンセル');
    if(await a.presentAlert()===-1)return;
    const url=a.textFieldValue(0).trim();
    if(url && !/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/i.test(url))return await say('URLエラー','HTTPSのURLだけ使用できます。');
    settings.url=url;settings.lastError='';saveJson(SETTINGS_PATH,settings);
    await say('保存完了',url?'次のウィジェット更新時から、このURLの利用量JSONを取得します。':'自動同期を無効にしました。');
  }
  async function connectGithub(){
    const form=new Alert();form.title='GitHub連動';
    form.message='利用率JSONを保存した専用の非公開GitHubリポジトリを指定。トークンはiPhoneのKeychainにのみ保存します。';
    form.addTextField('owner/repo',settings.githubRepo||'');
    form.addSecureTextField('GitHub fine-grained PAT（Contents: Readのみ）','');
    form.addAction('保存');form.addCancelAction('キャンセル');
    if(await form.presentAlert()===-1)return;
    const repo=form.textFieldValue(0).trim(),pat=form.textFieldValue(1).trim();
    if(repo&&!/^[A-Za-z0-9_.-]+\/ai-usage-monitor$/.test(repo))return await say('形式エラー','owner/repo の形式で入力してください');
    settings.githubRepo=repo;
    if(pat)Keychain.set(TOKEN_KEY,pat);
    if(!repo&&Keychain.contains(TOKEN_KEY))Keychain.remove(TOKEN_KEY);
    saveJson(SETTINGS_PATH,settings);
    await say('設定保存',repo?'GitHubの非公開JSONを読み取る設定を保存しました。':'GitHub接続を解除しました。');
  }
  async function manual(){
    const opts=new Alert();opts.title='サービス選択';opts.addAction('Codex');opts.addAction('Claude Code');opts.addCancelAction('戻る');
    const choice=await opts.presentSheet(); if(choice<0)return;
    const key=choice===0?'codex':'claude';const rec=stored[key]||DEFAULTS[key];
    const a=new Alert();a.title=(key==='codex'?'Codex':'Claude Code')+' 使用率';
    a.message='数値は使用率（0〜100）。空欄は未取得。';
    a.addTextField('5時間',rec.fiveHour===null?'':String(rec.fiveHour));
    a.addTextField('週間',rec.weekly===null?'':String(rec.weekly));
    a.addAction('保存');a.addCancelAction('戻る');if(await a.presentAlert()===-1)return;
    const val=x=>x.trim()===''?null:Number(x.trim());
    try{mergeService(key,{fiveHour:val(a.textFieldValue(0)),weekly:val(a.textFieldValue(1)),reset5h:null,resetWeek:null,updatedAt:isoNow()},'manual');saveJson(DATA_PATH,stored);await say('保存完了','手入力を保存しました。自動取得値がある場合は自動取得を優先します。');}
    catch(e){await say('数値エラー',String(e));}
  }
  async function statusInfo(){
    const a=new Alert();a.title='現在の状態';
    const lines=['GitHub: '+(settings.githubRepo||'未設定'),'HTTPS URL: '+(settings.url?'設定済み':'未設定'), '最終成功: '+(settings.lastSuccess||'なし'), '最終エラー: '+(settings.lastError?'同期失敗（再設定・通信を確認）':'なし')];
    for (const key of ['codex','claude']){
      const r=stored[key]||{};
      const age=r.updatedAt ? Math.round((Date.now()-new Date(r.updatedAt).getTime())/60000) : null;
      const state = age===null ? '未取得' : (age>120 ? '更新停止' : (r.source==='manual'?'手入力':'最終観測 '+age+'分前'));
      lines.push((key==='codex'?'Codex':'Claude Code')+': '+(r.fiveHour??'--')+'% / '+(r.weekly??'--')+'% ('+state+')');
    }
    {const c=stored.claude||{};lines.push('Claude Code Fable枠: '+(settings.showFable?'表示':'非表示')+' / '+(c.fableUpdatedAt?'週間 '+(c.fableWeekly??'--')+'% / 最終観測 '+c.fableUpdatedAt+' / リセット '+(c.resetFable||'なし')+(fableValue(c)===null?'（古いため「--」）':''):'未取得（PCの利用率チェックがオフ、収集役か Claude Code が古い、またはプランにFable専用枠がない）'));}
    {const h=recordHistory();for(const key of ['codex','claude']){const p=paceEstimate(key,h);lines.push(SERVICE_NAME[key]+' 5時間枠のペース: '+(p?p.text:'判定不可（同じ枠の観測が20分以上の間隔で2点以上必要）'));}}
    for(const key of ['codex','claude']){const r=stored[key]||{};lines.push(key+' 出所: '+(r.source||'不明')+' / 状態: '+(r.status||'不明')+' / 最終観測: '+(r.updatedAt||'なし')+' / 5hリセット: '+(r.reset5h||'なし')+' / 週間リセット: '+(r.resetWeek||'なし'));}
    a.message=lines.join('\n');a.addAction('OK');await a.presentAlert();
  }
  // v0.9.1: optional rows in one place (Muse is the same setting as the "Muse表示" item).
  async function chooseDisplay(){
    const sel={showMuse:settings.showMuse,showFable:settings.showFable};
    for(;;){
      const a=new Alert();a.title='表示するAI';a.message='タップで表示／非表示を切り替えて「保存」。すべてのウィジェットに反映されます。\nFable枠はClaude Code欄の3行目です（中・大サイズ）。値が取れないときは「--」になります。';
      a.addAction((sel.showMuse?'✅ ':'⬜️ ')+'Muse');
      a.addAction((sel.showFable?'✅ ':'⬜️ ')+'Claude Code の Fable 枠');
      a.addAction('保存');a.addCancelAction('キャンセル');
      const i=await a.presentSheet();
      if(i<0)return;
      if(i===0){sel.showMuse=!sel.showMuse;continue;}
      if(i===1){sel.showFable=!sel.showFable;continue;}
      Object.assign(settings,sel);saveJson(SETTINGS_PATH,settings);
      await say('保存しました','Muse: '+(sel.showMuse?'表示':'非表示')+'\nClaude Code の Fable 枠: '+(sel.showFable?'表示':'非表示')+'\n次のウィジェット更新から反映されます。');
      return;
    }
  }
  async function showHelp(){
    await say('使い方', '①ホーム画面のウィジェットにはこのAI-Usage-v07を選択。\n②このスクリプトを通常起動すると操作メニューが開きます。\n③「クリップボードから読み込み」でJSONを取り込めます。\n④「HTTPS同期URL」を設定した場合だけ、ウィジェットが自動でJSONを取り込みます。\n※AIアカウントの認証情報はiPhoneのウィジェットへ入れません。GitHubは読み取り専用トークンを使用します。');
  }
  const menu=new Alert();menu.title='AI USAGE MONITOR';menu.message='iPhoneデータ管理 v'+WIDGET_VERSION+'（自動更新つき）';
  menu.addAction('自動同期を今すぐ実行');
  menu.addAction('GitHub連携設定');
  menu.addAction('クリップボードのJSONを読み込み');
  menu.addAction('HTTPS同期URLの設定');
  menu.addAction('利用率を手入力');
  menu.addAction('取得状況を確認');
  menu.addAction('使い方');
  menu.addAction('通知のテスト');
  menu.addAction('更新を確認');
  menu.addAction('Muse表示: '+(settings.showMuse?'オン':'オフ')+'（タップで切替）');
  menu.addAction('表示するAIを選ぶ');
  menu.addCancelAction('終了');
  const pick=await menu.presentSheet();
  if(pick===0){const r=await fetchActiveSource();await usageAlerts();await say(r.ok?'同期完了':'同期できません',r.message);}
  else if(pick===1)await connectGithub();
  else if(pick===2)await fromClipboard();
  else if(pick===3)await editUrl();
  else if(pick===4)await manual();
  else if(pick===5)await statusInfo();
  else if(pick===6)await showHelp();
  else if(pick===8){
    const r=await selfUpdate({force:true});
    const msg={updated:'v'+r.version+' に更新しました。次に開いたときから新しい版で動きます。',latest:'最新版（v'+WIDGET_VERSION+'）です。',no_source:'GitHub連携が未設定です。',invalid:'GitHub上のファイルがウィジェットではないため更新しませんでした。',error:'更新を確認できませんでした（通信または構文エラー）。今の版のまま動きます。'}[r.status]||('更新を確認できませんでした（'+r.status+'）。');
    await say('更新の確認',msg);
  }
  else if(pick===10)await chooseDisplay();
  else if(pick===9){settings.showMuse=!settings.showMuse;saveJson(SETTINGS_PATH,settings);await say('Muse表示',settings.showMuse?'オンにしました。data/muse-usage.json を読み取ります（無い/2時間以上古い場合は -- 表示）。':'オフにしました。');}
  else if(pick===7){
    // iOS lists Scriptable under Settings > Notifications only after it has asked once; a widget cannot ask.
    try{const n=new Notification();n.title='AI USAGE MONITOR';n.body='通知のテストです。上限が近づくとこのように通知します。';n.threadIdentifier='ai-usage-monitor';await n.schedule();
      await say('テスト通知を送りました','許可を求める画面が出たら「許可」を選んでください。表示されない場合は、iPhoneの「設定」→「通知」→「Scriptable」を確認してください。');}
    catch(e){await say('通知できません','iPhoneの「設定」→「通知」→「Scriptable」で通知を許可してください。');}
  }
  Script.complete();
}
