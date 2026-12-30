'use strict';

// 性能守卫：常驻宿主进程的轮询与 DOM 写入必须节流，写入后及时失效缓存。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemon = read('daemon.js');
const inject = read('inject.js');

function between(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `无法提取 ${from}`);
  return source.slice(start, end);
}

function load(source, from, to, tail) {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(between(source, from, to) + '\n' + tail, sandbox);
  return sandbox;
}

test('空闲轮询按低负载降频，生成或展开时提高频率', () => {
  const sandbox = load(inject, 'function usagePollGap() {', 'function syncConversationUsage(', 'this.gap = usagePollGap;');
  sandbox.conversationUsage = { state: null, popover: { hidden: true } };
  sandbox.wbsLiteModeActive = () => false;
  assert.equal(sandbox.gap(), 1600);
  sandbox.conversationUsage.state = { live: true };
  assert.equal(sandbox.gap(), 800);
  sandbox.conversationUsage.state = null;
  sandbox.wbsLiteModeActive = () => true;
  assert.equal(sandbox.gap(), 4000);
});

test('侧边栏映射指纹只在数据变化时改变', () => {
  const sandbox = load(inject, 'function mapsSignature(data) {', 'function refreshMaps() {', 'this.sig = mapsSignature;');
  sandbox.t = (text) => text;
  const data = { sessions: [{ id: 's1', cwd: '/a' }], spaces: [{ id: 'p1', path: '/a' }], sessionTitles: [{ id: 's1', title: 'A', cwd: '/a' }] };
  const base = sandbox.sig(data);
  assert.equal(sandbox.sig(JSON.parse(JSON.stringify(data))), base);
  const renamed = { ...data, sessions: [{ id: 's1', cwd: '/b' }] };
  assert.notEqual(sandbox.sig(renamed), base);
});

test('分组隐藏仅在状态变化时写 DOM 属性', () => {
  const sandbox = load(inject, 'function setHidden(el, hidden) {', 'function clearHidden() {', 'this.setHidden = setHidden;');
  const attrs = {};
  let writes = 0;
  const el = {
    style: { display: '' },
    getAttribute: (key) => (key in attrs ? attrs[key] : null),
    setAttribute: (key, value) => { attrs[key] = value; writes++; },
    removeAttribute: (key) => { delete attrs[key]; },
  };
  sandbox.setHidden(el, true);
  assert.equal(el.style.display, 'none');
  assert.equal(writes, 1);
  el.style.display = 'block';
  sandbox.setHidden(el, true);
  assert.equal(writes, 1, '已标记的行不再重复写属性');
  sandbox.setHidden(el, false);
  assert.equal(el.style.display, '');
  assert.equal(attrs['data-wbs-sg-hidden'], undefined);
});

test('折扣翻转探测按分钟收敛，8 天内探不到返回 0', () => {
  const sandbox = load(inject, 'var WBS_DISCOUNT_PROBE_STEP_MIN = 5;', 'function usageDiscountState(',
    'this.flip = function (rule, date) { return usageDiscountFlip(rule, date); };');
  const raw = Date.UTC(2026, 0, 1, 8, 0, 30);
  const base = Math.floor(raw / 60000) * 60000;
  const flipAt = base + 7 * 60000;
  const rule = { window: (date) => ({ active: date.getTime() < flipAt }) };
  assert.equal(sandbox.flip(rule, new Date(raw)), flipAt);
  assert.equal(sandbox.flip({ window: () => ({ active: true }) }, new Date(raw)), 0);
});

test('侧边栏映射缓存短时命中，会话写入立刻失效', () => {
  assert.match(daemon, /const SIDEBAR_MAPS_CACHE_MS = 15 \* 1000/);
  assert.match(between(daemon, 'function sqliteRun(', 'function sqliteTransaction('), /invalidateSidebarMapsCache\(\)/);
  assert.match(between(daemon, 'function sqliteTransaction(', 'function sqlParamAt('), /invalidateSidebarMapsCache\(\)/);
  assert.match(daemon, /nativeAuthBackupTimer\.unref && nativeAuthBackupTimer\.unref\(\)/);
});

test('页面隐藏时暂停 5 秒级轮询', () => {
  assert.match(inject, /document\.visibilityState === 'hidden'\) return;[\s\S]{0,240}?refresh\(\);/);
  assert.match(inject, /document\.visibilityState !== 'visible'\) return;[\s\S]{0,240}?pollSessionDirtySidebar\(\);/);
});
