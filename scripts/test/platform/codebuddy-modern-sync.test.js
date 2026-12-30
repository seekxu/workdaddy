'use strict';

// CodeDaddy 新格式会话（projects JSONL、file-history、artifact-index）的同步、导入与清理。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sessionSync = require('../../session-sync');
const tokenStats = require('../../token-stats');
const { createCodeBuddyFiles } = require('../../codebuddy-files');
const { isSessionRecordArchivePath } = require('../../session-transfer');
const { remapSessionArchivePath } = require('../../secure-transfer');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-modern-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
}

const transcript = (sessionId, extra = {}) => JSON.stringify({ type: 'message', sessionId, message: { role: 'user', content: 'hello' }, ...extra }) + '\n';
const workspaceHash = (cwd) => crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');

function adapter(t) {
  const root = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(root, 'workspace');
  return { root, dataRoot, cwd, files: createCodeBuddyFiles({ root, dataRoot, sync: sessionSync }) };
}

test('新格式正文可快照同步、导出导入并改写会话标识', async (t) => {
  const { root, dataRoot, cwd, files } = adapter(t);
  files.register({ id: 'source', user_id: 'uid-a', cwd });
  files.register({ id: 'target', user_id: 'uid-b', cwd });
  files.register({ id: 'imported', user_id: 'uid-b', cwd });
  const body = transcript('source');
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), body);

  const source = await files.sync.readSnapshotAsync(dataRoot, 'source', ['target']);
  assert.deepEqual([source.records.length, source.transcriptKey], [1, 'projects/p1/__session__.jsonl']);
  const target = await files.sync.readSnapshotAsync(dataRoot, 'target', ['source']); assert.equal(target.records, null, '目标尚未复制时没有正文');
  const result = await sessionSync.applySnapshotAsync(source, target, { backupRoot: path.join(root, 'sync-backups') });
  assert.equal(result.copied, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'target.jsonl'), 'utf8')).sessionId, 'target', '复制后改写运行时会话标识');
  const copied = await files.sync.readSnapshotAsync(dataRoot, 'target', ['source']);
  assert.equal(sessionSync.compareSnapshots(source, copied).kind, 'equal');

  const collected = files.collect('source');
  assert.deepEqual(collected.map((entry) => entry.path), ['projects/p1/source.jsonl']);
  assert.equal(isSessionRecordArchivePath(collected[0].path, true), true, '新版 JSONL 必须算会话正文');
  await files.restore({ record: { id: 'source' }, files: [{ path: 'projects/p1/source.jsonl', data: Buffer.from(body).toString('base64') }] }, 'imported', false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'imported.jsonl'), 'utf8')).sessionId, 'imported');
  assert.equal(fs.existsSync(path.join(root, 'uid-b')), false, '新正文恢复不得回写旧历史根');
});

test('Token 统计同时读取新 JSONL 与旧请求索引，并跳过损坏行', async (t) => {
  const { root, dataRoot, cwd, files } = adapter(t);
  files.register({ id: 'modern', user_id: 'uid-a', cwd });
  const now = Date.now();
  const modern = path.join(dataRoot, 'projects', 'p1', 'modern.jsonl');
  write(modern, [
    JSON.stringify({ type: 'message', sessionId: 'modern', timestamp: now, message: { usage: { input_tokens: 10, output_tokens: 5 } } }),
    '{"type":"message","truncated":',
    JSON.stringify({ type: 'message', sessionId: 'modern', timestamp: now, message: { usage: { input_tokens: 4, output_tokens: 1 } } }),
  ].join('\n') + '\n');
  const legacy = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', 'w1', 'legacy', 'index.json');
  write(legacy, JSON.stringify({ requests: [{ timestamp: now, model: 'm1', message: { usage: { input_tokens: 20, output_tokens: 7 } } }] }));

  const options = files.tokenOptions({ refresh: true });
  assert.ok(options.files.includes(modern) && options.files.includes(legacy), '新旧 Token 来源都保留');
  assert.deepEqual([options.sourceSession(modern), options.sessionAccounts.modern], ['modern', 'uid-a']);
  const modernRecords = options.readRecords(fs.readFileSync(modern, 'utf8'));
  assert.equal(modernRecords.length, 2, '损坏行跳过而不是拖垮整份统计');
  assert.ok(modernRecords.every((record) => record && typeof record === 'object') && JSON.parse(JSON.stringify(modernRecords[0])).message.usage.input_tokens === 10);
  const stats = tokenStats.scanTokenStats(dataRoot, { files: [modern], readRecords: options.readRecords, now });
  assert.deepEqual([stats.parsedLines, stats.totals.input, stats.totals.output], [2, 14, 6]);
  assert.equal(options.readRecords(fs.readFileSync(legacy, 'utf8')).length, 1, '旧 requests 仍返回对象数组');
});

