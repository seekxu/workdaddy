'use strict';
// POST /api/sessions/connection：一次请求落连接开关与目标账号名单，验证真实路由体。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const lib = require('../../lib.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const routeStart = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/sessions/connection') {");
const routeEnd = daemonSource.indexOf('\n  }\n', routeStart);
assert.ok(routeStart > 0 && routeEnd > routeStart, '连接接口必须存在且有明确结束位置');
const routeBody = daemonSource.slice(routeStart, routeEnd + 4);

function temporaryDataDir(t, autoCopy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-session-connection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy }, null, 2));
  return root;
}

const readRawAutoCopy = (dataDir) => JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')).autoCopy;

function seedConfig(overrides) {
  return Object.assign({
    version: 2, mode: 'session', modeChosen: true, allSessions: false, targets: { default: null, workspaces: {}, sessions: {} },
    sessions: { 'lineage-a': { enabled: false, userDisabled: false, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-a' }] } },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-a' } }, workspaces: {}, copies: {},
  }, overrides || {});
}

function callConnection(dataDir, payload, options = {}) {
  const sandbox = {
    ...lib, DATA_DIR: dataDir,
    req: { method: 'POST', url: '/api/sessions/connection' }, p: '/api/sessions/connection', res: {},
    readBody: () => Promise.resolve(payload),
    json: (res, code, body) => { res.statusCode = code; res.body = body; return res; },
    sharedSessionPoolEnabled: () => options.pool === true, sqliteQuery: async () => options.rows || [],
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,128}$/.test(String(id || '')),
    assertSessionAccountIdentity: (uid) => { if (options.rejectUid && String(options.rejectUid) === String(uid)) throw new Error('账号不匹配'); return true; },
    path, fs,
  };
  sandbox.__run = vm.runInNewContext('(function () {' + routeBody + '\n})', sandbox);
  return sandbox.__run().then(() => sandbox.res);
}

test('会话连接写入规则与名单，断开留 userDisabled 并清名单', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b', 'uid-c'] });
  assert.deepEqual([res.statusCode, res.body.ok, res.body.scope, res.body.enabled, res.body.lineageId], [200, true, 'session', true, 'lineage-a']);
  let written = readRawAutoCopy(dataDir);
  assert.deepEqual([written.sessions['lineage-a'].enabled, written.sessions['lineage-a'].userDisabled, written.targets.sessions['lineage-a']], [true, false, ['uid-b', 'uid-c']]);
  await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: false });
  written = readRawAutoCopy(dataDir);
  assert.deepEqual([written.sessions['lineage-a'].userDisabled, written.sessions['lineage-a'].enabled, written.targets.sessions['lineage-a']], [true, true, undefined], '断开只写 userDisabled 哨兵并清名单');
});

test('工作区按归一后路径连接与断开，省略 uids 写全部账号哨兵并压过工作区名单', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig({ mode: 'off' }));
  const ws = await callConnection(dataDir, { scope: 'workspace', uid: 'uid-a', key: 'D:\\work\\proj\\', enabled: true, uids: ['uid-b'] });
  assert.deepEqual([ws.statusCode, ws.body.scope, ws.body.enabled], [200, 'workspace', true]);
  let written = readRawAutoCopy(dataDir);
  assert.deepEqual([!!written.workspaces['D:/work/proj'], written.targets.workspaces['D:/work/proj'], written.mode, written.allSessions], [true, ['uid-b'], 'off', false], '连接不改档位与全量开关');
  await callConnection(dataDir, { scope: 'workspace', uid: 'uid-a', key: 'D:/work/proj', enabled: false });
  written = readRawAutoCopy(dataDir);
  assert.deepEqual([written.workspaces['D:/work/proj'], written.targets.workspaces['D:/work/proj']], [undefined, undefined], '断开把规则与名单一起撤掉');
  await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: null });
  const config = lib.readAutoCopyConfig(dataDir);
  const ctx = { lineageId: 'lineage-a', workspace: 'D:/work/proj' };
  assert.deepEqual([
    Object.prototype.hasOwnProperty.call(config.targets.sessions, 'lineage-a'), config.targets.sessions['lineage-a'],
    lib.resolveAutoCopyTargets(config, ctx), lib.autoCopyTargetAllows(config, 'uid-c', ctx),
  ], [true, null, null, true], '显式全部账号写 null 哨兵，不靠删键继承');
});

