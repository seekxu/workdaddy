'use strict';
// 界面文案门禁：注入层文案与词典遵守无标点、无装饰符号、英文可译与排版下限。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function loadI18n() {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return sandbox;
}

const sandbox = loadI18n();
const en = (value) => sandbox.wbsTranslateString(value, 'en');

function chineseKeys() {
  const entry = /^\s*(['"])(.*?)\1\s*:\s*(['"])(.*?)\3\s*,?\s*$/;
  return injectSource.split('\n').map((line) => entry.exec(line)).filter((m) => m && /[\u4e00-\u9fff]/.test(m[2])).map((m) => m[2]);
}

test('i18n 中文 key 不含方括号、装饰符号、解释性冒号与括号补充', () => {
  const keys = chineseKeys();
  assert.ok(keys.length > 200, '词典规模不能被误判为空');
  for (const key of keys) {
    assert.doesNotMatch(key, /[\[【〔［][^\]】〕］\n]{1,30}[\]】〕］]/, `方括号分类名：${key}`);
    assert.doesNotMatch(key, /\*|[“”‘’「」『』]|（[^）]{1,40}）/, `装饰符号或括号补充：${key}`);
    assert.doesNotMatch(key, /(?<=[\u4e00-\u9fff])[：:](?=[\u4e00-\u9fff])/, `解释性冒号：${key}`);
  }
});

test('关键文案保留信息且去掉装饰符号', () => {
  const required = ['还没有分组 先起个名字 再把工作目录勾进来', '部分账号查询失败 横线表示查询失败 暂无数据', "themeText('已应用主题 {name}',"];
  for (const text of required) assert.ok(injectSource.includes(text), text);
  const banned = ['风险：命令执行不再受沙箱保护', '官方客户端的“删除”', '已应用主题「{name}」', '让 AI 无人值守跑长任务'];
  for (const text of banned) assert.ok(!injectSource.includes(text), text);
  assert.ok(injectSource.includes('多账号备份 自动化任务 会话同步 存储占用 资源分配同步 账号与配置存储本机 不上传任何账号数据'), '关于页描述精简');
  for (const text of ['每个会话单独选择是否同步 可以指定同步到哪些账号', '切换账号需要复制已建立连接的会话文件']) {
    assert.ok(injectSource.includes("'" + text + "'"), text);
  }
});

test('文案与动态错误模板有完整英文译文', () => {
  const cases = [
    '还没有分组 先起个名字 再把工作目录勾进来', '拾取模式 移动鼠标高亮元素 点击选中 Esc 退出', '积分 无限', '更新完成 成功',
    '每个会话单独选择是否同步 可以指定同步到哪些账号', '切换账号需要复制已建立连接的会话文件', '已应用主题 {name}',
    '多账号备份 自动化任务 会话同步 存储占用 资源分配同步 账号与配置存储本机 不上传任何账号数据',
    '保存失败 请重试', '保存失败 会话同步尚未完成 请稍后切换账号', '已连接 2 项 切换账号时会同步过去',
    '有 2 项连接失败',
  ];
  for (const value of cases) assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  assert.deepEqual([en('保存失败 请重试'), en('保存失败 timeout'), en('读取失效同步记录失败 timeout')],
    ['Save failed, please try again', 'Save failed timeout', 'Failed to load stale sync records timeout'], '整句不被模板抢占');
  assert.equal(en('已连接 2 项 切换账号时会同步过去'), 'Connected 2 items Sessions will sync on account switch');
  const errorTemplates = Object.keys(sandbox.WBS_I18N_EN).filter((key) => key.includes('{error}'));
  assert.ok(errorTemplates.length >= 5, '动态错误模板仍在词典中');
  for (const key of errorTemplates) assert.doesNotMatch(sandbox.WBS_I18N_EN[key], /:|[\u4e00-\u9fff]/, `动态错误译文：${key}`);
});

test('提示文本不使用标点符号，短语之间用空格分隔', () => {
  const hintClass = /(?:wbs-[a-z0-9-]*(?:hint|note|desc|empty|sub|pcard-sub|ask-hint)[a-z0-9-]*|wbs-settings-copy)/;
  const banned = /[，。；：、！？…（）「」『』“”‘’《》【】]/;
  const violations = [];
  injectSource.split('\n').forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || !hintClass.test(line)) return;
    if (/^\s*['"]\./.test(line) && /\{/.test(line) && /\}/.test(line)) return; // CSS 与多行模板跳过
    const strRe = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
    for (let m; (m = strRe.exec(line));) {
      const text = m[0].slice(1, -1);
      if (!/[\u4e00-\u9fff]/.test(text) || /^\s*(?:\.|#|margin|font|padding|color|display|line-height)/.test(text) || text.length > 400) continue;
      if (banned.test(text)) violations.push(`L${index + 1}: ${text}`);
    }
  });
  assert.deepEqual(violations, [], '提示文本仍有标点符号：\n' + violations.slice(0, 6).join('\n'));
});

test('注入层字符串文案不含中文标点且不用标点拼接', () => {
  const banned = /[，。；：、！？…「」『』“”‘’《》【】（）·]/;
  const dictStart = injectSource.indexOf('var WBS_I18N_EN = {'); const dictEnd = injectSource.indexOf('function wbsTranslateString', dictStart);
  assert.ok(dictStart > 0 && dictEnd > dictStart, '词典范围必须可定位');
  const isCss = (text) => /^\s*\.[a-z0-9-]+\s*\{|\.wbs-|@media|font-size|rgba\(/.test(text);
  const lineOf = (pos) => injectSource.slice(0, pos).split('\n').length; const violations = []; let i = 0, prev = '';
  while (i < injectSource.length) {
    const ch = injectSource[i];
    if (ch === '/' && injectSource[i + 1] === '/') { const nl = injectSource.indexOf('\n', i); i = nl < 0 ? injectSource.length : nl; continue; }
    if (ch === '/' && injectSource[i + 1] === '*') { const end = injectSource.indexOf('*/', i + 2); i = end < 0 ? injectSource.length : end + 2; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1, out = '';
      while (j < injectSource.length) {
        const c = injectSource[j];
        if (c === '\\') { out += injectSource.slice(j, j + 2); j += 2; continue; }
        if (c === ch) break;
        out += c; j++;
      }
      if (!isCss(out)) {
        const inDict = i >= dictStart && i < dictEnd;
        const isKey = inDict && /^\s*:/.test(injectSource.slice(j + 1));
        if (isKey && banned.test(out)) violations.push(`L${lineOf(i)} 词典 key: ${out.slice(0, 60)}`);
        else if (/[\u4e00-\u9fff]/.test(out) && banned.test(out)) violations.push(`L${lineOf(i)}: ${out.slice(0, 80)}`);
        else if (!inDict && /[，。；：、！？（）·「」『』“”‘’《》【】]/.test(out)) violations.push(`L${lineOf(i)} 标点拼接: ${out.slice(0, 80)}`);
      }
      i = j + 1; prev = 'str'; continue;
    }
    if (ch === '/') {
      const last = injectSource.slice(Math.max(0, i - 30), i).trimEnd().slice(-1);
      if (!prev || /[=(,:;!&|?{}\[]|return$|typeof$|case$/.test(last)) {
        let j = i + 1, inClass = false;
        while (j < injectSource.length) {
          const c = injectSource[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '\n') break;
          if (c === '[') inClass = true; else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j++; break; }
          j++;
        }
        i = j; prev = 'regex'; continue;
      }
    }
    if (!/\s/.test(ch)) prev = ch; i++;
  }
  assert.deepEqual(violations, [], '注入层仍有带标点文案或标点拼接：\n' + violations.slice(0, 8).join('\n'));
});

test('提示文本排版：字号不低于 12px 行高不低于 1.5', () => {
  const hintSelector = /\.wbs-[a-z0-9-]*(?:hint|note|desc|empty|sub|pcard-sub|ask-hint)[a-z0-9-]*/;
  const ruleRe = /([^{}\n]*)\{([^{}]*)\}/g; const violations = [];
  injectSource.split('\n').forEach((line) => {
    if (!line.includes('{') || !line.includes('}') || !line.includes('.wbs-')) return;
    if (/\b(function|if\s*\(|for\s*\(|return\s|=>)\b/.test(line)) return;
    for (let m; (m = ruleRe.exec(line));) {
      if (!hintSelector.test(m[1])) continue;
      const fs = /font-size\s*:\s*([\d.]+)px/.exec(m[2]);
      if (fs && parseFloat(fs[1]) < 12) violations.push(`${m[1].trim().slice(0, 80)} 字号 ${fs[1]}px`);
      const lh = /line-height\s*:\s*(\d*\.?\d+)(?![\d.])/.exec(m[2]);
      if (lh && parseFloat(lh[1]) < 1.5) violations.push(`${m[1].trim().slice(0, 80)} 行高 ${lh[1]}`);
    }
  });
  assert.deepEqual(violations, [], '提示文本排版不达标：\n' + violations.slice(0, 8).join('\n'));
});
