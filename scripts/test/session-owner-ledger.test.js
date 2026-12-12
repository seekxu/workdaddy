'use strict';

// 会话归属时间段回归：切号会改写 sessions.user_id，token 用量只能靠这里记录
// 的「当时属于哪个账号」把历史用量留在原账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  MAX_PERIODS_PER_SESSION,
  resolveOwnerAt,
  planOwnershipTransfer,
  planBackupPeriods,
  mergePeriods,
} = require('../session-owner-ledger.js');
const { createCreditUsageStore } = require('../credit-usage-store.js');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

function temporaryStore(t, profileId = 'workbuddy-cn') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId }) };
}

test('归属段解析：命中 [fromAt, toAt)，缺时间戳不猜账号', () => {
  const periods = [
    { uid: 'account-a', fromAt: 0, toAt: T0 },
    { uid: 'account-b', fromAt: T0, toAt: null },
  ];
  assert.equal(resolveOwnerAt(periods, T0 - 1), 'account-a', '转移前一毫秒仍属旧账号');
  assert.equal(resolveOwnerAt(periods, T0), 'account-b', '转移时刻起属新账号');
  assert.equal(resolveOwnerAt(periods, T0 + DAY), 'account-b');
  assert.equal(resolveOwnerAt(periods, NaN), '', '没有有效时间戳时返回空，由调用方决定退回口径');
  assert.equal(resolveOwnerAt([], T0), '');
  assert.equal(resolveOwnerAt([{ uid: 'a', fromAt: T0, toAt: T0 }], T0), '', '空段不命中任何时间');
  assert.equal(resolveOwnerAt([{ uid: 'a', fromAt: T0, toAt: DAY }], 100), '', '时间早于所有段时返回空');
});

test('转移计划：同账号不落段，缺 id 或 uid 不猜归属', () => {
  const plan = planOwnershipTransfer({
    targetUid: 'account-b',
    at: T0,
    rows: [
      { id: 'session-1', uid: 'account-a' },
      { id: 'session-1', uid: 'account-a' },
      { id: 'session-2', uid: 'account-b' },
      { id: 'session-3', uid: '' },
      { id: '', uid: 'account-a' },
    ],
  });
  assert.deepEqual(plan.changed.map((item) => item.sessionId), ['session-1'], '只对真正改归属的会话落段');
  assert.deepEqual(plan.opens, [{ sessionId: 'session-1', uid: 'account-b', fromAt: T0, toAt: null }]);
  assert.deepEqual(planOwnershipTransfer({ targetUid: '', at: T0, rows: [{ id: 'x', uid: 'a' }] }).opens, []);
  assert.deepEqual(planOwnershipTransfer({ targetUid: 'b', at: NaN, rows: [{ id: 'x', uid: 'a' }] }).opens, []);
});

test('合并段：已收尾的段不被后来的开口段覆盖', () => {
  const merged = mergePeriods([
    { sessionId: 's1', uid: 'a', fromAt: 0, toAt: null },
    { sessionId: 's1', uid: 'a', fromAt: 0, toAt: T0 },
    { sessionId: 's1', uid: 'b', fromAt: T0, toAt: null },
  ]);
  const list = merged.get('s1');
  assert.deepEqual(list.map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['a', 0, T0],
    ['b', T0, null],
  ]);
});

test('存储：没有发生过归属转移时不写任何段', async (t) => {
  const { store } = temporaryStore(t);
  // 当前归属既不能当成历史事实，也不能悄悄写成段：没有迁移就没有记录。
  assert.equal((await store.listOwnerPeriods()).size, 0);
  await store.saveOwnerPeriods([]);
  assert.equal((await store.listOwnerPeriods()).size, 0);
});

test('存储：转移后历史留在旧账号，新用量归新账号', async (t) => {
  const { store } = temporaryStore(t);
  await store.saveOwnerPeriods([{ sessionId: 'session-1', uid: 'account-a', fromAt: T0, toAt: null }]);
  const result = await store.recordOwnershipTransfer({
    rows: [{ id: 'session-1', uid: 'account-a' }],
    targetUid: 'account-b',
    at: T0 + DAY,
  });
  assert.deepEqual(result, { closed: 1, opened: 1 });

  const periods = await store.listOwnerPeriods(['session-1']);
  const list = periods.get('session-1');
  assert.deepEqual(list.map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['account-a', T0, T0 + DAY],
    ['account-b', T0 + DAY, null],
  ]);
  assert.equal(resolveOwnerAt(list, T0 + 1000), 'account-a', '转移前的用量仍属旧账号');
  assert.equal(resolveOwnerAt(list, T0 + DAY), 'account-b', '转移后的用量属新账号');

  // 再切一次：中间那段必须保持原样，只把最新一段收尾。
  await store.recordOwnershipTransfer({
    rows: [{ id: 'session-1', uid: 'account-b' }],
    targetUid: 'account-c',
    at: T0 + 2 * DAY,
  });
  const after = (await store.listOwnerPeriods(['session-1'])).get('session-1');
  assert.deepEqual(after.map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['account-a', T0, T0 + DAY],
    ['account-b', T0 + DAY, T0 + 2 * DAY],
    ['account-c', T0 + 2 * DAY, null],
  ]);
});

