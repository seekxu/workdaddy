'use strict';
// 会话任务列表窗口展示口径：账号行、执行范围、副标题、脱敏与补跑标记。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function sliceFn(name) {
  const marker = 'function ' + name + '(';
  const start = injectSource.indexOf(marker);
  assert.notEqual(start, -1, '找不到 ' + name);
  const next = /\n    function [A-Za-z0-9_]+\(/.exec(injectSource.slice(start + marker.length));
  assert.ok(next, name + ' 必须和下一个同级函数相邻');
  return injectSource.slice(start, start + marker.length + next.index);
}

const escapeHtml = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const makeEl = () => ({ innerHTML: '', textContent: '', hidden: false, disabled: false });

function createStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => { map.set(key, String(value)); } };
}

function renderWindow(options) {
  const maskEl = makeEl(), subEl = makeEl(), listEl = makeEl();
  const pane = { querySelector: (sel) => (sel === '#wbs-oat-mask' ? maskEl : null) };
  maskEl.querySelector = (sel) => ({ '#wbs-oat-sub': subEl, '#wbs-oat-list': listEl })[sel] || null;
  maskEl.querySelectorAll = () => [];
  const sandbox = {
    WBS_ACCOUNT_MASK_KEY: 'workdaddy.account.mask.workbuddy-cn', WBS_LANGUAGE: 'zh',
    localStorage: createStorage(options.mask === undefined ? {} : { 'workdaddy.account.mask.workbuddy-cn': options.mask }),
    esc: escapeHtml, escAttr: escapeHtml, officialTaskTr: (value) => String(value), sessionsPane: pane,
    sessionsState: {
      officialTasks: options.groups, officialAccounts: options.accounts || ACCOUNTS, accounts: options.localAccounts || [],
      officialTaskBusy: false, officialTaskExpanded: {}, officialTaskQuery: '', autoSyncAutomations: options.autoSyncAutomations !== false,
    },
  };
  vm.createContext(sandbox);
  const code = ['looksOfficiallyMasked', 'maskAccountName', 'maskAccountId', 'accountMaskOn', 'maskAccountLabel',
    'accountDisplayName', 'officialTaskAccountLabel', 'officialTaskTime', 'officialTaskScheduleText', 'renderOfficialTasks'].map(sliceFn).join('\n');
  vm.runInContext(code, sandbox);
  vm.runInContext('renderOfficialTasks();', sandbox);
  return { list: listEl.innerHTML, sub: subEl.innerHTML };
}

const ACCOUNTS = [{ uid: 'u1', name: '15512345678' }, { uid: 'u2', name: '小明的备用号' }];
const GROUPS = [{
  id: 'g1', name: '每天早上汇总', scope: 'per-account', scopeOverride: true, scheduleType: 'rrule',
  rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', nextRunAt: Date.UTC(2026, 11, 13, 1, 0), running: false, isNew: false,
  accounts: [{ uid: 'u1', nextRunAt: Date.UTC(2026, 11, 13, 1, 0) }, { uid: 'u2', nextRunAt: Date.UTC(2026, 11, 12, 1, 0) }],
}];

test('账号行只显示账号名，范围只有两个选项，副标题只报数量', () => {
  const { list, sub } = renderWindow({ groups: GROUPS, mask: '0' });
  assert.match(list, /15512345678/); assert.match(list, /小明的备用号/);
  assert.doesNotMatch(list, /wbs-oat-acc-time|is-behind|未安排|data-oat-reset|单独设置/, '不再重复时间或渲染跟随默认');
  assert.match(list, /wbs-oat-chip is-next/, '下次执行时间仍在上面的信息行');
  assert.match(list, /data-oat-scope="per-account"/); assert.match(list, /data-oat-scope="once"/);
  assert.doesNotMatch(sub, /·|只跑一次/);
  assert.match(sub, /共 1 个任务/);
});

test('脱敏跟随账号页开关，优先本地账号口径，官方脱敏不再脱一层', () => {
  assert.match(renderWindow({ groups: GROUPS, mask: '0' }).list, /15512345678/);
  const on = renderWindow({ groups: GROUPS, mask: '1' }).list;
  assert.match(on, /155\*\*\*\*5678/); assert.match(on, /小\*\*\*\*号/); assert.doesNotMatch(on, /15512345678/);
  assert.match(renderWindow({ groups: GROUPS }).list, /15512345678/, '没有记录默认不脱敏');

  const localAccounts = [
    { uid: 'u1', note: '工作号', phone: '15512345678', nickname: '151****6231' },
    { uid: 'u2', phone: '13800001111', nickname: '个人号' },
  ];
  const groups = [{ id: 'g3', name: '任务', scope: 'per-account', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', accounts: [{ uid: 'u1' }, { uid: 'u2' }] }];
  const plain = renderWindow({ groups, localAccounts, mask: '0' }).list;
  assert.match(plain, /工作号/); assert.match(plain, /13800001111/); assert.doesNotMatch(plain, /151\*\*\*\*6231/);
  const masked = renderWindow({ groups, localAccounts, mask: '1' }).list;
  assert.match(masked, /工\*号/); assert.match(masked, /138\*\*\*\*1111/);

  const once = [{ id: 'g2', name: '任务', scope: 'once', scheduleType: 'once', scheduledAt: Date.UTC(2026, 11, 14, 1, 0), accounts: [{ uid: 'u9' }] }];
  assert.match(renderWindow({ groups: once, accounts: [{ uid: 'u9', name: '178****2089' }], mask: '1' }).list, /178\*\*\*\*2089/);
});

test('执行范围只有两个取值，空值按每账号提交', () => {
  let body = null, message = '';
  const state = { officialTaskBusy: false };
  const sandbox = {
    sessionsState: state, renderOfficialTasks() {},
    finishOfficialTaskChange(text) { message = text; state.officialTaskBusy = false; },
    api(url, options) { body = JSON.parse(options.body); return { then(fn) { fn({}); return { catch() {} }; }, catch() {} }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceFn('setOfficialTaskScope'), sandbox);
  sandbox.setOfficialTaskScope('g1', '');
  assert.deepEqual([body.scope, message], ['per-account', '已改为每账号执行一次']);
  sandbox.setOfficialTaskScope('g1', 'once');
  assert.deepEqual([body.scope, message], ['once', '已改为只跑一次']);
});

test('已补跑任务显示补跑标记并隐藏补跑按钮，确认文案限制同周期一次', () => {
  const missedAt = Date.UTC(2026, 11, 15, 1, 0);
  const missed = { ...GROUPS[0], missed: true, missedAt, rerunBlocked: false };
  assert.match(renderWindow({ groups: [missed], mask: '0' }).list, /data-oat-run="g1"/);
  const blocked = renderWindow({ groups: [{ ...missed, rerunBlocked: true, manualRerunAt: Date.UTC(2026, 11, 15, 2, 0) }], mask: '0' }).list;
  assert.match(blocked, /is-rerun/); assert.match(blocked, /已补跑/); assert.doesNotMatch(blocked, /data-oat-run/);
  assert.match(injectSource, /把下次执行时间改到现在 客户端会尽快执行一次 同一周期只补跑一次/);
  assert.match(injectSource, /'同一周期只补跑一次': 'A missed slot can only be rerun once'/);
});
