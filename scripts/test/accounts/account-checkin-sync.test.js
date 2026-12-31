'use strict';

// 跨天签到同步：开启签到自动化时批量刷新所有未知账号，不能只让当前账号立刻变成已签到。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemon = read('daemon.js');
const inject = read('inject.js');

function loadRefresh(sandbox, data, syncResponse) {
  const start = inject.indexOf('    function refresh() {\n      if (!CAPS.accounts) {');
  const end = inject.indexOf('    function updateAccountSummary() {', start);
  assert.ok(start > 0 && end > start, '账号刷新函数必须可定位');
  const calls = { urls: [], bodies: [], updates: [] };
  Object.assign(sandbox, {
    calls,
    CAPS: { accounts: true, checkin: true },
    root: { querySelector: () => null },
    alive: true,
    state: { dailyProgressForceNext: false, creditRunId: 0, activityRunId: 0, accountRefreshId: 0, accounts: [] },
    __accountsData: data,
    __syncResponse: syncResponse,
    api: (url, opts) => {
      calls.urls.push(url);
      if (opts && opts.body) calls.bodies.push(JSON.parse(opts.body));
      if (url === '/api/accounts') return Promise.resolve(sandbox.__accountsData);
      if (url === '/api/accounts/checkin-sync') return Promise.resolve(sandbox.__syncResponse);
      return Promise.resolve({ ok: true });
    },
    render: (payload) => { sandbox.state.accounts = payload.accounts.map((item) => Object.assign({}, item)); },
    refreshPersonaNotice: () => {},
    updateCheckinCells: (accounts) => { calls.updates.push(JSON.parse(JSON.stringify(accounts))); },
    fetchCreditsForAccounts: () => {}, fetchActivityForAccounts: () => {},
    fetchDailyProgressForAccounts: () => {}, pollActiveSessionCopyNotice: () => {},
    String, Object, Array, JSON, Promise,
  });
  vm.createContext(sandbox);
  vm.runInContext(inject.slice(start, end), sandbox);
  return sandbox;
}

test('面板：跨天后自动化开启时批量同步所有未知签到账号并刷新卡片', async () => {
  const sandbox = loadRefresh({}, {
    checkinAutomationEnabled: true,
    current: { uid: 'u1' },
    accounts: [{ uid: 'u1', nickname: '当前账号' }, { uid: 'u2', nickname: '备用账号' }],
  }, {
    ok: true,
    results: [
      { uid: 'u1', ok: true, inactive: false, code: 0, message: 'OK' },
      { uid: 'u2', ok: true, inactive: false, code: 0, message: 'OK' },
    ],
  });
  await sandbox.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const syncIndex = sandbox.calls.urls.indexOf('/api/accounts/checkin-sync');
  assert.ok(syncIndex >= 0, '未知签到状态必须触发同步');
  assert.deepEqual(sandbox.calls.bodies[0], { uids: ['u1', 'u2'] });
  assert.equal(sandbox.calls.updates.length, 1);
  assert.deepEqual(sandbox.calls.updates[0].map((item) => [item.uid, item.checkin.ok]), [['u1', true], ['u2', true]]);
});

test('面板：自动化关闭时仍只同步当前账号，不擅自请求其它账号', async () => {
  const sandbox = loadRefresh({}, {
    checkinAutomationEnabled: false,
    current: { uid: 'u1' },
    accounts: [{ uid: 'u1', nickname: '当前账号' }, { uid: 'u2', nickname: '备用账号' }],
  }, {
    ok: true,
    result: { uid: 'u1', ok: true, inactive: false, code: 0, message: 'OK' },
  });
  await sandbox.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(sandbox.calls.urls.includes('/api/accounts/checkin-sync'));
  assert.deepEqual(sandbox.calls.bodies[0], {});
  assert.equal(sandbox.calls.updates.length, 1);
  assert.deepEqual(sandbox.calls.updates[0].map((item) => item.uid), ['u1']);
});

test('daemon：批量签到同步仅在开启签到自动化时允许其它账号', async () => {
  const start = daemon.indexOf("if (req.method === 'POST' && p === '/api/accounts/checkin-sync') {");
  const end = daemon.indexOf('  // Renderer reports only the structured model-rate-limit fields.', start);
  assert.ok(start > 0 && end > start, '签到同步路由必须可定位');
  const calls = { claimed: [], notified: 0 };
  let automationEnabled = false;
  const sandbox = {
    PROFILE: { capabilities: { accounts: true, checkin: true } },
    currentAccount: () => ({ uid: 'u1' }),
    listAccountsWithRuntimeTokenCache: () => [{ uid: 'u1' }, { uid: 'u2' }, { uid: 'u3', authRejected: true }],
    readCurrentAutomations: () => [{ enabled: automationEnabled, steps: [{ op: 'account.checkin' }] }],
    stepsContainCheckin: (steps) => steps.some((step) => step.op === 'account.checkin'),
    claimDailyForUid: async (uid) => { calls.claimed.push(uid); return { uid, ok: true, code: 0, message: 'OK' }; },
    notifyAccountsUpdated: () => { calls.notified += 1; },
    __body: null,
    readBody: async () => sandbox.__body,
  };
  vm.createContext(sandbox);
  const block = vm.runInContext(
    `(async function (req, res, p, json) {\n${daemon.slice(start, end)}\n})`,
    sandbox,
  );
  const invoke = async (payload) => {
    sandbox.__body = payload;
    let status = 0; let response = null;
    await block({ method: 'POST' }, {}, '/api/accounts/checkin-sync', (_res, code, obj) => { status = code; response = obj; return code; });
    return { status, response };
  };
  const denied = await invoke({ uids: ['u1', 'u2'] });
  assert.equal(denied.status, 400);
  assert.match(denied.response.error, /仅支持同步当前账号/);
  assert.deepEqual(calls.claimed, []);

  automationEnabled = true;
  const allowed = await invoke({ uids: ['u1', 'u2', 'u3'] });
  assert.equal(allowed.status, 200);
  assert.deepEqual(calls.claimed.sort(), ['u1', 'u2']);
  assert.equal(allowed.response.results.length, 3);
  assert.deepEqual(
    JSON.parse(JSON.stringify(allowed.response.results.map((item) => [item.uid, item.ok]))),
    [['u1', true], ['u2', true], ['u3', false]],
  );
  assert.equal(calls.notified, 1);

  const singleOther = await invoke({ uid: 'u2' });
  assert.equal(singleOther.status, 400);
  assert.match(singleOther.response.error, /仅支持当前账号/);
});
