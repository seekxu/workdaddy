'use strict';
// 会话导入导出：上传上限、解压与磁盘门槛、无附件/旧版/无密码包、收集与导出对话框。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const test = require('node:test');
const vm = require('node:vm');
const {
  receiveSessionUpload, writeSessionTransfer, writeLegacySessionTransfer, readSessionTransfer,
  createSessionExportJobs, isSessionRecordArchivePath, MAX_SESSION_EXPORT_BYTES, MAX_SESSION_UPLOAD_BYTES, MAX_DECOMPRESSED_BYTES,
} = require('../../session-transfer.js');
const { remapSessionArchivePath, openEncryptedExport } = require('../../secure-transfer.js');
const root = path.join(__dirname, '..', '..', '..');
const daemonSource = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-session-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function metadataFrame(meta) {
  const data = Buffer.from(JSON.stringify(meta), 'utf8'); const prefix = Buffer.alloc(4); prefix.writeUInt32BE(data.length);
  return Buffer.concat([prefix, data]);
}
function rawArchiveFile(frames, password) {
  const header = Buffer.alloc(52); Buffer.from('WDS4\r\n\x1a\n').copy(header);
  crypto.randomFillSync(header, 8, 28);
  const key = crypto.scryptSync(password, header.subarray(8, 24), 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, header.subarray(24, 36));
  cipher.setAAD(header.subarray(0, 36));
  const body = Buffer.concat([cipher.update(zlib.gzipSync(Buffer.concat(frames.map(metadataFrame)))), cipher.final()]);
  cipher.getAuthTag().copy(header, 36);
  return Buffer.concat([header, body]);
}
function fakeRequest(chunks) {
  let destroyed = 0;
  return {
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
    destroy() { destroyed += 1; },
    get destroyedCount() { return destroyed; },
  };
}
function sessionFixture(dir, id, bytes) {
  const source = path.join(dir, id + '.jsonl');
  fs.writeFileSync(source, Buffer.alloc(bytes, 0x61));
  return { record: { id, title: '会话', user_id: 'uid-a' }, files: [{ path: 'projects/p1/' + id + '.jsonl', source, size: bytes }] };
}
function touch(file, data = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
test('chunked 上传按累计字节拦截上限、中止请求且不留半成品', async (t) => {
  const dir = temporaryDir(t);
  const GB = 1024 * 1024 * 1024;
  assert.deepEqual([MAX_SESSION_EXPORT_BYTES, MAX_SESSION_UPLOAD_BYTES, MAX_DECOMPRESSED_BYTES], [GB, GB, GB]);
  assert.match(daemonSource, /: 100 \* 1024 \* 1024;/, '自动同步保持 100MB');
  assert.match(daemonSource, /\) : 100000;/, '手动导出文件数配套 1GB');
  assert.match(daemonSource, /const MAX_READ_BODY_BYTES = 1024 \* 1024 \* 1024;/);
  assert.ok(daemonSource.includes('旧版 JSON 备份不能超过 1 GB'));
  const meta = metadataFrame({ password: 'pw' });
  const over = fakeRequest([meta, Buffer.alloc(60), Buffer.alloc(60)]);
  await assert.rejects(receiveSessionUpload(over, dir, { maxBytes: 64 }),
    (error) => error.code === 'SESSION_ARCHIVE_TOO_LARGE' && error.statusCode === 413 && /MB 上限/.test(error.message));
  assert.equal(over.destroyedCount, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
  const metaOver = fakeRequest([meta]);
  await assert.rejects(receiveSessionUpload(metaOver, dir, { maxBytes: 8 }), { code: 'SESSION_ARCHIVE_TOO_LARGE' });
  assert.equal(metaOver.destroyedCount, 1);
  const ok = fakeRequest([metadataFrame({ password: 'pw', targetUid: 'uid-a' }), Buffer.from('archive-bytes')]);
  const uploaded = await receiveSessionUpload(ok, dir, { maxBytes: 1024 });
  assert.deepEqual([uploaded.password, uploaded.targetUid, fs.readFileSync(uploaded.file, 'utf8'), ok.destroyedCount], ['pw', 'uid-a', 'archive-bytes', 0]);
});
test('无附件标记随归档回传，无密码包自动识别，有密码包仍拒绝空密码', async (t) => {
  const dir = temporaryDir(t);
  const session = sessionFixture(dir, 'sess-1', 32);
  const recordsFile = path.join(dir, 'records.wds');
  await writeSessionTransfer(recordsFile, [session], 'pw', { withoutAttachments: true });
  const records = await readSessionTransfer(recordsFile, 'pw', path.join(dir, 'st-a'));
  assert.deepEqual([records.withoutAttachments, records.sessions[0].files[0].path, fs.statSync(records.sessions[0].files[0].source).size], [true, 'projects/p1/sess-1.jsonl', 32]);
  const full = path.join(dir, 'full.wds');
  await writeSessionTransfer(full, [session], 'pw');
  assert.equal((await readSessionTransfer(full, 'pw', path.join(dir, 'st-b'))).withoutAttachments, false);
  const openFile = path.join(dir, 'open.wds');
  await writeSessionTransfer(openFile, [session], '', { passwordless: true });
  assert.equal(fs.readFileSync(openFile).subarray(0, 8).toString('latin1'), 'WDSU\r\n\x1a\n');
  const uploadDir = path.join(dir, 'uploads');
  fs.mkdirSync(uploadDir);
  const openChunks = [metadataFrame({ password: '', targetUid: 'uid-a' }), fs.readFileSync(openFile)];
  const uploaded = await receiveSessionUpload(fakeRequest(openChunks), uploadDir, { maxBytes: 10 * 1024 * 1024 });
  assert.deepEqual([uploaded.password, uploaded.targetUid], ['', 'uid-a']);
  assert.equal((await readSessionTransfer(uploaded.file, '', path.join(dir, 'st-open'))).sessions[0].files.length, 1);
  const locked = path.join(dir, 'locked.wds');
  await writeSessionTransfer(locked, [session], 'pw');
  await assert.rejects(readSessionTransfer(locked, '', path.join(dir, 'st-locked')), /密码不能为空/);
});
test('元数据帧计入解压上限，解压与磁盘预留不足均拒绝并清理暂存', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'meta.jsonl');
  fs.writeFileSync(source, '');
  const metaSession = { record: { id: 'sess-meta', title: 'x'.repeat(4096), user_id: 'uid-a' }, files: [{ path: 'projects/p1/sess-meta.jsonl', source, size: 0 }] };
  const metaFile = path.join(dir, 'meta.wds');
  await writeSessionTransfer(metaFile, [metaSession], 'pw');
  await assert.rejects(readSessionTransfer(metaFile, 'pw', path.join(dir, 'st-meta'), { maxDecompressedBytes: 1024 }),
    (error) => error.code === 'SESSION_ARCHIVE_TOO_LARGE' && error.statusCode === 413);
  const bigFile = path.join(dir, 'big.wds');
  await writeSessionTransfer(bigFile, [sessionFixture(dir, 'sess-2', 1536 * 1024)], 'pw');
  const staging = path.join(dir, 'st-big');
  await assert.rejects(readSessionTransfer(bigFile, 'pw', staging, { maxDecompressedBytes: 1024 * 1024 }),
    (error) => error.code === 'SESSION_ARCHIVE_TOO_LARGE' && error.statusCode === 413 && /1MB 上限/.test(error.message));
  assert.equal(fs.existsSync(staging), false);
  const spaceFile = path.join(dir, 'space.wds');
  await writeSessionTransfer(spaceFile, [sessionFixture(dir, 'sess-space', 32)], 'pw');
  const originalStatfs = fs.promises.statfs;
  let freeBytes = 600 * 1024 * 1024;
  fs.promises.statfs = async () => ({ bsize: 4096, bavail: Math.floor(freeBytes / 4096) });
  try {
    const blocked = path.join(dir, 'st-space');
    await assert.rejects(readSessionTransfer(spaceFile, 'pw', blocked), { code: 'SESSION_ARCHIVE_NO_SPACE', statusCode: 507 });
    assert.equal(fs.existsSync(blocked), false);
    assert.equal((await readSessionTransfer(spaceFile, 'pw', path.join(dir, 'st-small'), { maxDecompressedBytes: 1024 })).sessions.length, 1);
    freeBytes = 2 * 1024 * 1024 * 1024;
    assert.equal((await readSessionTransfer(spaceFile, 'pw', path.join(dir, 'st-ok'))).sessions.length, 1);
  } finally {
    fs.promises.statfs = originalStatfs;
  }
});
test('会话正文路径判定只认正文文件', () => {
  const cases = [
    ['projects/p1/sess-1.jsonl', false, true], ['projects/p1/sess-1/att.bin', false, false],
    ['workspace/sessions/sess-1/state.json', false, false], ['tasks/sess-1/task.json', false, false],
    ['projects\\p1\\sess-1.jsonl', false, false], ['projects/p1/../sess-1.jsonl', false, false],
    ['projects/p1/s1.jsonl', true, true], ['projects/p1/s1/att.bin', true, false],
    ['workspace/sessions/s1/index.json', true, true], ['workspace/sessions/s1/messages/m1.json', true, true],
    ['tasks/s1/task.json', true, false], ['file-history/s1/x', true, false],
    ['codebuddy-file-tree/s1/x', true, false], ['workspace/sessions/s1', true, false],
  ];
  for (const [file, modern, expected] of cases) assert.equal(isSessionRecordArchivePath(file, modern), expected, file);
});
test('导出任务传递不含附件与旧版标记并决定产物文件名', async (t) => {
  const dir = temporaryDir(t);
  const seen = [];
  const jobs = createSessionExportJobs({
    prepare: async (_ids, options) => { seen.push(['prepare', options]); return [sessionFixture(dir, 'sess-3', 4)]; },
    directory: async () => path.join(dir, 'out'), brand: 'Test',
    write: async (file, _sessions, _password, options) => { seen.push(['write', options]); await fs.promises.writeFile(file, 'wds'); },
    writeLegacy: async (file, _sessions, _password, options) => { seen.push(['legacy', options]); await fs.promises.writeFile(file, '{}'); },
  });
  const run = async (options) => {
    seen.length = 0; const job = jobs.start(['sess-3'], 'pw', options); await jobs.wait();
    return { job, done: jobs.get(job.id), seen: seen.slice() };
  };
  const records = await run({ withoutAttachments: true });
  assert.deepEqual([records.job.withoutAttachments, records.done.status, /-records\.wds$/.test(records.done.file)], [true, 'completed', true]);
  assert.equal(records.seen.every(([, options]) => options.withoutAttachments === true), true);
  const full = await run(undefined);
  assert.deepEqual([full.job.withoutAttachments, /-records/.test(full.done.file)], [false, false]);
  const legacy = await run({ legacy: true });
  assert.deepEqual([legacy.job.legacy, /-legacy\.json$/.test(legacy.done.file)], [true, true]);
  assert.deepEqual(legacy.seen.map(([stage]) => stage), ['prepare', 'legacy']);
});
test('旧版导出是 v2 信封、禁止无密码，并在读取前按大小拦截且不泄露本机路径', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'body.jsonl');
  await fs.promises.writeFile(source, '{"type":"user"}\n');
  const sessions = [{ record: { id: '11111111-1111-4111-8111-111111111111', title: '旧版' }, files: [{ path: 'projects/p/11111111-1111-4111-8111-111111111111.jsonl', source, size: 16 }] }];
  const file = path.join(dir, 'legacy.json'); await writeLegacySessionTransfer(file, sessions, 'pw-123456');
  const text = await fs.promises.readFile(file, 'utf8'); const envelope = JSON.parse(text);
  assert.deepEqual([envelope.version, envelope.compression], [2, undefined]);
  const payload = openEncryptedExport(text, 'sessions', 'pw-123456', 'workbuddy-cn');
  assert.equal(Buffer.from(payload.sessions[0].files[0].data, 'base64').toString('utf8'), '{"type":"user"}\n');
  assert.throws(() => openEncryptedExport(text, 'sessions', '', 'workbuddy-cn'), /密码不能为空/);
  await assert.rejects(writeLegacySessionTransfer(path.join(dir, 'open.json'), sessions, '', { passwordless: true }), /不允许无密码/);
  const originalStat = fs.promises.stat; const originalReadFile = fs.promises.readFile; let reads = 0;
  fs.promises.stat = async (target, ...rest) => path.resolve(String(target)) === path.resolve(source)
    ? { isFile: () => true, size: 161 * 1024 * 1024 } : originalStat.call(fs.promises, target, ...rest);
  fs.promises.readFile = async (...args) => { reads += 1; return originalReadFile.apply(fs.promises, args); };
  try {
    await assert.rejects(writeLegacySessionTransfer(path.join(dir, 'big.json'), sessions, 'pw-123456'), /160MB/);
    assert.equal(reads, 0);
  } finally {
    fs.promises.stat = originalStat; fs.promises.readFile = originalReadFile;
  }
  const missing = [{ record: { id: '44444444-4444-4444-8444-444444444444', title: '旧版' }, files: [{ path: 'projects/p/44444444-4444-4444-8444-444444444444.jsonl', source: path.join(dir, 'missing', 'file.jsonl'), size: 1 }] }];
  await assert.rejects(writeLegacySessionTransfer(path.join(dir, 'missing.json'), missing, 'pw-123456'),
    (error) => !String(error.message).includes(dir) && /读取会话文件失败/.test(error.message));
});
test('导入对 null 或畸形归档元数据抛固定中文错误而非 TypeError', async (t) => {
  const dir = temporaryDir(t);
  const archive = { type: 'archive', version: 4, count: 1 };
  const cases = [
    ['root-null', [null]], ['root-array', [[]]],
    ['meta-null', [archive, null]],
    ['record-null', [archive, { type: 'session', record: null, count: 0 }]],
    ['record-array', [archive, { type: 'session', record: [], count: 0 }]],
  ];
  for (const [name, frames] of cases) {
    const file = path.join(dir, name + '.wds');
    fs.writeFileSync(file, rawArchiveFile(frames, 'pw-123456'));
    await assert.rejects(readSessionTransfer(file, 'pw-123456', path.join(dir, 'st-' + name)),
      (error) => !(error instanceof TypeError) && /会话归档元数据无效/.test(error.message));
  }
});

