'use strict';

// 自动化会话保留：档位与记录、空壳判定、清理预览/确认与回收站账本。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const retention = require('../../automation-session-retention.js');

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('保留档位归一化与设置读写', (t) => {
  const K = retention;
  assert.equal(K.normalizeKeep(0), 0); assert.equal(K.normalizeKeep('0'), 0); assert.equal(K.normalizeKeep(9), 5);
  assert.equal(K.normalizeKeep(-3), 0); assert.equal(K.normalizeKeep(2.4), 2); assert.equal(K.normalizeKeep('3'), 3);
  for (const v of [undefined, null, '', '   ', false, true, 'abc']) assert.equal(K.normalizeKeep(v), K.DEFAULT_KEEP, `非法档位 ${String(v)} 回落缺省`);
  assert.deepEqual(K.normalizeSettings({ keep: null }), { enabled: false, keep: K.DEFAULT_KEEP }); assert.deepEqual(K.normalizeSettings({ keep: '0' }), { enabled: false, keep: 0 });
  const dir = tempDir(t);
  assert.deepEqual(K.readSettings(dir), { enabled: false, keep: K.DEFAULT_KEEP });
  K.writeSettings(dir, { enabled: true, keep: 4 }); assert.deepEqual(K.readSettings(dir), { enabled: true, keep: 4 });
  fs.writeFileSync(path.join(dir, 'automation-session-retention.json'), '{oops');
  assert.deepEqual(K.readSettings(dir), { enabled: false, keep: K.DEFAULT_KEEP });
});

test('会话记录去重排序、运行结束回写、收敛与上限', (t) => {
  const K = retention; const dir = tempDir(t);
  K.recordSession(dir, { taskId: 'task-a', sessionId: 's1', at: 1000 }); K.recordSession(dir, { taskId: 'task-a', sessionId: 's2', runId: 'run2', status: 'running', at: 2000 }); K.recordSession(dir, { taskId: 'task-a', sessionId: 's1', runId: 'run1', status: 'running', at: 3000 });
  let list = K.readTracking(dir).sessions['task-a'];
  assert.deepEqual(list.map((i) => i.sessionId), ['s2', 's1']); assert.equal(list[1].at, 3000, '重复记录以最新时间为准');
  assert.deepEqual(K.markRunResult(dir, { taskId: 'task-a', runId: 'run1', status: 'failed' }), { updated: 1 });
  list = K.readTracking(dir).sessions['task-a']; assert.equal(list[1].status, 'failed'); assert.equal(list[0].status, 'running', '未结束运行保持 running');
  assert.equal(K.markRunResult(dir, { taskId: 'task-a', runId: 'run1', status: 'running' }).updated, 0, '运行中不是终态');
  assert.deepEqual(K.reconcileRunning(dir), { updated: 1 }); assert.equal(K.readTracking(dir).sessions['task-a'][0].status, 'failed', '遗留运行中记录收敛为失败');
  K.recordSession(dir, { taskId: 'task-c', sessionId: 'c1', status: 'success', at: 1000 }); K.recordSession(dir, { taskId: 'task-c', sessionId: 'c2', status: 'success', at: 2000 }); K.recordSession(dir, { taskId: 'task-d', sessionId: 'd1', status: 'success', at: 1000 });
  assert.deepEqual(K.planAllPrune(K.readTracking(dir), 1), [{ taskId: 'task-c', drop: ['c1'] }], '每个任务各自计算保留次数');
  K.forgetSessions(dir, 'task-a', ['s1', 's2']); assert.equal(K.readTracking(dir).sessions['task-a'], undefined, '清空后不留空数组');
  for (let i = 0; i < 70; i++) K.recordSession(dir, { taskId: 'task-b', sessionId: 's' + i, at: 1000 + i });
  list = K.readTracking(dir).sessions['task-b'];
  assert.equal(list.length, 60); assert.equal(list[list.length - 1].sessionId, 's69');
});

