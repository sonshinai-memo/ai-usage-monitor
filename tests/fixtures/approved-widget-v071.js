// AI USAGE MONITOR v0.7.1 — generated; edit core/ and widget/*.js.txt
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
const DEFAULTS = {codex:emptyRecord(),claude:emptyRecord()};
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
let settings = {url:typeof oldSettings.url==='string'?oldSettings.url:'',githubRepo:typeof oldSettings.githubRepo==='string'?oldSettings.githubRepo:'',lastAttempt:isoDate(oldSettings.lastAttempt),lastSuccess:isoDate(oldSettings.lastSuccess),lastError:oldSettings.lastError?'PREVIOUS_SYNC_FAILED':''};
let stored = {schemaVersion:1};
const diskData = loadJson(DATA_PATH,{});
for(const key of ['codex','claude']){try{stored[key]=sanitizeRecord(diskData[key]);}catch{stored[key]=emptyRecord();}}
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
    settings.lastSuccess=isoNow();settings.lastError='';saveJson(SETTINGS_PATH,settings);
    return {ok:true,message:count+'サービスの観測データを同期しました'};
  }catch{return failSync([401,403].includes(req?.response?.statusCode)?'AUTH_REQUIRED':'SYNC_ERROR');}
}
async function fetchActiveSource(){
  if(settings.githubRepo)return fetchFromGitHub();
  if(settings.url)return fetchFromUserEndpoint();
  return {ok:false,message:'同期元を設定してください'};
}

const isWidget = config.runsInWidget===true;
if (isWidget) {
  // This request is optional and reads only sanitized percentages. NO credentials.
  if (settings.githubRepo || settings.url) await fetchActiveSource();
  const family=config.widgetFamily || 'medium';
  const small=family==='small', large=family==='large' || family==='extraLarge';
  const BG=new Color('#242424'), WHITE=new Color('#F4F5F5'), MUTED=new Color('#AAAAAA'), TRACK=new Color('#3C3D40');
  const GREEN='#68B995', YELLOW='#E5B657', RED='#EA7876';
  const screen=Device.screenSize().width;
  const barW=small?58:Math.min(191,Math.max(123,Math.floor(screen*0.43)));
  const labelW=small?20:39, valueW=small?30:40, padX=small?11:(large?19:15);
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
    label(lhs,text,small?8:10,MUTED,'semibold');
    const pic=row.addImage(gauge(v)); pic.imageSize=new Size(barW,small?6:8);
    const rhs=row.addStack(); rhs.size=new Size(valueW,0);
    const n=percent(v); const t=label(rhs,n===null?'--':Math.round(n)+'%',small?9:11,WHITE,'bold'); t.rightAlignText();
  }
  function displayValue(rec,key){ return settings.lastError==='AUTH_REQUIRED'?null:windowState(rec,key).value; }
  function service(parent,key,name){
    const rec=Object.assign({},DEFAULTS[key],stored[key]||{});
    const section=parent.addStack(); section.layoutVertically(); section.spacing=small?4:(large?9:5);
    label(section,name,small?10:(large?16:12),WHITE,'semibold');
    measure(section,small?'5h':'5時間',displayValue(rec,'fiveHour','reset5h'));
    measure(section,small?'週':'週間',displayValue(rec,'weekly','resetWeek'));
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
  widget.setPadding(small?12:(large?19:18),padX,small?9:(large?17:16),padX); widget.spacing=0;
  const header=widget.addStack(); header.layoutHorizontally(); header.centerAlignContent(); header.spacing=small?5:7;
  try { const sf=SFSymbol.named('waveform.path.ecg'); if(sf){sf.applyFont(Font.semiboldSystemFont(small?10:13));const ico=header.addImage(sf.image);ico.imageSize=new Size(small?11:14,small?11:14);ico.tintColor=WHITE;}} catch(e){}
  label(header,small?'AI USAGE':'AI USAGE MONITOR',small?9.5:(large?14:11.5),WHITE,'bold'); header.addSpacer();
  if(!small)label(header,status(),large?10:8,MUTED);
  widget.addSpacer(small?9:(large?22:5)); service(widget,'codex','Codex');
  widget.addSpacer(small?9:(large?21:11)); service(widget,'claude','Claude Code');
  widget.addSpacer();
  if(!small){const footer=widget.addStack();footer.layoutHorizontally();footer.centerAlignContent();label(footer,'使用率  緑 → 黄 → 赤',large?10:8,MUTED);footer.addSpacer();label(footer,'更新 '+latestDate(),large?10:8,MUTED);}
  widget.url='scriptable:///run?scriptName='+encodeURIComponent(Script.name());
  widget.refreshAfterDate=new Date(Date.now()+15*60*1000);
  Script.setWidget(widget);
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
    for(const key of ['codex','claude']){const r=stored[key]||{};lines.push(key+' 出所: '+(r.source||'不明')+' / 状態: '+(r.status||'不明')+' / 最終観測: '+(r.updatedAt||'なし')+' / 5hリセット: '+(r.reset5h||'なし')+' / 週間リセット: '+(r.resetWeek||'なし'));}
    a.message=lines.join('\n');a.addAction('OK');await a.presentAlert();
  }
  async function showHelp(){
    await say('使い方', '①ホーム画面のウィジェットにはこのAI-Usage-v07を選択。\n②このスクリプトを通常起動すると操作メニューが開きます。\n③「クリップボードから読み込み」でJSONを取り込めます。\n④「HTTPS同期URL」を設定した場合だけ、ウィジェットが自動でJSONを取り込みます。\n※AIアカウントの認証情報はiPhoneのウィジェットへ入れません。GitHubは読み取り専用トークンを使用します。');
  }
  const menu=new Alert();menu.title='AI USAGE MONITOR';menu.message='iPhoneデータ管理 v0.7';
  menu.addAction('自動同期を今すぐ実行');
  menu.addAction('GitHub連携設定');
  menu.addAction('クリップボードのJSONを読み込み');
  menu.addAction('HTTPS同期URLの設定');
  menu.addAction('利用率を手入力');
  menu.addAction('取得状況を確認');
  menu.addAction('使い方');
  menu.addCancelAction('終了');
  const pick=await menu.presentSheet();
  if(pick===0){const r=await fetchActiveSource();await say(r.ok?'同期完了':'同期できません',r.message);}
  else if(pick===1)await connectGithub();
  else if(pick===2)await fromClipboard();
  else if(pick===3)await editUrl();
  else if(pick===4)await manual();
  else if(pick===5)await statusInfo();
  else if(pick===6)await showHelp();
  Script.complete();
}