test('共享池开启与非法入参都被拒且不写盘', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const before = readRawAutoCopy(dataDir);
  const pool = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b'] }, { pool: true });
  assert.deepEqual([pool.statusCode, /共享会话池已开启/.test(pool.body.error)], [409, true]);
  const cases = [
    [{ scope: 'other', uid: 'uid-a', key: 'sess-a' }, /无效的连接范围/],
    [{ scope: 'session', uid: 'uid-a', enabled: true }, /缺少连接对象/],
    [{ scope: 'session', key: 'sess-a', enabled: true }, /缺少源账号 uid/],
    [{ scope: 'session', uid: 'uid-a', key: 'sess-a', uids: 'uid-b' }, /目标账号名单无效/],
    [{ scope: 'task', enabled: true, ids: [] }], [{ scope: 'task', enabled: true, ids: ['bad id!'] }],
  ];
  for (const [payload, pattern] of cases) {
    const res = await callConnection(dataDir, payload);
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    if (pattern) assert.match(res.body.error, pattern);
  }
  assert.deepEqual(readRawAutoCopy(dataDir), before);
});

test('无规则会话断开建档并进入禁用名单，重新连接解除', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig({ allSessions: true }));
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-new', enabled: false });
  assert.deepEqual([res.statusCode, !!res.body.lineageId], [200, true], '断开必须生成可追踪的 lineage');
  const written = readRawAutoCopy(dataDir);
  const lineage = written.sessions[res.body.lineageId];
  assert.deepEqual([written.sessionIndex['uid-a']['sess-new'], lineage.userDisabled, lineage.enabled], [res.body.lineageId, true, false], '新建关闭规则 enabled 留哨兵');
  let rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual([rules.disabledSessionIds, lib.isAutoCopySessionSelected(rules, { id: 'sess-new', cwd: 'D:/x' })], [['sess-new'], false]);
  const reopen = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-new', enabled: true, uids: null });
  rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual([reopen.statusCode, rules.disabledSessionIds, lib.isAutoCopySessionSelected(rules, { id: 'sess-new', cwd: 'D:/x' })], [200, [], true]);
});

test('任务组整组连接，非任务会话或归属校验失败整组回滚', async (t) => {
  const rows = [
    { id: 'task-a', user_id: 'uid-a', is_playground: 1 },
    { id: 'task-b', user_id: 'uid-b', is_playground: 1 },
    { id: 'task-c', user_id: 'uid-a', is_playground: 1 },
  ];
  const okDir = temporaryDataDir(t, seedConfig());
  const ok = await callConnection(okDir, { scope: 'task', enabled: true, uids: ['uid-b'], ids: rows.map((r) => r.id) }, { rows });
  assert.deepEqual([ok.statusCode, ok.body.ok, ok.body.scope, ok.body.total], [200, true, 'task', 3]);
  const written = readRawAutoCopy(okDir);
  for (const row of rows) {
    const lineageId = written.sessionIndex[row.user_id][row.id];
    assert.deepEqual([!!lineageId, written.sessions[lineageId]?.enabled, written.targets.sessions[lineageId]], [true, true, ['uid-b']], row.id);
  }
  const badDir = temporaryDataDir(t, seedConfig());
  const before = readRawAutoCopy(badDir);
  const mixed = await callConnection(badDir, { scope: 'task', enabled: true, uids: null, ids: ['task-a', 'sess-a'] }, {
    rows: [{ id: 'task-a', user_id: 'uid-a', is_playground: 1 }, { id: 'sess-a', user_id: 'uid-a', is_playground: 0 }] });
  assert.deepEqual([mixed.statusCode, readRawAutoCopy(badDir)], [400, before], '拒绝时不得留下半截规则');
  const rollbackDir = temporaryDataDir(t, seedConfig());
  const rawBefore = fs.readFileSync(path.join(rollbackDir, 'meta.json'), 'utf8');
  const rejected = await callConnection(rollbackDir, { scope: 'task', enabled: true, uids: ['uid-b'], ids: ['task-a', 'task-b'] }, { rows: rows.slice(0, 2), rejectUid: 'uid-b' });
  assert.deepEqual([rejected.statusCode, fs.readFileSync(path.join(rollbackDir, 'meta.json'), 'utf8')], [400, rawBefore], '中途失败必须还原字节');
});