test('保留计划：只丢更早成功会话，运行中与最近失败受保护', () => {
  const K = retention;
  const entries = [
    { sessionId: 'ok1', status: 'success', at: 1000 }, { sessionId: 'run', status: 'running', at: 2000 },
    { sessionId: 'fail1', status: 'failed', at: 3000 }, { sessionId: 'cancel1', status: 'cancelled', at: 4000 },
    { sessionId: 'ok2', status: 'success', at: 5000 }, { sessionId: 'ok3', status: 'success', at: 6000 },
  ];
  assert.deepEqual(K.planPrune(entries, 1), { drop: ['ok1', 'ok2'], kept: ['run', 'fail1', 'cancel1', 'ok3'] });
  assert.deepEqual(K.planPrune(entries, 0), { drop: ['ok1', 'ok2'], kept: ['run', 'fail1', 'cancel1', 'ok3'] }, '0 次仍保留最近一次与受保护会话');
  assert.deepEqual(K.planPrune(entries.slice(0, 3), 5), { drop: [], kept: ['ok1', 'run', 'fail1'] });
  const seven = Array.from({ length: 7 }, (_, i) => ({ sessionId: 'f' + i, status: 'failed', at: 1000 + i }));
  const capped = K.planPrune(seven, 3); assert.deepEqual(capped.drop, ['f0', 'f1'], '失败会话最多保护最近 5 条'); assert.equal(capped.kept.length, 5);
});

test('转录判定、空壳判定与回收站账本', (t) => {
  const K = retention;
  assert.equal(K.classifyTranscriptText(''), 'empty'); assert.equal(K.classifyTranscriptText('  \n\r\n'), 'empty'); assert.equal(K.classifyTranscriptText('\n{"type":"session-meta"}\n\n'), 'empty');
  assert.equal(K.classifyTranscriptText('{"type":"session-meta"}\n{"type":"assistant"}\n'), 'content'); assert.equal(K.classifyTranscriptText('not-json\n'), 'content', '解析不了的行宁可留着');
  assert.equal(K.classifyTranscriptText(null), 'unreadable');
  const hour = 60 * 60 * 1000; const now = 30 * hour;
  const base = { id: 's1', title: '', custom_title: '', created_at: now - 25 * hour, updated_at: now - 25 * hour, is_background_automation: 0, deleted_at: null };
  assert.equal(K.isEmptyShellSession(base, 'empty', now), true); assert.equal(K.SHELL_MIN_AGE_MS, 24 * hour);
  assert.equal(K.isEmptyShellSession(base, 'unreadable', now), false); assert.equal(K.isEmptyShellSession(base, 'content', now), false); assert.equal(K.isEmptyShellSession(base, 'missing', now), false);
  for (const patch of [{ title: '标题' }, { custom_title: '改名' }, { is_background_automation: 1 }, { deleted_at: 123 }, { created_at: now - 23 * hour, updated_at: now - 23 * hour }]) assert.equal(K.isEmptyShellSession({ ...base, ...patch }, 'empty', now), false);
  const dir = tempDir(t); const day = 24 * hour;
  K.recordPruned(dir, ['s1', 's2'], 1000); K.recordPruned(dir, ['s1'], 2000);
  assert.equal(K.readTracking(dir).retired.length, 2, '重复登记不产生第二条');
  assert.deepEqual(K.planRetiredPurge(K.readTracking(dir), 1000 + day), []); assert.deepEqual(K.planRetiredPurge(K.readTracking(dir), 1000 + K.RETIRED_KEEP_MS), ['s1', 's2']);
  K.forgetRetired(dir, ['s1']); assert.deepEqual(K.readTracking(dir).retired.map((i) => i.sessionId), ['s2']); assert.equal(K.RETIRED_KEEP_MS, 7 * day);
});

