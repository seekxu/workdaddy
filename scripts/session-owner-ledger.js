'use strict';

// 会话归属时间段：记录「某个会话在某段时间里属于哪个账号」。
//
// 为什么必须单独记录：共享池与手工迁移会直接改写 sessions.user_id
// （daemon.js 的 migrateSharedPoolOwnership 是一条 UPDATE ... WHERE user_id <> ?），
// 改写后客户端库里只剩「当前账号」这一个所有者。token 用量如果继续按
// sessions.user_id 反查历史归属，切号后整批历史都会算到新账号头上。
// 因此在改写之前把旧归属落成时间段，改写之后再开一段新归属，用量就能按
// 每条记录的时间戳落回当时的账号。
//
// 本模块只放纯逻辑，不做数据库写入，方便单元测试。

// 单个会话的归属段上限。每次切号最多新增一段，正常用户远达不到；
// 上限只用于防御异常输入把表撑爆。
const MAX_PERIODS_PER_SESSION = 64;

function text(value) {
  return value == null ? '' : String(value).trim();
}

function timestampOf(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/**
 * 归一化一条归属段。fromAt 缺失时按 0 处理（代表「有记录以来的最早时刻」），
 * toAt 缺失/null 代表仍在生效。uid 或 sessionId 为空时返回 null。
 */
function normalizePeriod(sessionId, row) {
  const id = text(sessionId);
  const uid = text(row && row.uid);
  if (!id || !uid) return null;
  const fromAt = timestampOf(row && row.fromAt) || 0;
  const rawTo = row && row.toAt;
  const toAt = rawTo === null || rawTo === undefined || rawTo === '' ? null : timestampOf(rawTo);
  if (toAt !== null && toAt < fromAt) return null;
  return { sessionId: id, uid, fromAt, toAt };
}

function sortPeriods(periods) {
  return (Array.isArray(periods) ? periods : []).slice()
    .sort((left, right) => left.fromAt - right.fromAt || String(left.uid).localeCompare(String(right.uid)));
}

/**
 * 在给定时间段里查某个时间戳的归属账号。时间戳落在 [fromAt, toAt) 内才算命中；
 * 没有任何段命中时返回空串，由调用方决定退回到当前归属还是记为未归属。
 */
function resolveOwnerAt(periods, timestamp) {
  const at = Number(timestamp);
  if (!Number.isFinite(at)) return '';
  // 段可能来自缓存并已排序，但调用方也可能传原始查询结果：这里保证顺序。
  const ordered = sortPeriods(periods);
  let owner = '';
  for (const period of ordered) {
    if (at < period.fromAt) break;
    if (period.toAt !== null && at >= period.toAt) continue;
    owner = period.uid;
  }
  return owner;
}

/**
 * 规划一次归属转移。
 *
 * rows: [{ id, uid }]，uid 是转移前的归属（调用方必须在改写之前读取）。
 * 返回 { changed, opens }：
 *   changed — 归属确实发生变化的会话（用于给已有段收尾）
 *   opens   — 从 at 开始的新段
 * 归属没变化的会话不产生任何记录；缺 id / uid 的行直接跳过，绝不猜归属。
 *
 * 注意：这里不会为「从没记录过归属」的会话补一段 [0, at)。补了就等于把
 * 转移前的旧归属当成整段历史，正是「全部用量算到一个账号」的成因。
 * 那些时间点的归属就是未知，由统计层记为未归属。
 */
function planOwnershipTransfer(options = {}) {
  const targetUid = text(options.targetUid);
  const at = timestampOf(options.at);
  if (!targetUid || at === null) return { changed: [], opens: [] };
  const seen = new Set();
  const changed = [];
  const opens = [];
  for (const row of Array.isArray(options.rows) ? options.rows : []) {
    const id = text(row && row.id);
    const uid = text(row && row.uid);
    if (!id || !uid || seen.has(id)) continue;
    seen.add(id);
    if (uid === targetUid) continue;
    changed.push({ sessionId: id, uid });
    opens.push({ sessionId: id, uid: targetUid, fromAt: at, toAt: null });
  }
  return { changed, opens };
}

/**
 * 备份恢复：共享池备份里的 `sessions.user_id` 是「迁移改写之前」的归属快照。
 * 旧版本直接 `UPDATE sessions SET user_id`，历史归属在库里只剩这一份证据，
 * 因此可以按「备份时间之前归旧账号、之后归当前账号」补回时间段。
 *
 * rows: 备份里的 [{ id, uid }]；currentOwners: 当前归属（Map 或对象）；
 * existing: 已有归属段（Map<sessionId, periods[]>）；at: 备份时间。
 *
 * 只补完全没有归属段的会话：已有段说明迁移已经记过账，不能拿备份覆盖新证据。
 * 备份归属与当前一致的会话不落段——没有发生过迁移，按当前归属解析即可。
 */
function planBackupPeriods(options = {}) {
  const at = timestampOf(options.at);
  if (at === null) return [];
  const current = options.currentOwners || {};
  const existing = options.existing;
  const lookup = (container, id) => (typeof container.get === 'function' ? container.get(id) : container[id]);
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(options.rows) ? options.rows : []) {
    const id = text(row && row.id);
    const uid = text(row && row.uid);
    if (!id || !uid || seen.has(id)) continue;
    seen.add(id);
    const periods = existing ? lookup(existing, id) : null;
    if (Array.isArray(periods) && periods.length) continue;
    const owner = text(lookup(current, id));
    if (owner === uid) continue;
    out.push({ sessionId: id, uid, fromAt: 0, toAt: at });
    if (owner) out.push({ sessionId: id, uid: owner, fromAt: at, toAt: null });
  }
  return out;
}

/**
 * 合并多次查询得到的段：同一会话同一 fromAt 只保留一条，已有收尾时间的段不被
 * 后来的开口段覆盖（乱序写入时旧段仍是历史事实）。
 */
function mergePeriods(periods) {
  const byKey = new Map();
  for (const period of Array.isArray(periods) ? periods : []) {
    if (!period) continue;
    const key = period.sessionId + '\u0000' + period.fromAt;
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, period); continue; }
    if (existing.toAt === null && period.toAt !== null) byKey.set(key, period);
  }
  const out = new Map();
  for (const period of byKey.values()) {
    const list = out.get(period.sessionId) || [];
    list.push(period);
    out.set(period.sessionId, list);
  }
  // 超过上限时保留最近的段：丢掉开口段会让「最后一次切号之后的用量」失去
  // 归属，丢掉最早的段只是让更早的历史变成未归属，方向更安全。
  for (const [id, list] of out) {
    const ordered = sortPeriods(list);
    out.set(id, ordered.length > MAX_PERIODS_PER_SESSION ? ordered.slice(-MAX_PERIODS_PER_SESSION) : ordered);
  }
  return out;
}

module.exports = {
  MAX_PERIODS_PER_SESSION,
  normalizePeriod,
  sortPeriods,
  resolveOwnerAt,
  planOwnershipTransfer,
  planBackupPeriods,
  mergePeriods,
};