test('空消息索引错误文案命中 daemon 自动切号忽略名单', (t) => {
  const { root, cwd, files } = adapter(t);
  files.register({ id: 'legacy-empty', user_id: 'uid-a', cwd });
  write(path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspaceHash(cwd), 'legacy-empty', 'index.json'), JSON.stringify({ messages: [] }));
  let error = null;
  try { files.snapshot(null, 'legacy-empty'); } catch (caught) { error = caught; }
  assert.equal(error && error.message, '会话消息文件没有消息 未同步');
  const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const ignored = new Set([...daemon.matchAll(/'([^'\n]*未同步)'/g)].map((match) => match[1]));
  assert.ok(ignored.has(error.message), '生产错误文案必须命中 daemon 忽略名单');
});

test('指纹与删除覆盖新正文、附件及新版存储，正文存在性随删除更新', async (t) => {
  const { dataRoot, cwd, files } = adapter(t);
  const row = { id: 'modern', user_id: 'uid-a', cwd };
  files.register(row);
  const body = path.join(dataRoot, 'projects', 'p1', 'modern.jsonl');
  const attachment = path.join(dataRoot, 'projects', 'p1', 'modern', 'artifact.bin');
  const history = path.join(dataRoot, 'file-history', 'modern', 'checkpoint.json');
  const index = path.join(dataRoot, 'artifact-index', 'modern.json');
  write(body, transcript('modern'));
  write(attachment, 'artifact');
  write(history, JSON.stringify({ v: 1 }));
  write(index, JSON.stringify({ artifacts: [] }));
  assert.deepEqual([files.hasContent(row), files.hasContent({ ...row, id: 'missing' }), files.hasContent({ ...row, cwd: 'relative/path' })], [true, false, false]);

  let before = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  fs.appendFileSync(body, transcript('modern', { message: { role: 'assistant', content: 'second' } }));
  let after = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  assert.notEqual(before, after, '正文变化改变指纹');
  write(history, JSON.stringify({ v: 2, changed: true }));
  before = after;
  after = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  assert.notEqual(before, after, '新版 file-history 变化改变指纹');
  write(index, JSON.stringify({ artifacts: [{ id: 'x' }] }));
  assert.notEqual(after, await files.sync.readSessionFingerprintAsync(dataRoot, 'modern'), '新版 artifact-index 变化改变指纹');

  let committed = false;
  await files.deleteSessions(['modern'], async () => { committed = true; });
  assert.equal(committed, true);
  for (const file of [body, attachment, history, index]) assert.equal(fs.existsSync(file), false, '删除必须清理: ' + file);
  assert.equal(files.hasContent(row), false, '删除后判定为不可恢复');

  write(body, transcript('modern'));
  write(history, JSON.stringify({ v: 3 }));
  write(index, JSON.stringify({ artifacts: [] }));
  assert.ok(files.remove('modern') >= 3, '直接删除覆盖新正文与两个新版目录');
  for (const file of [body, history, index]) assert.equal(fs.existsSync(file), false, 'remove 必须清理: ' + file);
});

test('新版 file-history 与 artifact-index 往返导入，命名空间隔离且保留深层同名片段', async (t) => {
  const { root, dataRoot, cwd, files } = adapter(t);
  files.register({ id: 'source', user_id: 'uid-a', cwd });
  files.register({ id: 'imported', user_id: 'uid-b', cwd });
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), transcript('source'));
  write(path.join(dataRoot, 'projects', 'p1', 'source', '__session__', '__session__.jsonl'), 'nested');
  write(path.join(dataRoot, 'file-history', 'source', 'checkpoint.json'), JSON.stringify({ snapshot: 1, sessionId: 'source' }));
  write(path.join(dataRoot, 'file-history', 'source', 'modern.json'), '{"where":"new"}');
  write(path.join(dataRoot, 'artifact-index', 'source.json'), JSON.stringify({ artifacts: [{ id: 'a1', _meta: { ownerConversationId: 'source' } }] }));
  const workspace = workspaceHash(cwd);
  const legacyRoot = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a');
  write(path.join(legacyRoot, 'check-point', workspace, 'source', 'legacy.json'), '{"where":"old"}');
  const legacyHistory = path.join(legacyRoot, 'history', workspace, 'source');
  write(path.join(legacyHistory, '__session__', '__session__.json'), JSON.stringify({ sessionId: 'source' }));

  const keys = [...files.snapshot(null, 'source').files.keys()];
  assert.ok(keys.includes('store/file-history/__session__/checkpoint.json') && keys.includes('store/file-history/__session__/modern.json') && keys.includes('artifact-index/__session__.json') && keys.includes('file-history/__session__/legacy.json'));
  const collected = files.collect('source');
  assert.equal(collected.find((entry) => entry.path.endsWith('/__session__.jsonl')).path, 'projects/p1/source/__session__/__session__.jsonl', '深层同名片段不能改名');
  assert.ok(collected.some((entry) => entry.path.endsWith('workspace/sessions/source/__session__/__session__.json')), '旧历史树深层同名 JSON 保留原路径');
  for (const entry of collected) assert.doesNotThrow(() => remapSessionArchivePath(entry.path, 'source', 'source'));
  await files.restore({ record: { id: 'source' }, files: collected.map((entry) => ({ path: entry.path, data: fs.readFileSync(entry.source).toString('base64') })) }, 'imported', false);

  assert.equal(fs.readFileSync(path.join(dataRoot, 'file-history', 'imported', 'checkpoint.json'), 'utf8'), JSON.stringify({ snapshot: 1, sessionId: 'source' }));
  assert.equal(fs.readFileSync(path.join(dataRoot, 'file-history', 'imported', 'modern.json'), 'utf8'), '{"where":"new"}');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, 'artifact-index', 'imported.json'), 'utf8')).artifacts[0]._meta.ownerConversationId, 'imported', '产物归属改写为新 id');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'imported.jsonl'), 'utf8')).sessionId, 'imported');
  assert.equal(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'imported', '__session__', '__session__.jsonl'), 'utf8'), 'nested');
  const importedLegacy = path.join(root, 'uid-b', 'CodeBuddyIDE', 'uid-b', 'history', workspace, 'imported');
  assert.equal(JSON.parse(fs.readFileSync(path.join(importedLegacy, '__session__', '__session__.json'), 'utf8')).sessionId, 'imported');
  assert.equal(fs.existsSync(path.join(root, 'uid-b', 'CodeBuddyIDE', 'uid-b', 'check-point', workspace, 'imported', 'legacy.json')), false, '旧 check-point 不得回写');
  const restoredKeys = [...files.snapshot(null, 'imported').files.keys()];
  assert.ok(restoredKeys.includes('store/file-history/__session__/checkpoint.json') && restoredKeys.includes('artifact-index/__session__.json'));
});