function cleanupEmptySandbox(rows) {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/sessions/cleanup-empty') {");
  const end = daemonSource.indexOf('\n  }\n  // 永久清理官方客户端已软删除的会话', start);
  assert.ok(start > 0 && end > start, 'cleanup-empty 处理器必须可定位');
  const responses = [];
  const calls = { softDelete: [], recordPruned: [], gate: 0 };
  const sandbox = {
    DATA_DIR: '/tmp/fake-data-dir',
    json: (res, code, obj) => { responses.push({ code, obj }); res.code = code; res.body = obj; },
    log: () => {},
    assertAccountSwitchIdle: async () => { calls.gate += 1; return () => {}; },
    sqliteQuery: async () => rows,
    findShellSessionIds: async (candidates) => candidates.filter((row) => row._shell === true).map((row) => row.id),
    softDeleteAutomationSessions: async (ids, reason) => { calls.softDelete.push({ ids: ids.slice(), reason }); return { deleted: ids.length, ids: ids.slice(), hard: false }; },
    automationSessionRetention: { recordPruned: (...args) => calls.recordPruned.push(args) },
    refreshWorkBuddySessionList: async () => {}, SESSION_SEARCH: { initialize: async () => {} },
    currentAccount: () => ({ uid: 'uid-a' }),
  };
  vm.createContext(sandbox);
  vm.runInContext('this.handle = function (req, res, p, readBody) {' + daemonSource.slice(start, end + 4) + '\n};', sandbox);
  return { calls, run: (body) => { const res = {}; return sandbox.handle({ method: 'POST' }, res, '/api/sessions/cleanup-empty', async () => body).then(() => responses[responses.length - 1] || { code: res.code, obj: res.body }); } };
}

test('清理空壳会话：只读预览列清单并截断 100 条，确认后才清理并登记账本', async () => {
  const rows = [
    { id: 'sess-1', user_id: 'uid-a', title: '', custom_title: '', created_at: 1000, updated_at: 1100, _shell: true },
    { id: 'sess-2', user_id: 'uid-b', title: '有标题', created_at: 900, updated_at: 950, _shell: false },
    { id: 'sess-3', user_id: 'uid-c', title: '', created_at: 800, updated_at: 850, _shell: true },
  ];
  const box = cleanupEmptySandbox(rows);
  assert.equal((await box.run({})).code, 400, '没有预览也没有确认时拒绝');
  const preview = await box.run({ preview: true });
  assert.equal(preview.code, 200); assert.equal(preview.obj.preview, true); assert.equal(preview.obj.scanned, 3); assert.equal(preview.obj.total, 2); assert.equal(preview.obj.listTruncated, false);
  assert.deepEqual(preview.obj.items.map((i) => i.id), ['sess-1', 'sess-3']); assert.equal(preview.obj.items[0].userId, 'uid-a');
  assert.equal(box.calls.gate, 0, '只读预览不占切号锁'); assert.equal(box.calls.softDelete.length, 0);

  const many = Array.from({ length: 101 }, (_, index) => ({ id: 'sess-' + String(index).padStart(3, '0'), user_id: 'uid-a', title: '', custom_title: '', created_at: index + 1, updated_at: index + 2, _shell: true }));
  const big = cleanupEmptySandbox(many);
  const bigPreview = await big.run({ preview: true });
  assert.equal(bigPreview.obj.total, 101); assert.equal(bigPreview.obj.items.length, 100); assert.equal(bigPreview.obj.listTruncated, true);
  const confirmed = await big.run({ confirm: true });
  assert.equal(confirmed.obj.deleted, 101); assert.equal(big.calls.gate, 1, '真实清理与切号互斥');
  assert.equal(big.calls.softDelete[0].reason, '清理空壳会话'); assert.equal(big.calls.recordPruned.length, 1, '登记回收站账本');
});

