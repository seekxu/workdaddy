'use strict';
// 更新页版本说明来自 Release 正文的 Markdown：验证标题、列表、行内样式、链接、代码块与转义安全。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '');
const escAttr = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function loadRenderer() {
  const start = injectSource.indexOf('function isUpdateNoteNoise(');
  const end = injectSource.indexOf('// 手动下载兜底', start);
  assert.ok(start > 0 && end > start, '更新说明 Markdown 渲染函数必须可定位');
  const sandbox = { escAttr, Array, String };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.renderUpdateNotesHtml = renderUpdateNotesHtml;', sandbox);
  return sandbox.renderUpdateNotesHtml;
}

test('更新说明按 Markdown 渲染标题、列表、行内样式与链接', () => {
  const render = loadRenderer();
  const markdown = [
    '# v5.2.0.21',
    '',
    '## 更新',
    '',
    '- 新增 **手动下载** 按钮，详见 [发布页](https://cnb.cool/iseekxu/workdaddy/-/releases)',
    '- 修复 `update-service.js` 的下载问题',
    '- SHA256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    '- https://example.com/full-changelog',
    '',
    '## 修复',
    '',
    '1. 第一项修复',
    '> 这是一条提示',
    '',
    '## 安全警告',
    '',
    '请勿运行 Issue 评论区中混淆域名的远程执行脚本',
  ].join('\n');
  const html = render(markdown, ['发布时间 2026-12-26 09:00', '安装包 WorkDaddy-CN-Setup-5.2.0.21.exe 12.0 MB']);
  assert.match(html, /<div class="wbs-update-notes-meta">[\s\S]*发布时间 2026-12-26 09:00[\s\S]*安装包 WorkDaddy-CN-Setup-5\.2\.0\.21\.exe 12\.0 MB[\s\S]*<\/div>/);
  assert.match(html, /<div class="wbs-update-notes-heading">更新<\/div>/, '二级标题渲染为小节标题');
  assert.match(html, /<div class="wbs-update-notes-heading">修复<\/div>/);
  assert.match(html, /<div class="wbs-update-notes-heading wbs-update-notes-heading-warn">安全警告<\/div>/, '安全警告标题使用警示样式');
  assert.match(html, /<div class="wbs-update-notes-line">请勿运行 Issue 评论区中混淆域名的远程执行脚本<\/div>/);
  assert.doesNotMatch(html, /wbs-update-notes-heading">v5\.2\.0\.21</, '一级版本号标题与卡片标题重复时不显示');
  assert.match(html, /<div class="wbs-update-notes-item">新增 <strong class="wbs-update-notes-strong">手动下载<\/strong> 按钮/);
  assert.match(html, /<a class="wbs-update-notes-link" href="https:\/\/cnb\.cool\/iseekxu\/workdaddy\/-\/releases" target="_blank" rel="noopener noreferrer">发布页<\/a>/);
  assert.match(html, /<code class="wbs-update-notes-code">update-service\.js<\/code>/);
  assert.match(html, /<div class="wbs-update-notes-item wbs-update-notes-ordered"><span class="wbs-update-notes-index">1\.<\/span>第一项修复<\/div>/);
  assert.match(html, /<div class="wbs-update-notes-quote">这是一条提示<\/div>/);
  assert.doesNotMatch(html, /SHA256|0123456789abcdef|example\.com/, '校验值、纯链接与自动生成说明行继续过滤');
});

test('更新说明转义原始 HTML 并只生成白名单标签', () => {
  const render = loadRenderer();
  const html = render('<img src=x onerror=alert(1)> **a<b** `x<y`', []);
  assert.doesNotMatch(html, /<img/i, '原始 HTML 标签必须转义');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<strong class="wbs-update-notes-strong">a&lt;b<\/strong>/);
  assert.match(html, /<code class="wbs-update-notes-code">x&lt;y<\/code>/);
  assert.match(html, /^<div class="wbs-update-notes-line">/, '普通段落渲染为正文行');
});

test('围栏代码块与斜体、删除线可渲染，空正文回退由调用方处理', () => {
  const render = loadRenderer();
  const html = render('```\nconst a = 1 < 2;\n```\n*斜体* ~~删除~~', []);
  assert.match(html, /<pre class="wbs-update-notes-pre">const a = 1 &lt; 2;<\/pre>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<del>删除<\/del>/);
  assert.equal(render('', []), '', '无正文与元信息时返回空串，由界面显示默认提示');
  assert.equal(render('   \n\n', ['发布时间 2026-12-26 09:00']).includes('发布时间'), true, '只有元信息时仍显示元信息');
});

test('更新卡片用 Markdown 渲染结果写入说明区域', () => {
  assert.ok(injectSource.includes('var notesHtml = renderUpdateNotesHtml(d.notes || \'\', metaLines);'), '检查更新必须调用 Markdown 渲染');
  assert.ok(injectSource.includes('notes.innerHTML = notesHtml;'), '说明区域使用渲染后的结构');
  assert.ok(injectSource.includes('.wbs-update-notes-item{'), '列表样式随渲染结果补齐');
});