test('主记录轻量定位不读附件目录，recordsOnly 不含大附件', (t) => {
  const { root, dataRoot, cwd, files } = adapter(t);
  files.register({ id: 'modern', user_id: 'uid-a', cwd });
  write(path.join(dataRoot, 'projects', 'p1', 'modern.jsonl'), transcript('modern'));
  const attachmentDir = path.join(dataRoot, 'projects', 'p1', 'modern');
  write(path.join(attachmentDir, 'huge.bin'), Buffer.alloc(1024 * 1024, 9));
  write(path.join(attachmentDir, '__session__', 'nested.txt'), 'nested');
  const workspace = workspaceHash(cwd);
  const legacyBase = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'modern');
  write(path.join(legacyBase, 'index.json'), JSON.stringify({ messages: [{ id: 'm1' }] }));
  write(path.join(legacyBase, 'messages', 'm1.json'), JSON.stringify({ id: 'm1' }));
  write(path.join(legacyBase, 'huge.bin'), Buffer.alloc(1024 * 1024, 8));

  const readFiles = []; const listedDirs = [];
  const originalRead = fs.readFileSync; const originalReaddir = fs.readdirSync;
  fs.readFileSync = function (file, ...rest) { readFiles.push(String(file)); return originalRead.call(this, file, ...rest); };
  fs.readdirSync = function (dir, ...rest) { listedDirs.push(String(dir)); return originalReaddir.call(this, dir, ...rest); };
  let located;
  try { located = files.locateSessionRecordFiles('modern'); } finally { fs.readFileSync = originalRead; fs.readdirSync = originalReaddir; }
  assert.equal(readFiles.length, 0, '定位主记录不能读取文件内容');
  assert.ok(!listedDirs.some((dir) => dir === attachmentDir || dir.startsWith(attachmentDir + path.sep)), '不能遍历附件目录');
  const expected = ['projects/p1/modern.jsonl', 'workspace/sessions/modern/index.json', 'workspace/sessions/modern/messages/m1.json'];
  assert.deepEqual(located.files.map((entry) => entry.path).sort(), expected);
  assert.deepEqual(located.transcripts.map((entry) => entry.path), ['projects/p1/modern.jsonl']);
  const recordsOnly = files.collect('modern', { recordsOnly: true });
  assert.deepEqual(recordsOnly.map((entry) => entry.path).sort(), expected, '不含附件导出只收主记录');
  assert.ok(recordsOnly.every((entry) => entry.size < 1024 * 1024), '导出列表不含大附件');

  files.register({ id: 'legacy-only', user_id: 'uid-a', cwd });
  const legacyOnlyBase = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'legacy-only');
  write(path.join(legacyOnlyBase, 'index.json'), JSON.stringify({ messages: [{ id: 'm2' }] }));
  write(path.join(legacyOnlyBase, 'messages', 'm2.json'), JSON.stringify({ id: 'm2' }));
  write(path.join(legacyOnlyBase, 'attachments', 'huge.bin'), Buffer.alloc(1024 * 1024, 7));
  const legacyOnly = files.locateSessionRecordFiles('legacy-only');
  assert.deepEqual(legacyOnly.files.map((entry) => entry.path).sort(), ['workspace/sessions/legacy-only/index.json', 'workspace/sessions/legacy-only/messages/m2.json']);
  assert.deepEqual(legacyOnly.transcripts, []);
  assert.ok(files.collect('legacy-only', { recordsOnly: true }).every((entry) => !entry.path.includes('huge.bin')));
});