test('存储：从没记录过归属的会话只从转移时刻开始记，不补历史段', async (t) => {
  const { store } = temporaryStore(t);
  const result = await store.recordOwnershipTransfer({
    rows: [{ id: 'legacy-session', uid: 'account-a' }],
    targetUid: 'account-b',
    at: T0,
  });
  assert.deepEqual(result, { closed: 0, opened: 1 });
  const periods = await store.listOwnerPeriods(['legacy-session']);
  assert.deepEqual(periods.get('legacy-session').map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['account-b', T0, null],
  ], '转移前的归属无法证明，补 [0, at) 等于把旧账号钉成整段历史');
  assert.equal(resolveOwnerAt(periods.get('legacy-session'), T0 - 1), '', '转移前的时间点没有归属证据');
});

test('存储：重复登记同一次转移不产生重复段', async (t) => {
  const { store } = temporaryStore(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    await store.recordOwnershipTransfer({
      rows: [{ id: 'legacy-session', uid: 'account-a' }],
      targetUid: 'account-b',
      at: T0,
    });
  }
  const periods = await store.listOwnerPeriods(['legacy-session']);
  assert.deepEqual(periods.get('legacy-session').map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['account-b', T0, null],
  ], '重复登记不叠加段');
});

test('存储：转移时间无效时拒绝写入', async (t) => {
  const { store } = temporaryStore(t);
  await assert.rejects(
    () => store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'a' }], targetUid: 'b', at: 'now' }),
    /归属转移时间无效/
  );
});

test('存储：同一毫秒内连续两次转移以最后一次目标为准', async (t) => {
  const { store } = temporaryStore(t);
  await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-b' }], targetUid: 'account-c', at: T0 });
  const periods = (await store.listOwnerPeriods(['s1'])).get('s1');
  assert.deepEqual(periods.map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['account-c', T0, null],
  ], '同一 from_at 冲突时后来的目标必须覆盖，不能被主键忽略掉');
  assert.equal(resolveOwnerAt(periods, T0), 'account-c');
  assert.equal(resolveOwnerAt(periods, T0 + DAY), 'account-c', '否则切号后的新用量会继续算给上一个账号');
});

test('合并段：超过单会话上限时保留最近的段', () => {
  const total = MAX_PERIODS_PER_SESSION + 6;
  const periods = [];
  for (let index = 0; index < total; index++) {
    periods.push({
      sessionId: 's1',
      uid: 'uid-' + index,
      fromAt: T0 + index * DAY,
      toAt: index === total - 1 ? null : T0 + (index + 1) * DAY,
    });
  }
  const list = mergePeriods(periods).get('s1');
  assert.equal(list.length, MAX_PERIODS_PER_SESSION, '超过上限按上限截断');
  assert.equal(list[list.length - 1].toAt, null, '最新的开口段必须保留，否则切号后的用量没有归属');
  assert.equal(resolveOwnerAt(list, T0 + (total - 1) * DAY), 'uid-' + (total - 1));
  assert.equal(resolveOwnerAt(list, T0), '', '被截断的早期段退化成未归属，不会误算给后来的账号');
});

test('备份恢复：迁移前归旧账号、迁移后归当前账号', () => {
  const plan = planBackupPeriods({
    at: T0,
    rows: [{ id: 's1', uid: 'account-a' }, { id: 's2', uid: 'account-a' }],
    currentOwners: new Map([['s1', 'account-b'], ['s2', 'account-a']]),
    existing: new Map(),
  });
  assert.deepEqual(plan, [
    { sessionId: 's1', uid: 'account-a', fromAt: 0, toAt: T0 },
    { sessionId: 's1', uid: 'account-b', fromAt: T0, toAt: null },
  ], '只有确实发生过迁移的会话才落段，备份前归旧账号、备份后归当前账号');

  const orphan = planBackupPeriods({
    at: T0,
    rows: [{ id: 'gone', uid: 'account-a' }],
    currentOwners: new Map(),
    existing: new Map(),
  });
  assert.deepEqual(orphan, [{ sessionId: 'gone', uid: 'account-a', fromAt: 0, toAt: T0 }],
    '备份后已被删除的会话只补到备份时刻，之后的用量仍算未归属');
});

test('备份恢复：已有归属段、备份时间无效、备份归属与当前一致都不补', () => {
  const rows = [{ id: 's1', uid: 'account-a' }];
  const currentOwners = new Map([['s1', 'account-b']]);
  assert.deepEqual(
    planBackupPeriods({ at: T0, rows, currentOwners, existing: new Map([['s1', [{ uid: 'x', fromAt: T0, toAt: null }]]]) }),
    [], '已有归属段说明迁移记过账，备份不能覆盖更新的证据');
  assert.deepEqual(planBackupPeriods({ at: 'now', rows, currentOwners, existing: new Map() }), [],
    '备份时间无效时不猜边界');
  assert.deepEqual(
    planBackupPeriods({ at: T0, rows, currentOwners: new Map([['s1', 'account-a']]), existing: new Map() }),
    [], '没有迁移证据的会话按当前归属解析，不必落段');
});

test('存储：不建用不到的 uid 索引，同毫秒转移不虚报 closed', async (t) => {
  const { root, store } = temporaryStore(t);
  await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'a' }], targetUid: 'b', at: T0 });
  const second = await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'b' }], targetUid: 'c', at: T0 });
  assert.equal(second.closed, 0, '同毫秒开始的段交给 upsert 覆盖，不计入收尾数');
  assert.equal(second.opened, 1);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(root, 'usage.db'));
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_session_owner_uid'").all();
  db.close();
  assert.equal(indexes.length, 0, 'uid 索引没有查询用到，升级时清掉');
});
