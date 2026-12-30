#!/usr/bin/env node
'use strict';

// 测试清单守卫：只有「会被 CI 和 pre-push 真正执行」的测试才值得入库。
//
// 两条流水线都只按 `scripts/test/*.test.js` 这一个 glob 收集测试，因此：
//   1. `scripts/test/` 顶层只允许 `*.test.js`（以及 fixtures/ 固定数据）；
//   2. 子目录里的 `*.test.js` 会被 glob 静默跳过，等于假覆盖，禁止；
//   3. `scripts/test/` 之外出现 `*.test.js` 永远不会被执行，禁止；
//   4. `.gitignore` 必须继续挡掉非测试文件与临时脚本前缀，否则一次性
//      诊断脚本会被顺手提交进来；
//   5. 禁止按问题编号命名（issue-117-*.test.js 等），测试按模块或行为命名；
//   6. 单个测试文件不得超过 MAX_TEST_LINES 行，防止测试文件无限膨胀。
//
// 用法：
//   node tools/ci/check-test-inventory.js [--json]
//
// 退出码：0 通过；1 校验失败。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const TEST_DIR = 'scripts/test';
const FIXTURES = `${TEST_DIR}/fixtures`;
// 仅跳过不参与入库检查的目录；不再按名字跳过 tmp，否则 scripts/tmp/*.test.js
// 与 scripts/test/fixtures/tmp/*.test.js 会被静默放行（CI glob 抓不到子目录测试）。
const PRUNE = new Set(['.git', 'node_modules', 'release', 'dist', 'scratch']);
const REQUIRED_IGNORE = [
  'scripts/test/**',
  '!scripts/test/**/',
  '!scripts/test/**/*.test.js',
  '!scripts/test/fixtures/',
  '!scripts/test/fixtures/**',
];
const ALLOWED_DOMAINS = new Set(['accounts', 'automation', 'build', 'platform', 'sessions', 'ui', 'usage']);
const REQUIRED_TEMP_PREFIXES = ['scripts/tmp-*', 'scripts/diag-*', 'scripts/measure-*'];
const MAX_TEST_LINES = 400;
const FORBIDDEN_TEST_NAME_PATTERN = /(^|[-_.])(issue|bug|fix|pr|gh)[-_]?\d+/i;

