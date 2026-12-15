// Data contract for data/usage.json (schemaVersion 1).
// It must stay readable by the frozen iPhone widget (widget/AI-Usage-v07.js): the widget
// rejects the WHOLE payload if any record has an unknown status, a bad percent or a bad date.

export const SOURCES = {claude: 'claude-statusline', codex: 'codex-app-server'};
export const SERVICES = Object.keys(SOURCES);
export const MAX_AGE_MS = 2 * 60 * 60 * 1000; // the widget hides values older than this
const STATUSES = ['ok', 'partial', 'unavailable', 'auth_required', 'network_error', 'protocol_error', 'policy_blocked'];
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

export function emptyRecord() {
  return {fiveHour: null, weekly: null, reset5h: null, resetWeek: null, updatedAt: null, attemptedAt: null, source: 'unknown', status: 'unavailable'};
}

const pct = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null);
const isoFromUnixSeconds = s => (typeof s === 'number' && Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);

/**
 * Build one observation. `windows` values are percentages (0-100) and reset times in Unix seconds.
 * A window without a valid value or with a reset already in the past is dropped (never turned into 0).
 * Returns null when nothing usable is left.
 */
export function observation(service, windows, observedAtMs) {
  if (!SOURCES[service]) throw Error('UNKNOWN_SERVICE');
  const at = new Date(observedAtMs).toISOString();
  const r = {...emptyRecord(), updatedAt: at, attemptedAt: at, source: SOURCES[service]};
  for (const [key, resetKey] of [['fiveHour', 'reset5h'], ['weekly', 'resetWeek']]) {
    const value = pct(windows?.[key]?.percent);
    const reset = isoFromUnixSeconds(windows?.[key]?.resetsAt);
    if (value === null || !reset || Date.parse(reset) <= observedAtMs) continue;
    r[key] = value;
    r[resetKey] = reset;
  }
  const n = (r.fiveHour !== null) + (r.weekly !== null);
  if (n === 0) return null;
  r.status = n === 2 ? 'ok' : 'partial';
  // Claude only: Fable's own weekly limit. Absent when the reading says nothing about it; null values when it says
  // there is no single such limit. fableUpdatedAt lets a value carried over from an earlier reading age on its own.
  if (windows && 'fable' in windows) {
    const value = pct(windows.fable?.percent), reset = isoFromUnixSeconds(windows.fable?.resetsAt);
    const ok = value !== null && reset && Date.parse(reset) > observedAtMs;
    Object.assign(r, {fableWeekly: ok ? value : null, resetFable: ok ? reset : null, fableUpdatedAt: ok ? at : null});
  }
  return r;
}

const FABLE_KEYS = ['fableWeekly', 'resetFable', 'fableUpdatedAt', 'fableReason'];
/**
 * A reading that says nothing about Fable (the status line; a probe without usageScopes) keeps the last Fable value
 * with its own observation time, so the widget still ages it out after 2 hours.
 */
export function carryFable(record, previous) {
  if (!record || 'fableWeekly' in record || !previous?.fableUpdatedAt) return record;
  const carried = {...record, ...Object.fromEntries(FABLE_KEYS.map(k => [k, previous[k] ?? null]))};
  return record.fableReason ? {...carried, fableReason: record.fableReason} : carried; // the newer reason wins
}

/** True when the widget would accept this record without throwing. */
export function isValidRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  for (const k of ['fiveHour', 'weekly']) if (r[k] != null && pct(r[k]) === null) return false;
  if (r.fableWeekly != null && pct(r.fableWeekly) === null) return false;
  for (const k of ['reset5h', 'resetWeek', 'updatedAt', 'attemptedAt', 'resetFable', 'fableUpdatedAt']) if (r[k] != null && !(typeof r[k] === 'string' && ISO.test(r[k]) && Number.isFinite(Date.parse(r[k])))) return false;
  return r.status == null || STATUSES.includes(r.status);
}

const observedMs = r => (isValidRecord(r) && r.updatedAt && ['ok', 'partial'].includes(r.status) ? Date.parse(r.updatedAt) : 0);

export const REFRESH_MS = 60 * 60 * 1000;
const sameValues = (a, b) => ['fiveHour', 'weekly', 'reset5h', 'resetWeek', 'status', 'source', 'fableWeekly', 'resetFable'].every(k => (a?.[k] ?? null) === (b?.[k] ?? null));

/**
 * Put `record` for `service` into the remote payload.
 * Only a strictly newer observation replaces the stored one, so re-sends and out-of-order pushes
 * can never move the observation time backwards or make an old value look new.
 * An identical reading is re-published only once the stored one is REFRESH_MS old. That keeps
 * GitHub at about one commit an hour while idle, and the stored time can never pass the
 * widget's 2-hour limit as long as the PC keeps reading.
 */
export function mergeUsage(remote, service, record, now = Date.now(), {refreshMs = REFRESH_MS} = {}) {
  const out = {schemaVersion: 1};
  for (const s of SERVICES) out[s] = isValidRecord(remote?.[s]) ? remote[s] : emptyRecord();
  if (!isValidRecord(record) || !record.updatedAt) return {changed: false, payload: out};
  const incoming = Date.parse(record.updatedAt), stored = observedMs(out[service]);
  if (incoming > now + 5 * 60 * 1000 || incoming <= stored) return {changed: false, payload: out};
  if (sameValues(out[service], record) && incoming - stored < refreshMs) return {changed: false, payload: out};
  out[service] = record;
  return {changed: true, payload: out};
}

export function ageMinutes(r, now = Date.now()) {
  const ms = observedMs(r);
  return ms ? Math.floor((now - ms) / 60000) : null;
}
