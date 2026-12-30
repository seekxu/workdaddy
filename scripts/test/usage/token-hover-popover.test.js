'use strict';

// 自动续期悬浮详情：样式分区与状态着色、触发格手指光标、账号设置悬浮开关与导出偏好。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../../lib.js');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function runInSandbox(code, globals) {
  const sandbox = Object.assign({ Date, Math, Number, String, Object, Array, RegExp, console }, globals || {});
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

test('自动续期悬浮开关默认开启，存 0 后关闭', () => {
  const fn = /function tokenDetailHoverEnabled\(\) \{[\s\S]*?\n    \}/.exec(injectSource);
  assert.ok(fn, '找不到自动续期悬浮开关');
  const key = 'workdaddy.account.tokenDetailHover.p';
  assert.equal(runInSandbox(fn[0], { WBS_TOKEN_DETAIL_HOVER_KEY: key, localStorage: { getItem: (k) => (k === key ? '0' : null) } })
    .tokenDetailHoverEnabled(), false);
  assert.equal(runInSandbox(fn[0], { WBS_TOKEN_DETAIL_HOVER_KEY: key, localStorage: { getItem: () => null } })
    .tokenDetailHoverEnabled(), true);
  assert.equal(runInSandbox(fn[0], { WBS_TOKEN_DETAIL_HOVER_KEY: key, localStorage: { getItem: () => { throw new Error('denied'); } } })
    .tokenDetailHoverEnabled(), true, '读取本地存储失败时保持默认开启');
});

test('关闭自动续期悬浮后不再弹出详情，开启时正常弹出', () => {
  const start = injectSource.indexOf('var tokenTooltipCell = null;');
  const end = injectSource.indexOf('\n    if (accountsPane) {', start);
  assert.ok(start > 0 && end > start, '找不到有效期悬浮详情逻辑');
  const source = injectSource.slice(start, end);
  const run = (enabled) => {
    const shown = [];
    const box = runInSandbox(source, {
      statusPopoverOwner: null,
      state: { accounts: [{ uid: 'u1' }] },
      tokenDetailHoverEnabled: () => enabled,
      tokenDetailHtml: (account) => '<div>' + account.uid + '</div>',
      showStatusPopover: (cell, html, kind, placement) => { shown.push({ html, kind, placement }); },
      hideStatusPopover: () => {},
    });
    const cell = { getAttribute: (name) => (name === 'data-token-uid' ? 'u1' : null) };
    box.showTokenTooltip(cell);
    return { box, shown, cell };
  };
  const disabled = run(false);
  assert.equal(disabled.shown.length, 0);
  assert.equal(disabled.box.tokenTooltipCell, null);
  const enabled = run(true);
  assert.equal(enabled.shown.length, 1);
  assert.deepEqual(enabled.shown[0], { html: '<div>u1</div>', kind: 'token', placement: 'above' });
  assert.equal(enabled.box.tokenTooltipCell, enabled.cell);
});

test('关闭开关时根节点标记悬浮关闭状态，供光标与交互样式使用', () => {
  const fn = /function applyTokenHoverState\(\) \{[\s\S]*?\n    \}/.exec(injectSource);
  assert.ok(fn, '找不到自动续期悬浮状态应用函数');
  const run = (enabled) => {
    let toggled = null;
    const root = { classList: { toggle: (name, on) => { toggled = { name, on }; } } };
    runInSandbox(fn[0], { root, tokenDetailHoverEnabled: () => enabled }).applyTokenHoverState();
    return toggled;
  };
  assert.deepEqual(run(false), { name: 'wbs-acct-token-hover-off', on: true });
  assert.deepEqual(run(true), { name: 'wbs-acct-token-hover-off', on: false });
});

test('自动续期悬浮详情新样式：分区卡片、状态着色与触发格手指光标', () => {
  assert.match(injectSource, /\.wbs-status-popover\.is-token\{width:300px;max-width:calc\(100vw - 16px\);padding:0;border-radius:12px\}/);
  assert.match(injectSource, /\.wbs-token-tip \.wbs-daily-popover-head\{[^}]*padding:11px 14px 10px;border-bottom:1px solid/);
  assert.match(injectSource, /\.wbs-token-tip-rows\{padding:2px 14px 6px\}/);
  assert.match(injectSource, /\.wbs-token-tip-row\+\.wbs-token-tip-row\{border-top:1px solid/);
  assert.match(injectSource, /\.wbs-token-tip-row b\{[^}]*font-variant-numeric:tabular-nums/);
  assert.match(injectSource, /\.wbs-token-tip-row\.is-warn b\{color:#f53f3f\}/);
  assert.match(injectSource, /\.wbs-token-tip-row\.is-ok b\{color:#1f7a45\}/);
  assert.match(injectSource, /\.wbs-token-cell,\.wbs-token-cell \*\{cursor:pointer\}/);
  assert.match(injectSource, /\.wbs-root\.wbs-acct-token-hover-off \.wbs-token-cell,\.wbs-root\.wbs-acct-token-hover-off \.wbs-token-cell \*\{cursor:default\}/);
});

test('账号设置悬浮窗口新增自动续期开关，保存时落盘并收起已显示的详情', () => {
  const modalStart = injectSource.indexOf('function openAccountOrderModal() {');
  const modalEnd = injectSource.indexOf('function setupCreditSummary() {');
  assert.ok(modalStart > 0 && modalEnd > modalStart, '找不到账号设置弹窗');
  const body = injectSource.slice(modalStart, modalEnd);
  assert.match(body, /<span>鼠标悬浮显示自动续期<\/span>/);
  assert.match(body, /data-token-detail-hover/);
  assert.match(body, /mask\.querySelector\('\[data-token-detail-hover\]'\)\.checked = tokenDetailHoverEnabled\(\)/);
  assert.match(body, /var tokenHover = mask\.querySelector\('\[data-token-detail-hover\]'\)\.checked/);
  assert.match(body, /localStorage\.setItem\(WBS_TOKEN_DETAIL_HOVER_KEY, tokenHover \? '1' : '0'\)/);
  assert.match(body, /applyTokenHoverState\(\)/);
  assert.match(body, /if \(!tokenHover\) hideTokenTooltip\(\)/);
});

test('导出设置偏好白名单接受自动续期悬浮开关，拒绝未知字段', () => {
  assert.deepEqual(lib.normalizeSyncPreferences({ tokenDetailHover: false, bad: 1 }), { tokenDetailHover: false });
  assert.deepEqual(lib.normalizeSyncPreferences({ tokenDetailHover: '0' }), {});
  assert.match(injectSource, /prefs\.tokenDetailHover = !!tokenDetailHoverEnabled\(\)/);
  assert.match(injectSource, /localStorage\.setItem\(WBS_TOKEN_DETAIL_HOVER_KEY, prefs\.tokenDetailHover \? '1' : '0'\)/);
});
