'use strict';
// CodeDaddy 会话读取：体积覆盖新旧落点，列表跳过官方不展示的空草稿会话。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const vm = require('node:vm');
const sessionSync = require('../../session-sync');
const { createCodeBuddyFiles } = require('../../codebuddy-files');
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-sizes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function write(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
}
function legacySession(root, uid, cwd, id, bytes) {
  const workspace = crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');
  const dir = path.join(root, uid, 'CodeBuddyIDE', uid, 'history', workspace, id);
  write(path.join(dir, 'messages.json'), bytes);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ messages: [] }));
  return dir;
}
function setup(t) {
  const legacyRoot = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(legacyRoot, 'workspace');
  return { legacyRoot, dataRoot, cwd, files: createCodeBuddyFiles({ root: legacyRoot, dataRoot, sync: sessionSync }) };
}
function seedSession({ files, legacyRoot, dataRoot, cwd }, id, writes = [], legacyBytes = 0) {
  files.register({ id, user_id: 'uid-a', cwd });
  for (const [file, bytes] of writes) write(path.join(dataRoot, file), bytes);
  if (legacyBytes) legacySession(legacyRoot, 'uid-a', cwd, id, legacyBytes);
}
test('CodeDaddy 会话体积取新落点与旧历史树的较大值，含 file-history 与 artifact-index', async (t) => {
  const ctx = setup(t); const { files, dataRoot } = ctx;
  seedSession(ctx, 'modern-only', [['projects/c-Users-x-work/modern-only.jsonl', 200]]);
  seedSession(ctx, 'legacy-only', [], 300);
  seedSession(ctx, 'both', [['projects/c-Users-x-work/both.jsonl', 500]], 100);
  seedSession(ctx, 'empty');
  seedSession(ctx, 'modern-extra', [['projects/p1/modern-extra.jsonl', 100], ['file-history/modern-extra/h.json', 50], ['artifact-index/modern-extra.json', 20]]);
  write(path.join(dataRoot, 'projects', 'c-Users-x-work', 'unregistered.jsonl'), 40);
  const sizes = await files.sessionSizes(['modern-only', 'legacy-only', 'both', 'empty', 'modern-extra', 'unregistered']);
  assert.equal(sizes.get('modern-only'), 200, '新落点会话不能读成 0 B');
  assert.ok(sizes.get('legacy-only') >= 300, '旧历史树会话不能读成 0 B');
  assert.equal(sizes.get('both'), 500, '两处都在时取较大值');
  assert.equal(sizes.get('empty'), 0, '真正空的会话是 0 而不是未知');
  assert.ok(sizes.get('modern-extra') >= 170, '新版 file-history 与 artifact-index 必须计入');
  assert.equal(sizes.get('unregistered'), 40, '未登记归属的会话按新落点计算');
});
test('新落点未知或读取失败时保持未知，旧树有正文仍按旧树算', async (t) => {
  const legacyRoot = tempRoot(t); const dataRoot = tempRoot(t); const cwd = path.join(legacyRoot, 'workspace');
  const unknown = createCodeBuddyFiles({ root: legacyRoot, dataRoot, sync: { readSessionSizes: async () => new Map([['unknown', null]]) } });
  unknown.register({ id: 'unknown', user_id: 'uid-a', cwd });
  assert.equal((await unknown.sessionSizes(['unknown'])).get('unknown'), null);
  const throwing = createCodeBuddyFiles({ root: legacyRoot, dataRoot, sync: { readSessionSizes: async () => { throw new Error('fs 不可读'); } } });
  throwing.register({ id: 'legacy-only', user_id: 'uid-a', cwd });
  legacySession(legacyRoot, 'uid-a', cwd, 'legacy-only', 300);
  assert.ok((await throwing.sessionSizes(['legacy-only'])).get('legacy-only') >= 300);
});
function draftSandbox(options = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('async function hideCodeBuddyDraftSessions(');
  const end = source.indexOf('\nconst CODEBUDDY_SESSIONS', start);
  assert.ok(start > 0 && end > start, 'hideCodeBuddyDraftSessions 必须可定位');
  const logs = [];
  const sandbox = {
    log: (line) => logs.push(line),
    PROFILE: { capabilities: { hideEmptyDraftSessions: options.enabled !== false } },
    codeBuddyFiles: { sessionSizes: options.failing ? async () => { throw new Error('fs 不可读'); } : async (ids) => new Map(ids.map((id) => [id, Object.prototype.hasOwnProperty.call(options.sizes || {}, id) ? options.sizes[id] : 0])) },
  };
  vm.createContext(sandbox);
  vm.runInContext('this.filter = ' + source.slice(start, end).trim() + ';', sandbox);
  return { filter: sandbox.filter, logs };
}
function items(records) {
  const list = records.map((record) => ({ key: 'session:' + record.conversationId, value: JSON.stringify(record) }));
  return { list, parsed: new Map(list.map((item, index) => [item, records[index]])) };
}
test('空草稿会话在读取阶段被跳过，无能力或体积未知时放行', async () => {
  const draft = draftSandbox({ sizes: { 'has-body': 512 } });
  const batch = items([
    { conversationId: 'draft', title: '', status: 'Pending' },
    { conversationId: 'has-body', title: '', status: 'Pending' },
    { conversationId: 'titled', title: '审查代码一致性', status: 'Pending' },
    { conversationId: 'working', title: '', status: 'Working' },
  ]);
  const kept = await draft.filter(batch.list, batch.parsed);
  assert.deepEqual(kept.map((item) => JSON.parse(item.value).conversationId), ['has-body', 'titled', 'working']);
  assert.ok(draft.logs.some((line) => line.includes('跳过 1 条空草稿会话')));
  const single = items([{ conversationId: 'draft', title: '', status: 'Pending' }]);
  for (const options of [{ enabled: false }, { sizes: { draft: null } }]) {
    assert.equal((await draftSandbox(options).filter(single.list, single.parsed)).length, 1, JSON.stringify(options));
  }
  const failing = draftSandbox({ failing: true });
  assert.equal((await failing.filter(single.list, single.parsed)).length, 1);
  assert.ok(failing.logs.some((line) => line.includes('本次不隐藏')));
});
test('daemon 装配把真实数据根交给 CodeBuddy 会话读取并接上草稿过滤', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(source, /createCodeBuddyFiles\(\{root: PROFILE\.historyRoot, dataRoot: PROFILE\.dataRoot,/);
  const readItems = source.slice(source.indexOf('readItems: async () => {'), source.indexOf('\n  writeChanges: async changes => {'));
  assert.match(readItems, /return hideCodeBuddyDraftSessions\(items, parsed\);/);
  assert.match(readItems, /parsed\.set\(item, r\);/);
});
