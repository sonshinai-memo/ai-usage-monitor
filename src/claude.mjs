// Claude Code: the official status line stdin (`rate_limits`) is the only input.
// Claude Code sends it after each API response and on redraws. A redraw must not count as a
// new measurement, so the observation time only moves when the session's cumulative API time
// (or the quota itself) changes.
import {createHash} from 'node:crypto';
import {observation} from './record.mjs';

export function readStatusLine(input) {
  const rl = input?.rate_limits;
  if (!rl || typeof rl !== 'object') return null;
  const w = x => ({percent: x?.used_percentage, resetsAt: x?.resets_at});
  return {fiveHour: w(rl.five_hour), weekly: w(rl.seven_day)};
}

export function eventKey(input, windows) {
  const apiMs = input?.cost?.total_api_duration_ms;
  return createHash('sha256').update(JSON.stringify([
    typeof input?.session_id === 'string' ? input.session_id : null,
    typeof apiMs === 'number' ? apiMs : null,
    windows,
  ])).digest('hex');
}

/**
 * previous: {key, record} saved by the last call (or null).
 * Returns {key, record, isNew}. record is null when the input carries no usable quota.
 */
export function captureClaude(input, previous, now = Date.now()) {
  const windows = readStatusLine(input);
  if (!windows) return {key: previous?.key ?? null, record: previous?.record ?? null, isNew: false};
  const key = eventKey(input, windows);
  if (previous?.key === key) return {key, record: previous.record, isNew: false};
  const record = observation('claude', windows, now);
  // An unusable quota (e.g. every window already reset) keeps the last real observation as is.
  return record ? {key, record, isNew: true} : {key, record: previous?.record ?? null, isNew: false};
}

export function statusText(record) {
  if (!record) return '';
  const f = v => (v === null ? '--' : Math.round(v) + '%');
  return `5h ${f(record.fiveHour)} · 7d ${f(record.weekly)}`;
}
