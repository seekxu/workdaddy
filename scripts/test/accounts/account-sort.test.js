'use strict';

// 账号列表排序：置顶与过期分组、积分过期与存量两种口径、后台刷新保序。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return injectSource.slice(start, end);
}

const SORT_SOURCE = slice('function nearestCreditExpiry(account) {', 'function reorderAccountCards() {');
const DAY = 24 * 3600 * 1000;
const NOW = Date.now();

function makeAccounts() {
  return [
    { uid: 'far', credits: 100, creditSegments: [{ remaining: 100, expiresAt: NOW + 30 * DAY }] },
    { uid: 'soon', credits: 50, creditSegments: [{ remaining: 50, expiresAt: NOW + 2 * DAY }] },
    { uid: 'rich', credits: 900, creditSegments: [{ remaining: 900, expiresAt: NOW + 60 * DAY }] },
    { uid: 'no-expiry', credits: 10, creditSegments: [{ remaining: 10, expiresAt: null }] },
    { uid: 'unlimited', creditUnlimited: true, creditSegments: [] },
    { uid: 'expired', credits: null, creditSegments: [], identityExpired: true },
  ];
}

function loadSort() {
  const state = { accounts: [], current: null, accountSortMode: 'expiry' };
  const sandbox = { state, isIdentityExpired: (account) => !!(account && account.identityExpired), console };
  vm.createContext(sandbox);
  vm.runInContext(SORT_SOURCE, sandbox);
  return { state, sandbox };
}

function sort(accounts, opts = {}) {
  const { state, sandbox } = loadSort();
  state.accounts = accounts.slice();
  state.current = opts.current ? { uid: opts.current } : null;
  state.accountSortMode = opts.mode === 'stock' ? 'stock' : 'expiry';
  sandbox.sortAccountsByCreditExpiry(opts.preserveOrder === true);
  return state.accounts.map((account) => account.uid);
}

test('默认积分过期排序与积分存量排序', () => {
  assert.deepEqual(sort(makeAccounts()), ['soon', 'far', 'rich', 'no-expiry', 'unlimited', 'expired']);
  assert.deepEqual(sort(makeAccounts(), { mode: 'stock' }), ['unlimited', 'rich', 'far', 'soon', 'no-expiry', 'expired']);
});

test('当前账号始终置顶，后台刷新只分组不重排', () => {
  assert.equal(sort(makeAccounts(), { current: 'rich' })[0], 'rich');
  assert.equal(sort(makeAccounts(), { current: 'soon', mode: 'stock' })[0], 'soon');
  assert.deepEqual(sort(makeAccounts(), { current: 'expired', mode: 'stock' }), ['expired', 'unlimited', 'rich', 'far', 'soon', 'no-expiry']);
  assert.deepEqual(sort(makeAccounts(), { preserveOrder: true, current: 'no-expiry' }), ['no-expiry', 'far', 'soon', 'rich', 'unlimited', 'expired']);
});

test('积分存量取值：不限量最大，读不到余额排最后', () => {
  const { sandbox } = loadSort();
  assert.equal(sandbox.accountCreditStock({ creditUnlimited: true }), Infinity);
  assert.equal(sandbox.accountCreditStock({ credits: 12.5 }), 12.5);
  assert.equal(sandbox.accountCreditStock({ credits: 0 }), 0);
  for (const account of [{ credits: null }, {}, null]) assert.equal(sandbox.accountCreditStock(account), -1);
});

test('账号页不再认固定顺序，账号设置里也不再有排序控件', () => {
  const accounts = makeAccounts();
  accounts.forEach((account, index) => { account.sort = accounts.length - index; });
  assert.deepEqual(sort(accounts, { accountOrder: { mode: 'fixed' } }), ['soon', 'far', 'rich', 'no-expiry', 'unlimited', 'expired']);
  for (const re of [/name="wbs-account-order"/, /data-fixed-order/, /wbs-account-order-row|wbs-account-order-list/, /api\('\/api\/accounts\/order'/, /state\.accountOrder/]) {
    assert.doesNotMatch(injectSource, re);
  }
});

test('排序口径在英文界面有对应译文', () => {
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  for (const value of ['积分过期排序', '积分存量排序', '排序方式']) assert.doesNotMatch(sandbox.wbsTranslateString(value, 'en'), /[\u4e00-\u9fff]/);
});
