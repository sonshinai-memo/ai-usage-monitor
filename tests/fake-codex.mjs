// Test double for `codex app-server` (dummy data only).
import readline from 'node:readline';
const mode = process.argv[2] || 'ok';
for await (const line of readline.createInterface({input: process.stdin})) {
  const q = JSON.parse(line);
  if (q.id == null) continue;
  const reply = x => console.log(JSON.stringify({id: q.id, ...x}));
  if (q.method === 'initialize') reply({result: {}});
  else if (q.method === 'account/read') reply({result: {account: mode === 'apikey' ? {type: 'apiKey'} : {type: 'chatgpt', planType: 'plus'}}});
  else if (q.method === 'account/rateLimits/read') {
    if (mode === 'auth') { reply({error: {code: -1, message: '401 sign in again'}}); continue; }
    const reset = Math.floor(Date.now() / 1000) + 3600;
    reply({result: {rateLimitsByLimitId: {
      codex: {primary: {usedPercent: 54, windowDurationMins: 300, resetsAt: reset}, secondary: {usedPercent: 8, windowDurationMins: 10080, resetsAt: reset + 86400}},
      other: {primary: {usedPercent: 99, windowDurationMins: 300, resetsAt: reset}},
    }}});
  } else reply({error: {code: -32601, message: 'unexpected ' + q.method}});
}
