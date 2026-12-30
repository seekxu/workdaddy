'use strict';
// 自动化能力协议与任务包预检：按 profileId 判断 cwd 支持，环境变量仅兜底。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('能力协议按传入 profileId 生成 session.create 说明与示例', () => {
  const automation = require('../../automation.js');
  assert.match(automation.capabilityText('zh', 'workbuddy-ai'), /WorkBuddy AI 默认目录/);
  assert.match(automation.capabilityText('zh', 'workbuddy-ai'), /"cwd": "\/Users\/me\/project"/);
  const cnZh = automation.capabilityText('zh', 'codebuddy-cn');
  assert.match(cnZh, /WorkBuddy Code CN 默认目录/);
  assert.doesNotMatch(cnZh, /"cwd": "\/Users\/me\/project"/);
  assert.match(automation.capabilityText('en', 'workbuddy-ai'), /WorkBuddy AI default directory/);
  assert.match(automation.capabilityText('zh', 'workbuddy-cn'), /通过新建任务页底部的分组选择器绑定并校验/);
});
test('任务包预检、导入与内置任务校验按 profileId 判断 cwd 支持，环境变量仅兜底', (t) => {
  const automation = require('../../automation.js');
  const { previewPackage } = require('../../automation-packages.js');
  const { previewImport } = require('../../automation-transfer.js');
  const task = { schemaVersion: 3, id: 'profile-validation', name: 'profile validation', enabled: true, trigger: { type: 'manual' }, steps: [{ op: 'session.create', message: '你好', cwd: '/tmp/project' }] };
  const document = { task };
  const oldProfileEnv = process.env.WBSWITCH_PROFILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-profile-validation-'));
  t.after(() => {
    if (oldProfileEnv === undefined) delete process.env.WBSWITCH_PROFILE; else process.env.WBSWITCH_PROFILE = oldProfileEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.WBSWITCH_PROFILE = 'workbuddy-cn';
  const blocked = previewPackage(document, { runtime: { profileId: 'codebuddy-cn' } });
  assert.deepEqual([blocked.compatible, blocked.issues.some((issue) => issue.code === 'invalid_task' && /不支持为自动化新会话指定工作目录或工作区/.test(issue.message))], [false, true]);
  assert.equal(previewPackage(document, { runtime: { profileId: 'workbuddy-cn' } }).compatible, true);
  const payload = { content: JSON.stringify(task), encoding: 'utf8' };
  assert.deepEqual([previewImport(payload, [], { profileId: 'codebuddy-cn' }).entries[0].compatible, previewImport(payload, [], { profileId: 'workbuddy-cn' }).entries[0].compatible], [false, true]);
  assert.equal(previewPackage(document, { runtime: {} }).compatible, true);
  process.env.WBSWITCH_PROFILE = 'codebuddy-cn';
  assert.equal(previewPackage(document, { runtime: {} }).compatible, false);
  process.env.WBSWITCH_PROFILE = 'workbuddy-cn';
  const presetFile = path.join(dir, 'preset.json');
  fs.writeFileSync(presetFile, JSON.stringify(task));
  assert.throws(() => automation.installBuiltinTask(dir, presetFile, { id: 'codebuddy-cn', kind: 'codebuddy', apiHost: 'https://www.codebuddy.cn' }), /不支持为自动化新会话指定工作目录或工作区/);
});
