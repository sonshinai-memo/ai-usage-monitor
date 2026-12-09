// Test double for `claude -p ... --output-format stream-json`. Replays the shape of the real output
// (all ids and values are dummies). Values: 24% / 46%.
const mode = process.argv[2] || 'ok';
if (mode === 'hang') setInterval(() => {}, 1000);
else {
  const reset5 = Math.floor(Date.now() / 1000) + 3600, reset7 = reset5 + 3 * 86400;
  const lines = [
    {type: 'system', subtype: 'init', session_id: 'DUMMY'},
    ...(mode === 'none' ? [] : [{type: 'rate_limit_event', rate_limit_info: {status: 'allowed', resetsAt: reset5, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
      unifiedWindows: {five_hour: {utilization: 0.24, resetsAt: reset5, status: 'allowed'}, seven_day: {utilization: 0.46, resetsAt: reset7, status: 'allowed'}}}, uuid: 'u', session_id: 'DUMMY'}]),
    {type: 'assistant', message: {content: [{type: 'text', text: 'Got it.'}]}},
    {type: 'result', subtype: 'success', result: 'Got it.', session_id: 'DUMMY', total_cost_usd: 0.0001},
  ];
  for (const l of lines) console.log(JSON.stringify(l));
}