function retentionUiSandbox(initial = 'off') {
  const calls = { api: [], toasts: [], confirms: [], refreshed: 0 };
  const select = { value: initial, disabled: false };
  const cleanBtn = { disabled: false };
  let apiImpl = () => Promise.resolve({ ok: true });
  const sandbox = {
    retentionSelect: select, cleanEmptyButton: cleanBtn, retentionBusy: false, retentionIsCodeDaddy: false,
    automationState: { retentionValue: initial }, wbsCleanupTr: (value) => value,
    previewEnsureAccounts: () => Promise.resolve([{ uid: 'U1', nickname: '甲' }]),
    previewAccountLabel: (uid, accounts) => { const hit = accounts.find((item) => item.uid === uid); return hit ? hit.nickname : '未知账号'; },
    wbsFormatListTime: (ms) => (ms ? '2026/12/01 10:00' : ''),
    wbsConfirm: (opts) => { calls.confirms.push(opts); },
    toast: (msg, isError) => calls.toasts.push({ msg, isError }),
    root: {}, refreshSessionsSilently: () => { calls.refreshed += 1; },
    api: (url, opts) => { const body = opts && opts.body ? JSON.parse(opts.body) : null; calls.api.push({ url, body }); return apiImpl(url, body); },
    Promise, JSON, Error, Object, Number, String, Array,
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('      function applyRetentionState() {');
  const end = injectSource.indexOf("      if (retentionSelect) retentionSelect.addEventListener('change', saveAutomationRetention);", start);
  assert.ok(start > 0 && end > start, '自动化保留 UI 函数必须可定位');
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'inject-retention-ui.js' });
  return { sandbox, select, cleanBtn, calls, setApi: (fn) => { apiImpl = fn; } };
}

test('自动化会话保留 UI：先预览再确认，取消恢复原档，无待清理与失败有明确状态', async () => {
  const h = retentionUiSandbox();
  h.setApi((url, body) => {
    if (body && body.preview) return Promise.resolve({ ok: true, total: 12, items: [{ id: 's1', userId: 'U1', updatedAt: 1764554400000, cascade: true }, { id: 's2', userId: 'U1' }] });
    if (body && body.confirm) return Promise.resolve({ ok: true, pruned: 3 });
    return Promise.resolve({ ok: true });
  });
  h.select.value = '2'; h.sandbox.saveAutomationRetention();
  assert.equal(h.sandbox.retentionBusy, true); assert.equal(h.select.disabled, true); assert.equal(h.cleanBtn.disabled, true);
  await flush();
  assert.deepEqual(h.calls.api[0], { url: '/api/automations/session-retention', body: { enabled: true, keep: 2, preview: true } });
  const confirm = h.calls.confirms[0]; assert.equal(h.calls.confirms.length, 1);
  assert.equal(confirm.title, '调整自动化会话保留'); assert.equal(confirm.okText, '清理并保存'); assert.ok(confirm.lines.includes('将清理 12 个旧会话'));
  assert.deepEqual(confirm.list.map((item) => item.title), ['自动化任务会话 s1', '自动化任务会话 s2']);
  assert.match(confirm.list[0].sub, /所属账号 甲 修改于 2026\/12\/01 10:00 同源副本/); assert.equal(confirm.listMore, '仅列出前 2 个 共 12 个');
  confirm.onCancel();
  assert.equal(h.select.value, 'off', '取消恢复原档位'); assert.equal(h.sandbox.retentionBusy, false);
  h.select.value = '2'; h.sandbox.saveAutomationRetention(); await flush();
  const confirmPromise = h.calls.confirms[1].onConfirm();
  assert.ok(confirmPromise && typeof confirmPromise.then === 'function');
  await confirmPromise; await flush();
  assert.deepEqual(h.calls.api[2].body, { enabled: true, keep: 2, confirm: true });
  assert.equal(h.calls.toasts[0].msg, '自动化会话保留最近 2 次'); assert.equal(h.calls.toasts[1].msg, '已清理 3 个旧会话'); assert.equal(h.calls.refreshed, 1);

  const direct = retentionUiSandbox();
  direct.setApi((url, body) => Promise.resolve(body && body.preview ? { ok: true, items: [], total: 0 } : { ok: true }));
  direct.select.value = '3'; direct.sandbox.saveAutomationRetention(); await flush();
  assert.equal(direct.calls.confirms.length, 0, '没有待清理项不弹确认'); assert.deepEqual(direct.calls.api[1].body, { enabled: true, keep: 3 });

  const failed = retentionUiSandbox();
  failed.setApi(() => Promise.resolve({ ok: false }));
  failed.select.value = '2'; failed.sandbox.saveAutomationRetention(); await flush();
  assert.equal(failed.select.value, 'off'); assert.equal(failed.sandbox.retentionBusy, false); assert.equal(failed.calls.toasts[0].msg, '读取清理清单失败 请稍后重试');
  const busy = retentionUiSandbox(); busy.sandbox.retentionBusy = true; busy.select.value = '4'; busy.sandbox.saveAutomationRetention();
  assert.equal(busy.select.value, 'off'); assert.equal(busy.calls.api.length, 0, '忙碌时不发请求');
});

