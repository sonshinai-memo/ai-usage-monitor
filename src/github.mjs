// Private GitHub sync: read data/usage.json on main, merge one service, write back.
// The token comes from the caller (never from argv, never logged, never written to disk here).
import {mergeUsage} from './record.mjs';

const REPO = /^[A-Za-z0-9_.-]+\/ai-usage-monitor$/;

export async function pushRecord({repo, token, service, record, fetch = globalThis.fetch, now = Date.now()}) {
  if (!REPO.test(repo || '')) throw Error('INVALID_REPOSITORY');
  if (!token) throw Error('GITHUB_TOKEN_MISSING');
  const base = 'https://api.github.com/repos/' + repo;
  const call = (url, method = 'GET', body) => fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ai-usage-monitor', 'Content-Type': 'application/json'},
    ...(body ? {body: JSON.stringify(body)} : {}),
  });

  const meta = await call(base);
  if (meta.status === 401 || meta.status === 403) throw Error('GITHUB_AUTH_FAILED');
  if (meta.status !== 200) throw Error('GITHUB_REPO_UNREACHABLE');
  const info = await meta.json();
  if (info.private !== true || info.default_branch !== 'main') throw Error('PRIVATE_MAIN_REQUIRED');

  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await call(base + '/contents/data/usage.json?ref=main');
    let remote = {}, sha;
    if (res.status === 200) {
      const file = await res.json();
      sha = file.sha;
      try { remote = JSON.parse(Buffer.from(file.content || '', 'base64').toString('utf8')); } catch { remote = {}; }
    } else if (res.status !== 404) throw Error('GITHUB_READ_FAILED');
    const {changed, payload} = mergeUsage(remote, service, record, now);
    if (!changed) return 'unchanged';
    const put = await call(base + '/contents/data/usage.json', 'PUT', {
      message: `Update ${service} usage observation`, branch: 'main',
      content: Buffer.from(JSON.stringify(payload, null, 2) + '\n').toString('base64'), ...(sha ? {sha} : {}),
    });
    if (put.status === 200 || put.status === 201) return 'published';
    if (put.status === 401 || put.status === 403) throw Error('GITHUB_WRITE_DENIED');
    if (put.status !== 409 && put.status !== 422) throw Error('GITHUB_WRITE_FAILED');
  }
  throw Error('GITHUB_CONFLICT');
}

/** Read-only: fetch the current remote payload (used by `doctor`). */
export async function readRemote({repo, token, fetch = globalThis.fetch}) {
  const res = await fetch('https://api.github.com/repos/' + repo + '/contents/data/usage.json?ref=main', {
    redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'ai-usage-monitor'},
  });
  if (res.status !== 200) throw Error('GITHUB_READ_FAILED_' + res.status);
  return JSON.parse(Buffer.from((await res.json()).content, 'base64').toString('utf8'));
}
