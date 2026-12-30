'use strict';

// 发布说明校验：标题、板块、安全警告位置与 CLI 回退。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveReleaseNotes, validateReleaseNotes } = require('../../../tools/release/release-notes.js');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const VALID = '# v5.2.0.12\n\n## 更新\n\n- 新增能力\n\n## 修复\n\n- 修复问题\n';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-release-notes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeNotes(root, version, content) {
  const dir = path.join(root, 'docs', 'releases');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `v${version}.md`), content);
}

test('合规说明文件被采用，validateReleaseNotes 校验标题与板块', (t) => {
  const root = tempRoot(t);
  writeNotes(root, '5.2.0.12', VALID);
  assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), 'docs/releases/v5.2.0.12.md');
  assert.deepEqual(validateReleaseNotes(VALID, '5.2.0.12'), { ok: true, errors: [] });
  const invalid = validateReleaseNotes('# 5.2.0.12\n\n## 更新\n\n## 修复', '5.2.0.12');
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes('标题')));
});
test('安全警告可作为末尾二级板块附加在修复之后', () => {
  const withWarn = '# v5.2.0.12\n\n## 更新\n\n- 新增能力\n\n## 修复\n\n- 修复问题\n\n## 安全警告\n\n- 请勿运行来源不明的脚本\n';
  assert.deepEqual(validateReleaseNotes(withWarn, '5.2.0.12'), { ok: true, errors: [] });
  for (const content of [
    '# v5.2.0.12\n\n## 更新\n\n- 内容\n\n## 安全警告\n\n- 顺序不对\n\n## 修复\n\n- 内容',
    '# v5.2.0.12\n\n## 更新\n\n- 内容\n\n## 修复\n\n- 内容\n\n## 安全警告\n\n- 内容\n\n## 安全警告\n\n- 重复板块',
  ]) {
    assert.equal(validateReleaseNotes(content, '5.2.0.12').ok, false, '顺序错误或重复的安全警告板块必须拒绝');
  }
});
test('格式不合规的说明文件被拒绝', (t) => {
  const root = tempRoot(t);
  const cases = [
    '## 更新\n\n- 缺版本标题\n\n## 修复\n\n- 内容',
    '# WorkDaddy v5.2.0.12\n\n## 更新\n\n- 标题多余\n\n## 修复\n\n- 内容',
    '# v5.2.0.12\n\n## 修复\n\n- 缺更新板块',
    '# v5.2.0.12\n\n## 更新\n\n- 缺修复板块',
    '# v5.2.0.12\n\n## 更新\n\n- 内容\n\n## 修复\n\n- 内容\n\n## 其他\n\n- 多余板块',
    '# v5.2.0.12\n\n## 更新\n\n### 子标题\n\n- 三级标题不合规\n\n## 修复\n\n- 内容',
  ];
  for (const content of cases) {
    writeNotes(root, '5.2.0.12', content);
    assert.throws(() => resolveReleaseNotes({ root, version: '5.2.0.12' }), /格式不合规/);
  }
});
test('缺失或空白说明文件回退自动生成，版本号非法时报错', (t) => {
  const root = tempRoot(t);
  assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), '');
  for (const content of ['   \n\t\n', '\uFEFF  \n']) {
    writeNotes(root, '5.2.0.12', content);
    assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), '');
  }
  assert.throws(() => resolveReleaseNotes({ root, version: '../5.2.0.12' }), /版本号无效/);
  assert.throws(() => resolveReleaseNotes({ root, version: '' }), /版本号无效/);
});
test('CLI 输出相对路径，缺失静默通过，非法版本失败', () => {
  const run = (...args) => spawnSync(process.execPath, ['tools/release/release-notes.js', ...args], { cwd: ROOT, encoding: 'utf8' });
  const version = (fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8').match(/const DAEMON_VERSION = '([^']+)'/) || [])[1];
  assert.ok(version, 'daemon.js 必须包含 DAEMON_VERSION');
  const ok = run('--version', version);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), `docs/releases/v${version}.md`);
  const missing = run('--version', '0.0.0');
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout.trim(), '');
  const bad = run('--version', 'bad');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /版本号无效/);
});