function countLines(text) {
  // Node 把裸 \r 也当行终止符，只归一 \r\n 会让 401 行裸 \r 文件绕过 400 行上限。
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

function listFiles(dir = '', out = []) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    // 仓库顶层的点目录（.workbuddy/.cache/.trae 等）是本地数据，不参与扫描；
    // scripts/ 下的点文件必须纳入检测，否则 .hidden.test.js 可绕过门禁。
    if (!dir && entry.name.startsWith('.')) continue;
    if (PRUNE.has(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      listFiles(rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function isTestFile(rel) {
  return rel.endsWith('.test.js');
}

// `scripts/test/` 的相对路径（不带前缀）；不在该目录内返回 null。
function testDirRel(rel) {
  if (!rel.startsWith(`${TEST_DIR}/`)) return null;
  return rel.slice(TEST_DIR.length + 1);
}

function checkTestInventory() {
  const errors = [];
  const files = listFiles();
  const testsInDir = [];

  for (const rel of files) {
    if (!isTestFile(rel)) continue;
    const inner = testDirRel(rel);
    if (inner === null) {
      errors.push(
        `${rel}: 不在 scripts/test/ 顶层，CI 与 pre-push 的 glob 抓不到，永远不会被执行；` +
        `必要的行为测试请移到 scripts/test/ 顶层，过程性临时测试请放 release/.cache/tmp/ 或 tmp/ 并删除`
      );
      continue;
    }
    const segments = inner.split('/');
    if (segments.length > 2 || (segments.length === 2 && !ALLOWED_DOMAINS.has(segments[0]))) {
      errors.push(
        `${rel}: 测试只能放在 scripts/test/ 顶层或允许的领域目录（${[...ALLOWED_DOMAINS].join('/')}）下`
      );
      continue;
    }
    if (inner.split('/').some((segment) => segment.startsWith('.'))) {
      errors.push(`${rel}: scripts/test/ 下禁止隐藏测试文件或目录，点文件会绕过清单与收集`);
      continue;
    }
    if (FORBIDDEN_TEST_NAME_PATTERN.test(path.basename(rel))) {
      errors.push(
        `${rel}: 禁止按问题编号命名测试文件；请并入对应模块或行为测试，或改用行为名`
      );
    }
    const lines = countLines(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    if (lines > MAX_TEST_LINES) {
      errors.push(
        `${rel}: ${lines} 行，超过单文件 ${MAX_TEST_LINES} 行上限；请删除低价值断言或压缩为行为测试`
      );
    }
    testsInDir.push(rel);
  }

  // scripts/test/ 下只允许 *.test.js、允许的领域目录与 fixtures/。
  const testAbs = path.join(ROOT, TEST_DIR);
  if (fs.existsSync(testAbs)) {
    for (const rel of files) {
      if (!rel.startsWith(`${TEST_DIR}/`)) continue;
      if (rel.startsWith(`${FIXTURES}/`)) continue;
      if (isTestFile(rel)) continue;
      errors.push(
        `${rel}: 不是 *.test.js，不会被任何流水线执行；固定数据请放 ${FIXTURES}/，` +
        `一次性脚本请放 release/.cache/tmp/ 或加 tmp-/diag-/measure- 前缀`
      );
    }
  } else {
    errors.push(`${TEST_DIR}: 目录不存在，仓库里没有任何测试`);
  }

  // fixtures/ 只放数据，不能藏测试。
  if (fs.existsSync(path.join(ROOT, FIXTURES))) {
    for (const rel of files) {
      if (rel.startsWith(`${FIXTURES}/`) && isTestFile(rel)) {
        errors.push(`${rel}: fixtures/ 只放固定数据，测试文件必须放 scripts/test/ 或领域目录`);
      }
    }
  }

  if (!testsInDir.length) errors.push(`${TEST_DIR}: 没有找到任何测试文件，拒绝零测试`);

  // .gitignore 必须继续挡住非测试文件与临时脚本，否则规则会随一次提交失效。
  const ignorePath = path.join(ROOT, '.gitignore');
  const ignore = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
  if (!ignore) {
    errors.push('.gitignore: 缺失，无法阻止临时测试脚本入库');
  } else {
    for (const rule of REQUIRED_IGNORE) {
      if (!ignore.split(/\r?\n/).some((line) => line.trim() === rule)) {
        errors.push(`.gitignore: 缺少 \`${rule}\`，scripts/test/ 的入库白名单会被打破`);
      }
    }
    for (const rule of REQUIRED_TEMP_PREFIXES) {
      if (!ignore.split(/\r?\n/).some((line) => line.trim() === rule)) {
        errors.push(`.gitignore: 缺少 \`${rule}\`，一次性诊断脚本可能被提交`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    tests: testsInDir.sort(),
    count: testsInDir.length,
    errors,
  };
}

function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const unknown = argv.filter((a) => a !== '--json');
  if (unknown.length) {
    console.error(`未知参数: ${unknown.join(' ')}`);
    return 2;
  }

  let result;
  try {
    result = checkTestInventory();
  } catch (error) {
    console.error(`测试清单检查失败: ${error.message}`);
    return 1;
  }

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`测试清单 OK: ${result.count} 个测试文件，全部位于 scripts/test/ 领域目录`);
    result.tests.forEach((file) => console.log(`  ${file}`));
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`测试清单检查失败: ${error}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  checkTestInventory,
  TEST_DIR,
  FIXTURES,
  REQUIRED_IGNORE,
  REQUIRED_TEMP_PREFIXES,
  MAX_TEST_LINES,
  FORBIDDEN_TEST_NAME_PATTERN,
};
