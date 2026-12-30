#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const TITLE_PREFIX = '# v';
const REQUIRED_SECTIONS = ['更新', '修复'];
const OPTIONAL_SECTIONS = ['安全警告'];

// 发布说明只接受一种格式：一级标题为版本号，其下依次包含「更新」「修复」两个二级板块，
// 可在最后附加「安全警告」二级板块。返回 { ok, errors }，供流水线与单测共用。
function validateReleaseNotes(text, version) {
  const errors = [];
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);

  const expectedTitle = `${TITLE_PREFIX}${version}`;
  const firstContent = lines.find((line) => line.trim() !== '');
  if (firstContent !== expectedTitle) {
    errors.push(`标题必须为「${expectedTitle}」`);
  }

  const headings = [];
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (match) headings.push({ level: match[1].length, text: match[2].trim() });
  }
  if (headings.length) {
    const topLevel = headings.filter((h) => h.level === 1);
    if (topLevel.length !== 1 || topLevel[0].text !== `v${version}`) {
      errors.push(`只允许一个一级标题「v${version}」`);
    }
    const secondLevel = headings.filter((h) => h.level === 2).map((h) => h.text);
    const expected = [...REQUIRED_SECTIONS, ...OPTIONAL_SECTIONS];
    const requiredOk = secondLevel.length >= REQUIRED_SECTIONS.length &&
      REQUIRED_SECTIONS.every((name, index) => secondLevel[index] === name);
    const rest = secondLevel.slice(REQUIRED_SECTIONS.length);
    const optionalOk = rest.every((name, index) => name === OPTIONAL_SECTIONS[index]);
    if (!requiredOk || !optionalOk || secondLevel.length > expected.length) {
      errors.push(`板块必须依次为「${REQUIRED_SECTIONS.join('」「')}」，可在最后附加「${OPTIONAL_SECTIONS.join('」「')}」，且不能有其他二级板块`);
    }
    if (headings.some((h) => h.level > 2)) {
      errors.push('不允许出现三级及更深的标题');
    }
  } else {
    errors.push('缺少板块标题');
  }

  return { ok: errors.length === 0, errors };
}

// 版本说明文件约定为 docs/releases/v<版本>.md；存在且非空时优先作为 Release 正文，
// 缺失或空白时返回空字符串，由流水线回退到 GitHub 自动生成的说明。
function resolveReleaseNotes(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, '..', '..'));
  const version = String(options.version == null ? '' : options.version).trim();
  if (!VERSION_PATTERN.test(version)) throw new Error(`版本号无效: ${version || '(缺失)'}`);
  const relative = `docs/releases/v${version}.md`;
  const file = path.join(root, 'docs', 'releases', `v${version}.md`);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return '';
  }
  if (!stat.isFile() || stat.size === 0) return '';
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return '';
  const validation = validateReleaseNotes(text, version);
  if (!validation.ok) {
    throw new Error(`${relative} 格式不合规：${validation.errors.join('；')}`);
  }
  return relative;
}

function main(argv = process.argv.slice(2)) {
  let version = '';
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--version' && value !== undefined) {
      version = value;
      i++;
    } else {
      console.error(`未知或缺失参数: ${flag}`);
      return 2;
    }
  }
  if (!version) {
    console.error('缺少 --version');
    return 2;
  }
  try {
    const notes = resolveReleaseNotes({ version });
    if (notes) console.log(notes);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { resolveReleaseNotes, validateReleaseNotes, main, VERSION_PATTERN, TITLE_PREFIX, REQUIRED_SECTIONS };
