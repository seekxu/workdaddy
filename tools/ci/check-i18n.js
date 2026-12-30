#!/usr/bin/env node
'use strict';

// 面板翻译字典门禁：
// 1. 禁止重复 key（对象字面量重复 key 会静默覆盖，翻译结果不可预测）
// 2. 禁止已下线增强功能的旧文案重新回流
// 3. 确认字典语法有效且值为非空字符串

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const I18N_FILE = 'src/panel/i18n.part.js';
const FORBIDDEN_KEY_PATTERNS = [
  /暂存/,
  /灵感/,
  /快捷短语/,
  /免打扰/,
  /弹窗自动点允许/,
  /确认弹窗自动允许/,
  /用弹窗提问/,
  /需要你决策/,
  /需要我决策/,
  /需要决策时/,
  /决策弹窗/,
  /决策确认/,
  /异常中断会话/,
  /系统级工具放行/,
  /将一次性开启以下开关/,
  /开启后仍有确认弹窗时自动替你点/,
  /开启后 插件会自动点击出现的允许按钮/,
  /会话正在等待决策确认/,
  /复制选中快捷短语/,
];

function extractBlock(source) {
  const start = source.indexOf('var WBS_I18N_EN = {');
  if (start < 0) return null;
  const endMarker = '\n  };';
  const end = source.indexOf(endMarker, start);
  if (end < 0) return null;
  return source.slice(start, end + endMarker.length);
}

function parseLineEntries(line) {
  const indent = (line.match(/^\s*/) || [''])[0];
  const body = line.slice(indent.length).trim();
  if (!body || body.startsWith('//') || body.startsWith('/*') || body.startsWith('*')) return null;
  let i = indent.length;
  const entries = [];
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    const quote = line[i];
    if (quote !== "'" && quote !== '"') return null;
    const keyStart = i;
    i++;
    while (i < line.length) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line[i] === quote) { i++; break; }
      i++;
    }
    const keyLiteral = line.slice(keyStart, i);
    let key;
    try { key = vm.runInNewContext(keyLiteral); } catch (_) { return null; }
    while (i < line.length && /\s/.test(line[i])) i++;
    if (line[i] !== ':') return null;
    i++;
    while (i < line.length && /\s/.test(line[i])) i++;
    const valueQuote = line[i];
    if (valueQuote !== "'" && valueQuote !== '"') return null;
    i++;
    while (i < line.length) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line[i] === valueQuote) { i++; break; }
      i++;
    }
    while (i < line.length && line[i] !== ',' && /\s/.test(line[i])) i++;
    entries.push(key);
    if (line[i] === ',') i++;
  }
  return entries;
}

function checkI18n(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const source = fs.readFileSync(path.join(root, I18N_FILE), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const block = extractBlock(source);
  const errors = [];
  if (!block) {
    return { ok: false, keys: 0, errors: [`${I18N_FILE}: 找不到 WBS_I18N_EN 字典`] };
  }

  const lines = block.split('\n');
  const seen = new Map();
  const duplicates = [];
  const forbidden = [];
  for (let index = 1; index < lines.length - 1; index++) {
    const entries = parseLineEntries(lines[index]);
    if (!entries) continue;
    for (const key of entries) {
      if (seen.has(key)) duplicates.push({ key, lines: [seen.get(key), index + 1] });
      else seen.set(key, index + 1);
      if (FORBIDDEN_KEY_PATTERNS.some((pattern) => pattern.test(key))) {
        forbidden.push({ key, line: index + 1 });
      }
    }
  }
  for (const item of duplicates) {
    errors.push(`${I18N_FILE}:${item.lines[0]}/${item.lines[1]}: 重复翻译 key: ${JSON.stringify(item.key)}`);
  }
  for (const item of forbidden) {
    errors.push(`${I18N_FILE}:${item.line}: 旧增强功能文案 key 回流: ${JSON.stringify(item.key)}`);
  }

  let dictionary = null;
  try {
    const sandbox = {};
    vm.runInNewContext('this.__dictionary = ' + block.slice('var WBS_I18N_EN = '.length), sandbox);
    dictionary = sandbox.__dictionary;
  } catch (error) {
    errors.push(`${I18N_FILE}: 字典语法无效: ${error.message}`);
  }
  if (dictionary) {
    for (const [key, value] of Object.entries(dictionary)) {
      if (typeof value !== 'string') {
        errors.push(`${I18N_FILE}: key ${JSON.stringify(key)} 的翻译必须是字符串`);
      }
    }
  }
  return { ok: errors.length === 0, keys: dictionary ? Object.keys(dictionary).length : 0, errors };
}

function main() {
  const result = checkI18n();
  if (!result.ok) {
    for (const error of result.errors) console.error(`i18n 检查失败: ${error}`);
    return 1;
  }
  console.log(`i18n 检查 OK: ${result.keys} 个翻译 key，无重复与旧功能残留`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkI18n, extractBlock, parseLineEntries };
