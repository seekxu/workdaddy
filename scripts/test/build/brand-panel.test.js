'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { brandPanelSource, invalidHeaderNames, protectedTokens } = require('../../../tools/build/brand-panel.js');

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

// 回归背景（2026-12-10 实机）：打包期把 inject.js 整体做 re.sub('WorkDaddy' -> brand)，
// 结果 WorkDaddy AI 包里 'X-WorkDaddy-Token' 变成 'X-WorkDaddy AI-Token'。HTTP 头名
// 不允许空格，Chromium 抛 "Failed to execute 'fetch' on 'Window': Invalid name"，
// 面板所有接口全挂；CodeDaddy 包头名漂移成 'X-CodeDaddy-Token'，daemon 全部 401。

test('品牌名带空格时，协议头名必须原样保留', () => {
  const source = "headers: { 'content-type': 'application/json', 'X-WorkDaddy-Token': WBS_API_TOKEN }";
  const result = brandPanelSource(source, { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' });
  assert.match(result.text, /'X-WorkDaddy-Token'/);
  assert.doesNotMatch(result.text, /X-WorkDaddy AI-Token/);
  assert.deepEqual(invalidHeaderNames(result.text), []);
});

test('响应头名 X-WorkDaddy-Count 同样保留', () => {
  const source = "Number(r.headers.get('X-WorkDaddy-Count') || 0)";
  const result = brandPanelSource(source, { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' });
  assert.match(result.text, /'X-WorkDaddy-Count'/);
  assert.deepEqual(invalidHeaderNames(result.text), []);
});

test('展示文案换成品牌名，仓库关键词不被改写', () => {
  const source = "'WorkDaddy 主题' + '通过 WorkDaddy 启动' + 'WorkDaddyAutomationRepository'";
  const result = brandPanelSource(source, { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' });
  assert.match(result.text, /'WorkDaddy AI 主题'/);
  assert.match(result.text, /'通过 WorkDaddy AI 启动'/);
  assert.match(result.text, /'WorkDaddyAutomationRepository'/);
});

test('已经写成完整品牌名的文案不会叠加成两个品牌', () => {
  const source = "'WorkDaddy AI 主题'";
  const result = brandPanelSource(source, { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' });
  assert.equal(result.text, "'WorkDaddy AI 主题'");
});

test('面板自有的导出文件名按品牌改名（不与 daemon 约定，允许替换）', () => {
  const source = "'WorkDaddy-tasks.zip'";
  const result = brandPanelSource(source, { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' });
  assert.equal(result.text, "'WorkDaddy AI-tasks.zip'");
});

test('CodeDaddy 包不引入 WorkDaddy 头名漂移', () => {
  const source = "'X-WorkDaddy-Token' + 'WorkDaddy 主题'";
  const result = brandPanelSource(source, { base: 'CodeDaddy', brand: 'CodeDaddy' });
  assert.match(result.text, /'X-WorkDaddy-Token'/);
  assert.doesNotMatch(result.text, /X-CodeDaddy-Token/);
  assert.match(result.text, /'CodeDaddy 主题'/);
});

test('替换后若出现非法头名必须抛错，而不是产出残包', () => {
  assert.deepEqual(invalidHeaderNames("'X-WorkDaddy AI-Token'"), ['X-WorkDaddy AI-Token']);
  assert.throws(
    () => brandPanelSource("headers: { 'X-WorkDaddy Token': 1 }", { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' }),
    /非法 HTTP 头名/,
  );
});

test('brand 为空或默认包直接跳过', () => {
  assert.throws(() => brandPanelSource('WorkDaddy', { base: 'WorkDaddyAI', brand: '  ' }), /brand 不能为空/);
  const untouched = brandPanelSource("'WorkDaddy 主题'", { base: 'WorkDaddy', brand: 'WorkDaddy' });
  assert.equal(untouched.changed, false);
  assert.equal(untouched.text, "'WorkDaddy 主题'");
});

test('真实 inject.js 品牌化后头名集合不变（回归守卫）', () => {
  const source = readSource('inject.js');
  assert.ok(source.includes("'X-WorkDaddy-Token'"), 'inject.js 应使用 X-WorkDaddy-Token');
  const result = brandPanelSource(source, { base: 'WorkDaddyAI', brand: 'WorkDaddy AI' });
  assert.equal(result.changed, true);
  // 头名一个都不能少、一个都不能变
  for (const token of ['X-WorkDaddy-Token', 'X-WorkDaddy-Count']) {
    assert.ok(result.text.includes("'" + token + "'"), token + ' 应原样保留');
  }
  assert.deepEqual(invalidHeaderNames(result.text), []);
  // 展示文案确实被换掉了，否则这条守卫等于没测品牌化本身
  assert.ok(result.text.includes('WorkDaddy AI 主题'), '展示文案应已品牌化');
  // 保护的协议标识应当包含两个头名 + 仓库关键词
  assert.ok(protectedTokens(source).includes('WorkDaddyAutomationRepository'));
});
