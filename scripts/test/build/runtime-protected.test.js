'use strict';

// Windows Runtime 轻量更新保护文件校验：启动器/内置 Node/更新脚本/图标变化时必须改用完整包。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const S = require('../../update-service.js');

test('Runtime 保护文件指纹校验：保护文件或图标变化时拒绝轻量更新', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-runtime-protected-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    'WorkDaddyLauncher.exe': 'launcher-v2',
    'scripts/apply-update.ps1': 'updater-v2',
    'scripts/runtime/node/node.exe': 'node-v22',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  fs.writeFileSync(path.join(dir, 'scripts', 'workdaddy-cn-5.2.0.21.ico'), 'icon-v2');
  const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const guard = {
    schema: 1,
    files: Object.fromEntries(Object.entries(files).map(([rel, content]) => [rel, digest(content)])),
    iconSha256: digest('icon-v2'),
  };
  assert.equal(S.verifyRuntimeProtected(dir, guard), true);
  // 旧版本图标文件名不同但内容一致时仍允许轻量更新（图标是内容比对）。
  fs.renameSync(path.join(dir, 'scripts', 'workdaddy-cn-5.2.0.21.ico'), path.join(dir, 'scripts', 'workdaddy-cn-5.2.0.20.ico'));
  assert.equal(S.verifyRuntimeProtected(dir, guard), true);
  // 节点运行时/启动器/更新脚本任一变化都必须改用完整包。
  fs.writeFileSync(path.join(dir, 'scripts', 'runtime', 'node', 'node.exe'), 'node-v24');
  assert.equal(S.verifyRuntimeProtected(dir, guard), false);
  fs.writeFileSync(path.join(dir, 'scripts', 'runtime', 'node', 'node.exe'), 'node-v22');
  fs.writeFileSync(path.join(dir, 'scripts', 'apply-update.ps1'), 'updater-v3');
  assert.equal(S.verifyRuntimeProtected(dir, guard), false);
  fs.writeFileSync(path.join(dir, 'scripts', 'apply-update.ps1'), 'updater-v2');
  fs.writeFileSync(path.join(dir, 'scripts', 'workdaddy-cn-5.2.0.20.ico'), 'icon-v3');
  assert.equal(S.verifyRuntimeProtected(dir, guard), false);
  assert.equal(S.verifyRuntimeProtected(dir, { schema: 1, files: { '../escape.js': digest('x') } }), false);
  assert.equal(S.verifyRuntimeProtected(dir, null), false);
});