function transcriptSandbox(options = {}) {
  const start = daemonSource.indexOf('async function transcriptFileState(file) {');
  const end = daemonSource.indexOf('function startAutomationRun(task, event = null) {', start);
  assert.ok(start > 0 && end > start, '转录判定函数必须可定位');
  const sandbox = {
    fs, readline: require('node:readline'), codeBuddyFiles: options.codeBuddyFiles || null,
    PROFILE: { dataRoot: options.dataRoot || '/nonexistent' }, log: () => {}, automationSessionRetention: retention,
    buildTranscriptFileIndex: options.buildTranscriptFileIndex || (async () => new Map()),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.__api = { transcriptFileState, sessionTranscriptState, findShellSessionIds };', sandbox, { filename: 'daemon-transcript-state.js' });
  return sandbox.__api;
}

test('空壳判定读真实转录：只有 session-meta 算空壳，缺失算空壳，读不出与旧版未登记保留', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'data', 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const write = (name, content) => { const f = path.join(project, name); fs.writeFileSync(f, content, 'utf8'); return f; };
  const metaOnly = write('meta-only.jsonl', '\n{"type":"session-meta","id":"meta-only"}\n\n');
  const real = write('real.jsonl', '{"type":"session-meta"}\n{"type":"user","content":"hi"}\n');
  const malformed = write('malformed.jsonl', 'not-json\n');
  const dirAsFile = path.join(project, 'dir.jsonl'); fs.mkdirSync(dirAsFile);
  const api = transcriptSandbox();
  const index = new Map([['meta-only', [metaOnly]], ['real', [real]], ['malformed', [malformed]], ['dir', [dirAsFile]]]);
  const state = (id, map = index) => api.sessionTranscriptState(id, map);
  assert.equal(await state('meta-only'), 'empty'); assert.equal(await state('real'), 'content'); assert.equal(await state('malformed'), 'content');
  assert.equal(await state('dir'), 'unreadable', '目录不能当转录读取'); assert.equal(await state('missing'), 'empty');
  assert.equal(await state('gone', new Map([['gone', [path.join(project, 'nope.jsonl')]]])), 'empty');

  const legacyBase = path.join(dir, 'legacy');
  fs.mkdirSync(path.join(legacyBase, 'messages'), { recursive: true });
  const indexPath = path.join(legacyBase, 'index.json'); const messagePath = path.join(legacyBase, 'messages', 'm1.json');
  fs.writeFileSync(indexPath, JSON.stringify({ messages: [] }), 'utf8');
  fs.writeFileSync(messagePath, JSON.stringify({ id: 'm1', type: 'user', content: 'hi' }), 'utf8');
  let located = { registered: true, files: [{ source: indexPath, role: 'legacy-index' }], transcripts: [] };
  const legacy = transcriptSandbox({ codeBuddyFiles: { locateSessionRecordFiles: () => located } });
  const legacyState = (id) => legacy.sessionTranscriptState(id, new Map());
  assert.equal(await legacyState('legacy-empty'), 'empty');
  fs.writeFileSync(indexPath, JSON.stringify({ messages: [{ id: 'm1' }] }), 'utf8');
  assert.equal(await legacyState('legacy-dangling'), 'unreadable', '索引列出消息但文件缺失时保留');
  located = { registered: true, files: [{ source: indexPath, role: 'legacy-index' }, { source: messagePath, role: 'legacy-message' }], transcripts: [] };
  assert.equal(await legacyState('legacy-content'), 'content');
  located = { registered: false, files: [], transcripts: [] };
  assert.equal(await legacyState('legacy-unregistered'), 'unreadable');
});

