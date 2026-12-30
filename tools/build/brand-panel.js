#!/usr/bin/env node
'use strict';

// 面板文案品牌化（打包期）。
//
// `scripts/inject.js` 里的 "WorkDaddy" 同时承担两种角色：
//   1. 给用户看的文案（"WorkDaddy 主题"、"通过 WorkDaddy 启动"）——打包时要换成品牌名；
//   2. 与 daemon 约定的线上协议标识（请求头名、仓库关键词）——打包时必须原样保留。
//
// 早先的实现是整体 `re.sub(r'WorkDaddy', brand, text)`，于是：
//   - WorkDaddy AI 包：`X-WorkDaddy-Token` → `X-WorkDaddy AI-Token`。HTTP 头名不允许
//     空格，Chromium 直接抛 `TypeError: Failed to execute 'fetch' on 'Window': Invalid name`，
//     面板所有接口全挂（初始化设置点确定就报这个错）。
//   - CodeDaddy 包：`X-WorkDaddy-Token` → `X-CodeDaddy-Token`，名字合法但 daemon
//     （daemon.js 不做品牌化）仍只认 `X-WorkDaddy-Token`，于是全部 401。
//
// 所以品牌化必须：保护协议标识 → 替换文案 → 写回前校验头名合法且未漂移。

const HEADER_TOKEN_RE = /X-WorkDaddy-[A-Za-z0-9]+/g;
// 对外协议关键词：仓库描述必须原样，否则 GitHub 上的自动化仓库匹配不到。
const PROTECTED_LITERALS = ['WorkDaddyAutomationRepository'];
// RFC 7230 token：HTTP 头名唯一允许的字符集（空格、非 ASCII 都在禁止之列）。
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const QUOTED_HEADER_RE = /(['"])(X-[^'"]*)\1/g;

function placeholder(index) {
  return '\u0000WBS_KEEP_' + index + '\u0000';
}

/** 需要原样保留的标识：协议关键词 + 所有 X-WorkDaddy-* 头名。 */
function protectedTokens(text) {
  const tokens = new Set(PROTECTED_LITERALS);
  for (const match of String(text || '').match(HEADER_TOKEN_RE) || []) tokens.add(match);
  return Array.from(tokens);
}

/** 从源码里取出所有形如 'X-Foo' 的字符串字面量（用于校验头名合法性）。 */
function headerNameLiterals(text) {
  const names = [];
  const source = String(text || '');
  let match;
  QUOTED_HEADER_RE.lastIndex = 0;
  while ((match = QUOTED_HEADER_RE.exec(source))) names.push(match[2]);
  return names;
}

function invalidHeaderNames(text) {
  return headerNameLiterals(text).filter((name) => !HEADER_NAME_PATTERN.test(name));
}

/**
 * 把 inject.js 源码里的展示文案换成品牌名，协议标识保持不变。
 * 返回 { text, changed, protectedTokens }；任何会让头名失效的替换都直接抛错，
 * 让打包在 staging 阶段就失败，而不是产出一个「面板全挂」的包。
 */
function brandPanelSource(text, options = {}) {
  const source = String(text == null ? '' : text);
  const brand = String(options.brand || '').trim();
  const base = String(options.base || '').trim();
  if (!brand) throw new Error('品牌化失败 brand 不能为空');
  if (base === 'WorkDaddy' || !source.includes('WorkDaddy')) {
    return { text: source, changed: false, protectedTokens: [] };
  }
  const tokens = protectedTokens(source);
  const slots = [];
  let out = source;
  // 长串优先，避免 X-WorkDaddy-Token 被短串抢先替换。
  tokens.slice().sort((a, b) => b.length - a.length).forEach((token, index) => {
    const slot = placeholder(index);
    slots.push([slot, token]);
    out = out.split(token).join(slot);
  });
  // 已经写成完整品牌名的文案不能再叠一层（"WorkDaddy AI" 不能变成 "WorkDaddy AI AI"）。
  const brandSlot = placeholder('BRAND');
  out = out.split(brand).join(brandSlot);
  out = out.split('WorkDaddy').join(brand);
  out = out.split(brandSlot).join(brand);
  slots.forEach(([slot, token]) => { out = out.split(slot).join(token); });
  if (out.includes('\u0000')) throw new Error('品牌化失败 占位符未完全还原');
  const invalid = invalidHeaderNames(out);
  if (invalid.length) {
    throw new Error('品牌化失败 替换后出现非法 HTTP 头名 ' + invalid.join(', ') + ' 头名不允许空格和 非 ASCII 字符');
  }
  const before = new Set((source.match(HEADER_TOKEN_RE) || []));
  const after = new Set((out.match(HEADER_TOKEN_RE) || []));
  const missing = Array.from(before).filter((token) => !after.has(token));
  if (missing.length) {
    throw new Error('品牌化失败 协议头名被改写 ' + missing.join(', ') + ' daemon 只认原头名');
  }
  return { text: out, changed: out !== source, protectedTokens: tokens };
}

function brandPanelFile(filePath, options = {}, fs = require('fs')) {
  const raw = fs.readFileSync(filePath);
  const bom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const text = raw.toString('utf8').replace(/^\uFEFF/, '');
  const result = brandPanelSource(text, options);
  if (result.changed) fs.writeFileSync(filePath, Buffer.from((bom ? '\uFEFF' : '') + result.text, 'utf8'));
  return result;
}

function main(argv) {
  const [filePath, base, brand] = argv;
  if (!filePath || !base || !brand) {
    console.error('用法: node tools/build/brand-panel.js <inject.js> <fileBase> <brand>');
    return 2;
  }
  try {
    const result = brandPanelFile(filePath, { base, brand });
    if (!result.changed) return 0;
    console.log('==> 面板品牌化: WorkDaddy -> ' + brand + ' 保护 ' + result.protectedTokens.length + ' 个协议标识');
    return 0;
  } catch (error) {
    console.error('错误 ' + (error && error.message ? error.message : error));
    return 1;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { brandPanelSource, brandPanelFile, invalidHeaderNames, protectedTokens, HEADER_NAME_PATTERN };
