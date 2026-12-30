'use strict';
// 共享个性化与切号：归属漂移时自动选来源并自愈，不再用错误阻断账号切换。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const persona = require('../../persona.js');

function tempRoots(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-persona-switch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataRoot = path.join(dir, 'data');
  const backupRoot = path.join(dir, 'backup');
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  return { dataRoot, backupRoot };
}

function writePersona(root, uid, text) {
  const dir = path.join(root, `user-${uid}-personal`);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['IDENTITY.md', 'USER.md', 'SOUL.md']) {
    fs.writeFileSync(path.join(dir, name), `${text}-${name}`);
  }
  fs.writeFileSync(path.join(dir, 'workspace-state.json'), JSON.stringify({ version: 1, onboardingCompletedAt: '2026-01-01T00:00:00.000Z' }));
  return dir;
}

const readSettings = (backupRoot) => JSON.parse(fs.readFileSync(path.join(backupRoot, 'persona', 'settings.json'), 'utf8'));
const readIdentity = (dir) => fs.readFileSync(path.join(dir, 'IDENTITY.md'), 'utf8');

const ACCOUNTS = [{ uid: 'uid-a' }, { uid: 'uid-b' }, { uid: 'uid-c' }];

test('归属漂移时优先用当前宿主账号的个性化并自愈到目标账号', (t) => {
  const { dataRoot, backupRoot } = tempRoots(t);
  writePersona(dataRoot, 'uid-a', 'from-a');
  const liveDir = writePersona(dataRoot, 'uid-b', 'from-b-live');
  persona.writePersonaSettings(backupRoot, { mode: 'shared', noticeDismissed: true, activeUid: 'uid-a' });

  const result = persona.syncSharedPersonaForSwitch({
    dataRoot, backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-b', targetUid: 'uid-c',
  });
  assert.ok(result && result.rollback, '应完成共享投影');
  assert.equal(readIdentity(liveDir), 'from-b-live-IDENTITY.md');
  assert.equal(readIdentity(path.join(dataRoot, 'user-uid-c-personal')), 'from-b-live-IDENTITY.md');
  assert.equal(readIdentity(persona.sharedPersonaDir(backupRoot)), 'from-b-live-IDENTITY.md');
  assert.equal(readSettings(backupRoot).activeUid, 'uid-c');
});

test('当前账号目录不可用时回退上次归属目录，再回退共享副本', (t) => {
  const first = tempRoots(t);
  writePersona(first.dataRoot, 'uid-a', 'from-a');
  persona.writePersonaSettings(first.backupRoot, { mode: 'shared', noticeDismissed: true, activeUid: 'uid-a' });
  persona.syncSharedPersonaForSwitch({
    dataRoot: first.dataRoot, backupRoot: first.backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-b', targetUid: 'uid-c',
  });
  assert.equal(readIdentity(path.join(first.dataRoot, 'user-uid-c-personal')), 'from-a-IDENTITY.md');
  assert.equal(readSettings(first.backupRoot).activeUid, 'uid-c');

  const second = tempRoots(t);
  persona.writePersonaSettings(second.backupRoot, { mode: 'shared', noticeDismissed: true, activeUid: 'uid-a' });
  const sharedDir = persona.sharedPersonaDir(second.backupRoot);
  fs.mkdirSync(sharedDir, { recursive: true });
  for (const name of ['IDENTITY.md', 'USER.md', 'SOUL.md']) fs.writeFileSync(path.join(sharedDir, name), `shared-${name}`);
  persona.syncSharedPersonaForSwitch({
    dataRoot: second.dataRoot, backupRoot: second.backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-b', targetUid: 'uid-c',
  });
  assert.equal(readIdentity(path.join(second.dataRoot, 'user-uid-c-personal')), 'shared-IDENTITY.md');
  assert.equal(readSettings(second.backupRoot).activeUid, 'uid-c');
});

test('没有任何可用来源时只对齐归属，不抛错也不阻断切号', (t) => {
  const { dataRoot, backupRoot } = tempRoots(t);
  persona.writePersonaSettings(backupRoot, { mode: 'shared', noticeDismissed: true, activeUid: 'uid-a' });
  const result = persona.syncSharedPersonaForSwitch({
    dataRoot, backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-b', targetUid: 'uid-c',
  });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'no-source');
  assert.equal(readSettings(backupRoot).activeUid, 'uid-c');
  assert.equal(fs.existsSync(path.join(dataRoot, 'user-uid-c-personal')), false);
});

test('同账号只对齐归属不改文件，目标缺失返回跳过', (t) => {
  const { dataRoot, backupRoot } = tempRoots(t);
  const ownDir = writePersona(dataRoot, 'uid-b', 'own-b');
  persona.writePersonaSettings(backupRoot, { mode: 'shared', noticeDismissed: true, activeUid: 'uid-a' });
  const healed = persona.syncSharedPersonaForSwitch({
    dataRoot, backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-b', targetUid: 'uid-b',
  });
  assert.equal(healed.skipped, true);
  assert.equal(healed.healed, true);
  assert.equal(readSettings(backupRoot).activeUid, 'uid-b');
  assert.equal(readIdentity(ownDir), 'own-b-IDENTITY.md');
  assert.equal(fs.existsSync(persona.sharedPersonaDir(backupRoot)), false);

  const missing = persona.syncSharedPersonaForSwitch({
    dataRoot, backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-b', targetUid: 'uid-ghost',
  });
  assert.equal(missing.skipped, true);
  assert.equal(missing.reason, 'target-missing');
  assert.equal(readSettings(backupRoot).activeUid, 'uid-b');
});

test('企业身份目录与非共享模式直接跳过', (t) => {
  const { dataRoot, backupRoot } = tempRoots(t);
  persona.writePersonaSettings(backupRoot, { mode: 'shared', noticeDismissed: true, activeUid: 'uid-a' });
  const scoped = persona.syncSharedPersonaForSwitch({
    dataRoot, backupRoot, accounts: [{ uid: 'uid-a', rawUid: 'raw-a' }, { uid: 'uid-c' }], sourceUid: 'uid-a', targetUid: 'uid-c',
  });
  assert.equal(scoped.skipped, true);
  assert.equal(readSettings(backupRoot).activeUid, 'uid-a');

  persona.writePersonaSettings(backupRoot, { mode: 'independent', noticeDismissed: true, activeUid: null });
  const independent = persona.syncSharedPersonaForSwitch({
    dataRoot, backupRoot, accounts: ACCOUNTS, sourceUid: 'uid-a', targetUid: 'uid-c',
  });
  assert.equal(independent.skipped, true);
});
