'use strict';
// 只对未取得 runner 的 macOS 取消作业自动重新触发 Release。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  decideRerun,
  isUnacquiredFailure,
  buildDispatchRequest,
  DEFAULT_MAX_ATTEMPTS,
} = require('../../../tools/ci/ci-rerun-macos.js');

const root = path.join(__dirname, '..', '..', '..');
const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
const okJob = (name) => ({ name, conclusion: 'success', runner_id: 1, runner_name: 'GitHub Actions 1', steps: [{ name: 'Checkout' }] });
const macUnacquired = { name: 'Build macOS dmg packages', conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] };
const others = () => [
  okJob('Verify'), okJob('Build Linux'),
  { name: 'Build and publish', conclusion: 'skipped', runner_id: 0, runner_name: '', steps: [] },
];

test('macOS 作业未取得 runner 被取消时重新触发 Release', () => {
  const decision = decideRerun({ attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, jobs: [...others(), macUnacquired] });
  assert.equal(decision.rerun, true, decision.reason);
  assert.match(decision.reason, /Build macOS dmg packages/);
});

test('执行过步骤、真实失败、其他作业失败或超过上限都不重建', () => {
  const ranThenFailed = { ...macUnacquired, conclusion: 'failure', runner_id: 42, runner_name: 'GitHub Actions 2', steps: [{ name: 'Checkout' }] };
  const acquiredCancelled = { ...macUnacquired, runner_id: 42, runner_name: 'GitHub Actions 2', steps: [{ name: 'Checkout' }] };
  const siblingBroken = others();
  siblingBroken[1] = { ...siblingBroken[1], conclusion: 'failure' };
  const cases = [
    [1, [...others(), ranThenFailed], false],
    [1, [...others(), acquiredCancelled], false],
    [1, [...siblingBroken, macUnacquired], false],
    [4, [...others(), macUnacquired], false],
    [3, [...others(), macUnacquired], true],
    [1, others(), false],
  ];
  for (const [attempt, jobs, expected] of cases) {
    assert.equal(decideRerun({ attempt, jobs }).rerun, expected);
  }
});

test('未取得 runner 要求 runner_id=0、无 runner 名且无步骤', () => {
  assert.equal(isUnacquiredFailure(macUnacquired), true);
  for (const patch of [{ runner_id: 7 }, { runner_name: 'x' }, { steps: [{ name: 'Set up job' }] }, { conclusion: 'success' }]) {
    assert.equal(isUnacquiredFailure({ ...macUnacquired, ...patch }), false);
  }
});

test('重建请求通过 workflow_dispatch 仅重建 macOS 并复用上次运行制品', () => {
  const request = buildDispatchRequest({ repo: 'seekxu/workdaddy', ref: 'v1.8.0', nextAttempt: 2, reuseRunId: '12345' });
  assert.equal(request.url, 'https://api.github.com/repos/seekxu/workdaddy/actions/workflows/release.yml/dispatches');
  assert.deepEqual(request.body, {
    ref: 'v1.8.0',
    inputs: { force_release: 'true', retry_attempt: '2', retry_macos_only: 'true', reuse_run_id: '12345' },
  });
  assert.equal(fs.existsSync(path.join(root, '.github', 'workflows', 'macos-rerun.yml')), false, '不应再保留独立重试工作流');
  assert.match(workflow, /retry-unacquired-macos:/);
  assert.match(workflow, /actions: write/);
  assert.match(workflow, /always\(\) && failure\(\) && needs\.plan\.outputs\.release == 'true' && \(needs\.build-macos\.result == 'failure' \|\| needs\.build-macos\.result == 'cancelled'\)/);
  assert.match(workflow, /needs: \[plan, build-linux, build-macos, smoke-linux, build-windows\]/);
  assert.match(workflow, /node tools\/ci\/ci-rerun-macos\.js/);
  assert.match(workflow, /RETRY_ATTEMPT: \$\{\{ inputs\.retry_attempt \|\| '0' \}\}/);
  assert.match(workflow, /DISPATCH_REF: \$\{\{ github\.ref_name \}\}/);
  assert.match(workflow, /REUSE_RUN_ID: \$\{\{ inputs\.reuse_run_id \|\| github\.run_id \}\}/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch' && \(github\.ref == 'refs\/heads\/master' \|\| github\.ref_type == 'tag'\)/);
  assert.match(workflow, /build-windows:/);
  assert.match(workflow, /retry_macos_only:/);
  assert.match(workflow, /reuse_run_id:/);
  assert.match(workflow, /run-id: \$\{\{ inputs\.reuse_run_id \}\}/);
  assert.match(workflow, /if: needs\.plan\.outputs\.release == 'true' && inputs\.retry_macos_only != 'true'/);
});
