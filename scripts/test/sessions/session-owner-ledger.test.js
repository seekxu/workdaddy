'use strict';
// 会话归属时间段：切号后历史用量仍归原账号，备份与补记不篡改证据。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MAX_PERIODS_PER_SESSION, resolveOwnerAt, planOwnershipTransfer, planBackupPeriods, mergePeriods } = require('../../session-owner-ledger.js');
const { createCreditUsageStore } = require('../../credit-usage-store.js');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const pair = (item) => [item.uid, item.fromAt, item.toAt];

function temporaryStore(t, profileId = 'workbuddy-cn') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId }) };
}

test('归属段解析命中半开区间，缺时间戳不猜账号，合并保留最近段', () => {
  const periods = [{ uid: 'account-a', fromAt: 0, toAt: T0 }, { uid: 'account-b', fromAt: T0, toAt: null }];
  assert.deepEqual(
    [resolveOwnerAt(periods, T0 - 1), resolveOwnerAt(periods, T0), resolveOwnerAt(periods, T0 + DAY), resolveOwnerAt(periods, NaN),
      resolveOwnerAt([], T0), resolveOwnerAt([{ uid: 'a', fromAt: T0, toAt: T0 }], T0), resolveOwnerAt([{ uid: 'a', fromAt: T0, toAt: DAY }], 100)],
    ['account-a', 'account-b', 'account-b', '', '', '', '']
  );
  const merged = mergePeriods([
    { sessionId: 's1', uid: 'a', fromAt: 0, toAt: null },
    { sessionId: 's1', uid: 'a', fromAt: 0, toAt: T0 },
    { sessionId: 's1', uid: 'b', fromAt: T0, toAt: null },
  ]).get('s1');
  assert.deepEqual(merged.map(pair), [['a', 0, T0], ['b', T0, null]], '已收尾段不被开口段覆盖');

  const total = MAX_PERIODS_PER_SESSION + 6;
  const many = Array.from({ length: total }, (_, index) => ({
    sessionId: 's1', uid: 'uid-' + index, fromAt: T0 + index * DAY, toAt: index === total - 1 ? null : T0 + (index + 1) * DAY,
  }));
  const list = mergePeriods(many).get('s1');
  assert.equal(list.length, MAX_PERIODS_PER_SESSION, '超过上限按上限截断');
  assert.equal(list[list.length - 1].toAt, null, '最新开口段必须保留');
  assert.deepEqual([resolveOwnerAt(list, T0 + (total - 1) * DAY), resolveOwnerAt(list, T0)], ['uid-' + (total - 1), ''], '被截断早期段退化为未归属');
});

test('转移与备份计划只为确实改归属的会话落段', () => {
  const plan = planOwnershipTransfer({
    targetUid: 'account-b', at: T0,
    rows: [
      { id: 'session-1', uid: 'account-a' }, { id: 'session-1', uid: 'account-a' },
      { id: 'session-2', uid: 'account-b' }, { id: 'session-3', uid: '' }, { id: '', uid: 'account-a' },
    ],
  });
  assert.deepEqual(plan.changed.map((item) => item.sessionId), ['session-1'], '只对真正改归属的会话落段');
  assert.deepEqual(plan.opens, [{ sessionId: 'session-1', uid: 'account-b', fromAt: T0, toAt: null }]);
  assert.deepEqual(planOwnershipTransfer({ targetUid: '', at: T0, rows: [{ id: 'x', uid: 'a' }] }).opens, []);
  assert.deepEqual(planOwnershipTransfer({ targetUid: 'b', at: NaN, rows: [{ id: 'x', uid: 'a' }] }).opens, []);

  const backup = planBackupPeriods({
    at: T0, rows: [{ id: 's1', uid: 'account-a' }, { id: 's2', uid: 'account-a' }],
    currentOwners: new Map([['s1', 'account-b'], ['s2', 'account-a']]), existing: new Map(),
  });
  assert.deepEqual(backup, [{ sessionId: 's1', uid: 'account-a', fromAt: 0, toAt: T0 }, { sessionId: 's1', uid: 'account-b', fromAt: T0, toAt: null }]);
  assert.deepEqual(planBackupPeriods({ at: T0, rows: [{ id: 'gone', uid: 'account-a' }], currentOwners: new Map(), existing: new Map() }),
    [{ sessionId: 'gone', uid: 'account-a', fromAt: 0, toAt: T0 }], '已删除会话只补到备份时刻');
  const rows = [{ id: 's1', uid: 'account-a' }];
  const owners = new Map([['s1', 'account-b']]);
  assert.deepEqual(planBackupPeriods({ at: T0, rows, currentOwners: owners, existing: new Map([['s1', [{ uid: 'x', fromAt: T0, toAt: null }]]]) }), [], '已有段不覆盖');
  assert.deepEqual(planBackupPeriods({ at: 'now', rows, currentOwners: owners, existing: new Map() }), [], '无效时间不猜边界');
  assert.deepEqual(planBackupPeriods({ at: T0, rows, currentOwners: new Map([['s1', 'account-a']]), existing: new Map() }), [], '无迁移证据不落段');
});