function collectSandbox(codeBuddyFiles, maxFiles = 100000) {
  const start = daemonSource.indexOf('function archiveRelativePath(wbHome, target) {');
  const end = daemonSource.indexOf('function ensureArchiveParentNoFollow', start);
  assert.ok(start > 0 && end > start);
  const sandbox = {
    fs, path, codeBuddyFiles, remapSessionArchivePath, isSessionRecordArchivePath, MAX_SESSION_EXPORT_FILES: maxFiles,
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,200}$/.test(String(id)),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.collectSessionArchiveFiles = collectSessionArchiveFiles;', sandbox);
  return sandbox;
}
test('不含附件只收集会话正文，CodeBuddy 走轻量定位', (t) => {
  const home = temporaryDir(t);
  const id = 'sess-records';
  touch(path.join(home, 'projects', 'p1', id + '.jsonl'), '{}');
  touch(path.join(home, 'projects', 'p1', id, 'att.bin'), 'x');
  touch(path.join(home, 'workspace', 'sessions', id, 'state.json'), '{}');
  touch(path.join(home, 'tasks', id, 'task.json'), '{}');
  const sandbox = collectSandbox(null);
  const full = sandbox.collectSessionArchiveFiles(home, id);
  const records = sandbox.collectSessionArchiveFiles(home, id, { withoutAttachments: true });
  assert.deepEqual([full.length, [...records.map((entry) => entry.path)]], [4, ['projects/p1/' + id + '.jsonl']]);
  const calls = [];
  const cb = collectSandbox({
    collect: (sessionId, options) => {
      calls.push({ id: sessionId, options });
      const all = [{ path: 'workspace/sessions/s1/index.json', source: 'a', size: 1 }, { path: 'workspace/sessions/s1/messages/m1.json', source: 'b', size: 1 }, { path: 'tasks/s1/task.json', source: 'c', size: 1 }];
      return options && options.recordsOnly ? all.slice(0, 2) : all;
    },
  });
  const cbRecords = cb.collectSessionArchiveFiles('C:/home', 's1', { withoutAttachments: true });
  assert.deepEqual([...cbRecords.map((entry) => entry.path)], ['workspace/sessions/s1/index.json', 'workspace/sessions/s1/messages/m1.json']);
  assert.deepEqual([calls[0].id, calls[0].options.recordsOnly], ['s1', true]);
});
test('会话导出对话框允许无密码，映射不含附件与旧版密码标记', async () => {
  const source = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = source.indexOf('function exportFormatKey() {');
  const end = source.indexOf('function groupSessionsForKey', start);
  assert.ok(start > 0 && end > start);
  const calls = { modals: [], api: [] };
  const sandbox = {
    Array, String, JSON, Promise, WBS_LANGUAGE: 'zh', PROFILE_ID: 'workbuddy-cn', root: {}, toast() {}, sessionsState: {},
    window: { localStorage: { getItem: () => null, setItem() {} } }, openSecureTransferModal: (options) => calls.modals.push(options),
    api: (url, init) => { calls.api.push({ url, init }); return Promise.resolve({ job: { id: 'j' } }); },
    renderSessionExport() {}, pollSessionExport() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.openSessionExportDialog = openSessionExportDialog;', sandbox);
  sandbox.openSessionExportDialog(['s1'], '会话');
  const modal = calls.modals[0];
  assert.deepEqual([modal.passwordOptional, modal.switches[0].id, modal.choices.options.find((option) => option.value === 'legacy').forcePassword], [true, 'withoutAttachments', true]);
  await modal.onConfirm('', ['s1'], { format: 'new', withoutAttachments: true });
  const openBody = JSON.parse(calls.api[0].init.body); assert.deepEqual([openBody.passwordless, openBody.withoutAttachments], [true, true]);
  await modal.onConfirm('', ['s1'], { format: 'legacy' });
  assert.equal(JSON.parse(calls.api[1].init.body).passwordless, false);
});

test('附件超过上限时导出降级为仅会话记录并给出提示', async (t) => {
  const home = temporaryDir(t);
  const id = 'sess-many-attachments';
  touch(path.join(home, 'projects', 'p1', id + '.jsonl'), '{"type":"user"}\n');
  for (let i = 0; i < 5; i++) touch(path.join(home, 'projects', 'p1', id, 'att-' + i + '.bin'), 'x');
  const start = daemonSource.indexOf('async function prepareSessionExport(ids, options = {}) {');
  const end = daemonSource.indexOf('async function exportSessions(', start);
  assert.ok(start > 0 && end > start);
  const sandbox = {
    MAX_SESSION_EXPORT_FILES: 2,
    SESSION_COPY_COLUMNS: ['id', 'user_id'],
    PROFILE: { dataRoot: home },
    normalizeSessionIdBatch: (ids) => (Array.isArray(ids) ? ids.map(String) : []),
    sqlPlaceholders: (arr) => arr.map(() => '?').join(','),
    sqliteQuery: async () => [{ id, user_id: 'u1' }],
    collectSessionArchiveFiles: collectSandbox(null, 2).collectSessionArchiveFiles,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.prepareSessionExport = prepareSessionExport;', sandbox);
  const sessions = await sandbox.prepareSessionExport([id], {});
  assert.equal(sessions.length, 1);
  assert.deepEqual(Array.from(sessions[0].files, (entry) => entry.path), ['projects/p1/' + id + '.jsonl']);
  assert.match(sessions.warning, /2 个 已改为仅导出会话记录/);
});

test('后台导出任务把附件降级提示写入 job.warning', async (t) => {
  const dir = temporaryDir(t);
  const jobs = createSessionExportJobs({
    prepare: async () => Object.assign([{ record: { id: 's1' }, files: [] }], { warning: '附件文件超过上限 已改为仅导出会话记录' }),
    directory: () => dir,
    brand: 'Test',
    write: async (file) => { fs.writeFileSync(file, 'ok'); },
  });
  jobs.start(['s1'], 'pw');
  const done = await jobs.wait();
  assert.equal(done.status, 'completed');
  assert.match(done.warning, /仅导出会话记录/);
  assert.equal(done.withoutAttachments, true);
});

test('导出进度弹窗展示附件降级提示', () => {
  const source = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = source.indexOf('function renderSessionExport(job) {');
  const end = source.indexOf('function dismissSessionExport()', start);
  assert.ok(start > 0 && end > start);
  const detail = { textContent: '' };
  const button = { disabled: false };
  const card = {
    hidden: false,
    querySelector: (selector) => selector === '[data-export-detail]' ? detail :
      selector === '#wbs-sess-export' ? button : { textContent: '', hidden: false, disabled: false, classList: { toggle() {} }, focus() {} },
  };
  const sandbox = {
    sessionsState: { exportModal: card }, sessionsPane: { querySelector: () => button },
    setBuildTimeout() {}, wbsTranslateString: (s) => s, WBS_LANGUAGE: 'zh', sessionCopySizeText: () => '', alive: true,
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.renderSessionExport = renderSessionExport;', sandbox);
  sandbox.renderSessionExport({ status: 'completed', running: false, file: 'out.wds', warning: '附件文件超过 20000 个 已改为仅导出会话记录' });
  assert.equal(detail.textContent, 'out.wds 附件文件超过 20000 个 已改为仅导出会话记录');
});

test('新版导出超过体积上限时明确报错并清理半成品', async (t) => {
  const dir = temporaryDir(t);
  const file = path.join(dir, 'out.wds');
  await assert.rejects(writeSessionTransfer(file, [sessionFixture(dir, 's1', 16 * 1024 * 1024 + 1)], 'pw-123456', { maxBytes: 16 * 1024 * 1024 }),
    /会话超过 16MB 上限 请勾选不含附件或拆分导出/);
  assert.equal(fs.existsSync(file), false);
});
