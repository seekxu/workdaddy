#!/usr/bin/env node
'use strict';

// GitHub 托管 macOS runner 容量不足时，作业会排队约 15 分钟后被取消，且从未分配
// runner（runner_id=0、runner_name 为空、steps 为空），构建日志没有任何报错。
// Release 工作流末尾的 retry 作业识别这种「未取得 runner」的失败后，通过
// workflow_dispatch 重新触发同一 ref 的 Release；真实执行过步骤的失败绝不自动重建。

const MAC_JOB_PATTERN = /^Build macOS dmg packages(?:\s|$)/;
const DEFAULT_MAX_ATTEMPTS = 4;
const BAD_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);

function isUnacquiredFailure(job) {
  if (!job) return false;
  const conclusion = String(job.conclusion || '');
  if (conclusion !== 'cancelled' && conclusion !== 'failure') return false;
  const runnerId = Number(job.runner_id || 0);
  const runnerName = String(job.runner_name || '');
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return runnerId === 0 && runnerName === '' && steps.length === 0;
}

function decideRerun({ attempt, maxAttempts = DEFAULT_MAX_ATTEMPTS, jobs } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (list.length === 0) return { rerun: false, reason: '运行中没有作业记录' };
  const attemptNumber = Number(attempt || 1);
  if (!Number.isFinite(attemptNumber) || attemptNumber >= maxAttempts) {
    return { rerun: false, reason: `已达到最大重试次数 ${maxAttempts}（当前第 ${attemptNumber} 次）` };
  }
  const macJobs = list.filter((job) => MAC_JOB_PATTERN.test(String(job.name || '')));
  if (macJobs.length === 0) return { rerun: false, reason: '本次运行不包含 macOS 构建作业' };

  const unacquired = [];
  for (const job of macJobs) {
    const conclusion = String(job.conclusion || '');
    if (conclusion === 'success' || conclusion === 'skipped') continue;
    if (isUnacquiredFailure(job)) {
      unacquired.push(String(job.name || ''));
      continue;
    }
    return {
      rerun: false,
      reason: `macOS 作业「${job.name}」有执行记录或正常失败（${conclusion || '未知'}），交给人工定位`,
    };
  }
  if (unacquired.length === 0) return { rerun: false, reason: 'macOS 作业未出现未取得 runner 的失败' };

  const blocked = list.filter((job) => {
    if (macJobs.includes(job)) return false;
    return BAD_CONCLUSIONS.has(String(job.conclusion || ''));
  });
  if (blocked.length > 0) {
    return {
      rerun: false,
      reason: `其他作业也存在失败或取消: ${blocked.map((job) => job.name).join(', ')}`,
    };
  }
  return {
    rerun: true,
    reason: `macOS 作业未取得 runner: ${unacquired.join(', ')}，第 ${attemptNumber} 次失败，准备重新触发 Release`,
  };
}

function buildDispatchRequest({ repo, ref, nextAttempt, reuseRunId }) {
  return {
    url: `https://api.github.com/repos/${repo}/actions/workflows/release.yml/dispatches`,
    body: {
      ref,
      inputs: {
        force_release: 'true',
        retry_attempt: String(nextAttempt),
        retry_macos_only: 'true',
        reuse_run_id: String(reuseRunId || ''),
      },
    },
  };
}

async function request(token, method, url, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`${method} ${url} 失败: ${response.status} ${text.slice(0, 300)}`);
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function fetchRunJobs(token, repo, runId, attempt) {
  const jobs = [];
  for (let page = 1; page <= 20; page += 1) {
    const url = `https://api.github.com/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
    const data = await request(token, 'GET', url);
    const batch = Array.isArray(data && data.jobs) ? data.jobs : [];
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  return jobs;
}

async function main() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  const repo = process.env.REPO || process.env.GITHUB_REPOSITORY || '';
  const runId = process.env.RUN_ID || '';
  const maxAttempts = Number(process.env.MAX_ATTEMPTS || DEFAULT_MAX_ATTEMPTS);
  const retryAttempt = Math.max(0, Number(process.env.RETRY_ATTEMPT || 0) || 0);
  const dispatchRef = String(process.env.DISPATCH_REF || '').trim();
  const reuseRunId = String(process.env.REUSE_RUN_ID || runId || '').trim();
  if (!token || !repo || !runId || !dispatchRef || !reuseRunId) {
    console.error('缺少 GH_TOKEN / REPO / RUN_ID / DISPATCH_REF / REUSE_RUN_ID 环境变量，拒绝重建');
    process.exitCode = 1;
    return;
  }
  const base = `https://api.github.com/repos/${repo}/actions/runs/${runId}`;
  const run = await request(token, 'GET', base);
  const runAttempt = Number((run && run.run_attempt) || 1);
  const jobs = await fetchRunJobs(token, repo, runId, runAttempt);
  // 第 1 次运行记为第 1 次尝试；retry_attempt 表示已经重新触发的次数。
  const attempt = retryAttempt + 1;
  const decision = decideRerun({ attempt, maxAttempts, jobs });
  console.log(`run ${runId} 第 ${attempt} 次尝试: ${decision.rerun ? '触发重建' : '不重建'}；原因: ${decision.reason}`);
  if (!decision.rerun) return;
  const nextAttempt = retryAttempt + 1;
  const dispatch = buildDispatchRequest({ repo, ref: dispatchRef, nextAttempt, reuseRunId });
  await request(token, 'POST', dispatch.url, dispatch.body);
  console.log(`已请求仅重建 macOS 的 Release 运行: ref=${dispatchRef} retry_attempt=${nextAttempt} reuse_run_id=${reuseRunId}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`自动重建 macOS 失败: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { decideRerun, isUnacquiredFailure, buildDispatchRequest, DEFAULT_MAX_ATTEMPTS };