test('存储：转移收尾旧段并开新段，无历史不补段，重复登记幂等', async (t) => {
  const { store } = temporaryStore(t);
  assert.equal((await store.listOwnerPeriods()).size, 0, '没有迁移不写段');
  await store.saveOwnerPeriods([{ sessionId: 'session-1', uid: 'account-a', fromAt: T0, toAt: null }]);
  const first = await store.recordOwnershipTransfer({ rows: [{ id: 'session-1', uid: 'account-a' }], targetUid: 'account-b', at: T0 + DAY });
  assert.deepEqual(first, { closed: 1, opened: 1 });
  let list = (await store.listOwnerPeriods(['session-1'])).get('session-1');
  assert.deepEqual(list.map(pair), [['account-a', T0, T0 + DAY], ['account-b', T0 + DAY, null]]);
  await store.recordOwnershipTransfer({ rows: [{ id: 'session-1', uid: 'account-b' }], targetUid: 'account-c', at: T0 + 2 * DAY });
  list = (await store.listOwnerPeriods(['session-1'])).get('session-1');
  assert.deepEqual(list.map(pair), [['account-a', T0, T0 + DAY], ['account-b', T0 + DAY, T0 + 2 * DAY], ['account-c', T0 + 2 * DAY, null]]);

  const legacy = await store.recordOwnershipTransfer({ rows: [{ id: 'legacy-session', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  assert.deepEqual(legacy, { closed: 0, opened: 1 });
  const legacyPeriods = (await store.listOwnerPeriods(['legacy-session'])).get('legacy-session');
  assert.deepEqual(legacyPeriods.map(pair), [['account-b', T0, null]], '转移前归属无法证明不补历史');
  assert.equal(resolveOwnerAt(legacyPeriods, T0 - 1), '');
  const again = await store.recordOwnershipTransfer({ rows: [{ id: 'legacy-session', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  assert.equal(again.opened, 0, '重复登记不叠加段');
  await assert.rejects(() => store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'a' }], targetUid: 'b', at: 'now' }), /归属转移时间无效/);
});

test('存储：同毫秒多次转移以最后目标为准，幂等且不虚报 closed，不建 uid 索引', async (t) => {
  const { root, store } = temporaryStore(t);
  await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  const again = await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  assert.equal(again.opened, 0, '同目标重复记账不新增段');
  const second = await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-b' }], targetUid: 'account-c', at: T0 });
  assert.deepEqual(second, { closed: 0, opened: 1 }, '同毫秒段交给 upsert 覆盖，不计入收尾数');
  const periods = (await store.listOwnerPeriods(['s1'])).get('s1');
  assert.deepEqual(periods.map(pair), [['account-c', T0, null]], '同一 from_at 后来的目标必须覆盖');
  assert.deepEqual([resolveOwnerAt(periods, T0), resolveOwnerAt(periods, T0 + DAY)], ['account-c', 'account-c']);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(root, 'usage.db'));
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_session_owner_uid'").all();
  db.close();
  assert.equal(indexes.length, 0, 'uid 索引没有查询用到');
});

test('存储：重放已收尾段不复活，补记更早转移收在下一段起点', async (t) => {
  const { store } = temporaryStore(t);
  await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-b' }], targetUid: 'account-c', at: T0 + DAY });
  const replayed = await store.recordOwnershipTransfer({ rows: [{ id: 's1', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  assert.equal(replayed.opened, 0, '重放不产生新段');
  let periods = (await store.listOwnerPeriods(['s1'])).get('s1');
  assert.deepEqual(periods.map(pair), [['account-b', T0, T0 + DAY], ['account-c', T0 + DAY, null]], '已收尾段不被重新打开');

  await store.recordOwnershipTransfer({ rows: [{ id: 's2', uid: 'account-b' }], targetUid: 'account-c', at: T0 + 2 * DAY });
  await store.recordOwnershipTransfer({ rows: [{ id: 's2', uid: 'account-a' }], targetUid: 'account-b', at: T0 });
  periods = (await store.listOwnerPeriods(['s2'])).get('s2');
  assert.deepEqual(periods.map(pair), [['account-b', T0, T0 + 2 * DAY], ['account-c', T0 + 2 * DAY, null]], '补记段在下一个段起点收尾');
  assert.deepEqual([resolveOwnerAt(periods, T0 + DAY), resolveOwnerAt(periods, T0 + 3 * DAY)], ['account-b', 'account-c']);
});