test('空壳清理：索引不完整时跳过未索引会话，完整索引下缺失转录仍按空壳', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'data', 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const metaFile = path.join(project, 'shell.jsonl'); fs.writeFileSync(metaFile, '{"type":"session-meta"}\n', 'utf8');
  const contentFile = path.join(project, 'busy.jsonl'); fs.writeFileSync(contentFile, '{"type":"assistant","text":"ok"}\n', 'utf8');
  const old = Date.now() - retention.SHELL_MIN_AGE_MS - 60000;
  const rows = ['shell', 'busy', 'unindexed'].map((id) => ({ id, title: '', custom_title: '', created_at: old, updated_at: old, is_background_automation: 0, deleted_at: null }));
  const full = transcriptSandbox({ buildTranscriptFileIndex: async () => new Map([['shell', [metaFile]], ['busy', [contentFile]]]) });
  assert.deepEqual(Array.from(await full.findShellSessionIds(rows)), ['shell', 'unindexed'], '完整索引下缺失转录算空壳');
  const partialIndex = new Map([['shell', [metaFile]], ['busy', [contentFile]]]);
  Object.defineProperty(partialIndex, 'partial', { value: true, enumerable: false });
  const partial = transcriptSandbox({ buildTranscriptFileIndex: async () => partialIndex });
  assert.deepEqual(Array.from(await partial.findShellSessionIds(rows)), ['shell'], '索引不完整时未索引会话保留');
});

test('daemon 与面板接线：记录、清理、回收站到期删除与 CodeDaddy 直接删除', () => {
  assert.match(daemonSource, /markRunResult\(DATA_DIR, \{ taskId: task\.id, runId: id, status: run\.status \}\)/);
  assert.match(daemonSource, /reconcileRunning\(DATA_DIR\)/); assert.match(daemonSource, /pruneAutomationSessionsForTask\(task\.id/);
  assert.match(daemonSource, /p === '\/api\/automations\/session-retention'/); assert.match(daemonSource, /p === '\/api\/sessions\/cleanup-empty'/);
  assert.match(daemonSource, /async function pruneAutomationSessionsForTask[\s\S]{0,900}withSessionSwitchGate/);
  assert.match(daemonSource, /recordSessionDeletion\(DATA_DIR, verified, \{ preserveMembers: true, excludeLineageMembers: true \}\)/);
  assert.match(daemonSource, /async function purgeRetiredAutomationSessions/); assert.match(daemonSource, /automationSessionRetention\.planRetiredPurge/);
  assert.match(daemonSource, /DELETE FROM sessions WHERE id IN/); assert.match(daemonSource, /automationRetiredPurgeTimer = setInterval/);
  assert.match(daemonSource, /recordPruned\(DATA_DIR, result\.ids/); assert.match(daemonSource, /recordPruned\(DATA_DIR, all\.ids/);
  assert.match(daemonSource, /PROFILE\.capabilities\.automationRecycleBin === false\) \{[\s\S]{0,300}deleteSessionCopies\(targetIds, verified/);
  assert.match(daemonSource, /!result\.hard\) \{[\s\S]{0,160}recordPruned/);
  const purgeBlock = daemonSource.slice(daemonSource.indexOf('async function purgeSoftDeletedSessions'), daemonSource.indexOf('async function purgeSoftDeletedSessions') + 1600);
  assert.match(purgeBlock, /跳过归属不明的回收站会话[\s\S]{0,160}?continue;/);
  assert.match(injectSource, /id="wbs-auto-retention-select"/); assert.match(injectSource, /id="wbs-auto-clean-empty"/);
  for (const value of ['off', '0', '1', '2', '3', '4', '5']) assert.match(injectSource, new RegExp('<option value="' + value + '">'));
  assert.match(injectSource, /api\('\/api\/automations\/session-retention'\)/); assert.match(injectSource, /api\('\/api\/sessions\/cleanup-empty', \{/);
  assert.match(injectSource, /retentionIsCodeDaddy[\s\S]{0,220}该客户端没有回收站/); assert.match(injectSource, /7 天后永久删除/);
});
