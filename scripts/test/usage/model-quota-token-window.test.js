'use strict';
// 模型额度 token 统计：24 小时窗口扫描（子智能体按父会话归属）与当日 token 累加换算比。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { scanTokenWindow } = require('../../token-stats.js');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-token-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'projects', 'demo'), { recursive: true });
  return root;
}

function usageLine({ sessionId, timestamp, input, output, model }) {
  return JSON.stringify({ type: 'message', id: 'msg-' + timestamp, sessionId, timestamp, model,
    message: { role: 'assistant', usage: { input_tokens: input, output_tokens: output } } });
}

function writeFile(root, relative, lines) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function scan(root, overrides = {}) {
  return scanTokenWindow(root, { from: NOW - 2 * HOUR, to: NOW, now: NOW,
    accountOptions: [{ uid: 'account-a' }], sessionAccounts: { 'session-a': 'account-a' }, ...overrides });
}

test('24 小时窗口左闭右开，只汇总窗口内记录', (t) => {
  const root = tempRoot(t);
  writeFile(root, path.join('projects', 'demo', 'session-a.jsonl'), [
    usageLine({ sessionId: 'session-a', timestamp: NOW - HOUR, input: 100, output: 10, model: 'deepseek-v4.1-flash' }),
    usageLine({ sessionId: 'session-a', timestamp: NOW - 30 * HOUR, input: 999, output: 99, model: 'deepseek-v4.1-flash' }),
    usageLine({ sessionId: 'session-a', timestamp: NOW - 2 * HOUR, input: 20, output: 2, model: 'step-5' }),
  ]);
  const stats = scan(root);
  assert.equal(stats.models.length, 2);
  const deepseek = stats.models.find((row) => row.model === 'deepseek-v4.1-flash');
  assert.deepEqual([deepseek.input, deepseek.output, deepseek.total, deepseek.calls], [100, 10, 110, 1]);
  assert.equal(stats.models.find((row) => row.model === 'step-5').total, 22);
  assert.equal(stats.total, 132);
});
test('子智能体消耗按父会话归属并计入模型额度', (t) => {
  const root = tempRoot(t);
  writeFile(root, path.join('projects', 'demo', 'session-a.jsonl'), [
    usageLine({ sessionId: 'session-a', timestamp: NOW - HOUR, input: 100, output: 10, model: 'deepseek-v4.1-flash' }),
  ]);
  writeFile(root, path.join('projects', 'demo', 'session-a', 'subagents', 'agent-1.jsonl'), [
    usageLine({ sessionId: 'agent-1', timestamp: NOW - 30 * 60 * 1000, input: 50, output: 5, model: 'deepseek-v4.1-flash' }),
    usageLine({ sessionId: 'agent-1', timestamp: NOW - 20 * 60 * 1000, input: 40, output: 4, model: 'step-5' }),
  ]);
  const stats = scan(root);
  const deepseek = stats.models.find((row) => row.model === 'deepseek-v4.1-flash');
  assert.deepEqual([deepseek.total, deepseek.calls], [165, 2]);
  assert.equal(stats.models.find((row) => row.model === 'step-5').total, 44);
});
test('按账号过滤只汇总目标账号', (t) => {
  const root = tempRoot(t);
  writeFile(root, path.join('projects', 'demo', 'session-a.jsonl'), [
    usageLine({ sessionId: 'session-a', timestamp: NOW - HOUR, input: 100, output: 10, model: 'deepseek-v4.1-flash' }),
  ]);
  writeFile(root, path.join('projects', 'demo', 'session-b.jsonl'), [
    usageLine({ sessionId: 'session-b', timestamp: NOW - HOUR, input: 300, output: 30, model: 'deepseek-v4.1-flash' }),
  ]);
  const options = { accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    sessionAccounts: { 'session-a': 'account-a', 'session-b': 'account-b' } };
  assert.equal(scan(root, { ...options, account: 'account-a' }).total, 110);
  assert.equal(scan(root, { ...options, account: 'account-b' }).total, 330);
  const none = scan(root, { ...options, account: 'account-c' });
  assert.deepEqual([none.models, none.total], [[], 0]);
});
test('窗口参数非法时返回空结果不抛异常', (t) => {
  const root = tempRoot(t);
  for (const options of [{ from: NOW, to: NOW }, { from: NOW, to: NOW - 1000 }, {}]) {
    assert.deepEqual(scanTokenWindow(root, options), { models: [], total: 0 });
  }
});

// 模型额度悬浮条的 token 换算比要取账号当日该模型的实际累加，而不是当前会话记账。
// 锁定四件事：按账号过滤扫描、按归一名累加（别名合并）、同一账号同一天走缓存、
// 读取失败降级为空表让展示层只给积分。
const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function dayTokensModule(state) {
  const start = daemonSource.indexOf('const MODEL_QUOTA_DAY_TOKENS_TTL_MS =');
  const end = daemonSource.indexOf('async function resolveModelQuotaForCurrentAccount()', start);
  assert.ok(start > 0 && end > start, '守护进程必须保留当日 token 累加函数');
  const sandbox = {
    Date, Math, Number, String, Array, Object, Map, Promise,
    log: () => {},
    DATA_DIR: 'data',
    PROFILE: { dataRoot: 'root' },
    path,
    listAccounts: () => [],
    codeBuddyFiles: null,
    codeBuddyForeignOwnerIds: () => [],
    sqliteQuery: async () => [],
    tokenOwnerPeriods: async () => null,
    tokenRequestOwners: async () => null,
    tokenLineageOwners: () => null,
    scanTokenStatsCached: async (root, options) => {
      state.calls = (state.calls || 0) + 1;
      state.lastOptions = options;
      return { models: state.models || [] };
    },
    modelQuotaMatchKey: (value) => String(value === undefined || value === null ? '' : value)
      .toLowerCase().replace(/[^a-z0-9]+/g, ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return sandbox;
}

test('当日 token 按账号过滤扫描，并按归一名累加模型别名', async () => {
  const state = {
    models: [
      { model: 'DeepSeek-V4.1-Flash', total: 300 },
      { model: 'deepseek-v4.1-flash', total: 200 },
      { model: 'hy4flash-free', total: 50 },
      { model: '', total: 999 },
    ],
  };
  const s = dayTokensModule(state);
  const byKey = await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  assert.equal(state.lastOptions.account, 'uid-a', '按当前账号过滤，不把别的账号 token 算进来');
  assert.equal(state.lastOptions.days, 1, '只取当日');
  assert.equal(byKey.get('deepseekv41flash'), 500, '大小写与连字符归一后合并到同一模型');
  assert.equal(byKey.get('hy4flashfree'), 50);
  assert.equal(byKey.has(''), false, '没有模型名的记录不归属');
});

test('同一账号同一天走缓存，换账号或换天重扫', async () => {
  const state = { models: [{ model: 'm', total: 10 }] };
  const s = dayTokensModule(state);
  await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  assert.equal(state.calls, 1, '同账号同天命中缓存');
  await s.modelQuotaDayTokenTotals('uid-b', '2026-12-15');
  assert.equal(state.calls, 2, '换账号重扫');
  await s.modelQuotaDayTokenTotals('uid-b', '2026-12-16');
  assert.equal(state.calls, 3, '换天重扫');
});

test('读不到模型数据时降级为空表，不中断额度接口，也不编 token 累加', async () => {
  const state = { models: null };
  const s = dayTokensModule(state);
  const byKey = await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  assert.equal(byKey.size, 0, '读不到数据返回空表，展示层据此只给积分');
});
