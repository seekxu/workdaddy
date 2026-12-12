'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readAutomationSyncSettings, writeAutomationSyncSettings, markOfficialAutomationsSeen,
} = require('../automation-account-sync.js');

function withDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sync-settings-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('缺少设置文件时默认每个账号各执行一次', () => withDir((dir) => {
  assert.deepStrictEqual(readAutomationSyncSettings(dir), { enabled: false, officialScope: 'per-account', officialAckAt: 0 });
}));

test('旧版只有 enabled 的设置文件按每账号执行一次读取', () => withDir((dir) => {
  fs.writeFileSync(path.join(dir, 'automation-sync.json'), JSON.stringify({ enabled: true }));
  assert.deepStrictEqual(readAutomationSyncSettings(dir), { enabled: true, officialScope: 'per-account', officialAckAt: 0 });
}));

test('保存共享执行范围后能读回', () => withDir((dir) => {
  const saved = writeAutomationSyncSettings(dir, true, 'once');
  assert.deepStrictEqual(saved, { enabled: true, officialScope: 'once', officialAckAt: 0 });
  assert.deepStrictEqual(readAutomationSyncSettings(dir), { enabled: true, officialScope: 'once', officialAckAt: 0 });
}));

test('只切开关不会冲掉已保存的执行范围', () => withDir((dir) => {
  writeAutomationSyncSettings(dir, true, 'once');
  const saved = writeAutomationSyncSettings(dir, false);
  assert.strictEqual(saved.officialScope, 'once');
  assert.strictEqual(readAutomationSyncSettings(dir).enabled, false);
}));

test('非法执行范围不会覆盖已有设置', () => withDir((dir) => {
  writeAutomationSyncSettings(dir, true, 'once');
  const saved = writeAutomationSyncSettings(dir, true, 'nonsense');
  assert.strictEqual(saved.officialScope, 'once');
}));

test('看过任务列表后写已读时间，开关与执行范围原样保留', () => withDir((dir) => {
  writeAutomationSyncSettings(dir, true, 'once');
  const seen = markOfficialAutomationsSeen(dir, 1755000000000);
  assert.strictEqual(seen.officialAckAt, 1755000000000);
  assert.strictEqual(seen.enabled, true);
  assert.strictEqual(seen.officialScope, 'once');
  const readBack = readAutomationSyncSettings(dir);
  assert.strictEqual(readBack.officialAckAt, 1755000000000);
  assert.strictEqual(readBack.enabled, true);
}));

test('切同步开关不会把已读时间冲回 0', () => withDir((dir) => {
  markOfficialAutomationsSeen(dir, 1755000000000);
  const saved = writeAutomationSyncSettings(dir, true, 'per-account');
  assert.strictEqual(saved.officialAckAt, 1755000000000);
  assert.strictEqual(readAutomationSyncSettings(dir).officialAckAt, 1755000000000);
}));
