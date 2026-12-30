'use strict';

const fs = require('fs');
const path = require('path');
const { createSessionDb } = require('./session-db.js');
const { classifyCheckinResult } = require('./checkin-result.js');
const {
  normalizePeriod,
  planOwnershipTransfer,
  mergePeriods,
} = require('./session-owner-ledger.js');

// reset_at 为 NULL 的限流记录没有到期时间，只能按最后观察时间兜底过期；
// 否则健康徽标会永久显示「模型限流」。6 小时远超单次真实限流的合理持续时长。
const UNKNOWN_RESET_RATE_LIMIT_TTL_MS = 6 * 60 * 60 * 1000;

const INSERT_USAGE_SQL = `
  INSERT INTO credit_usage_records
    (profile_id, uid, request_id, request_time, usage_date, credit, model, client, agent_purpose)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(profile_id, uid, request_id) DO UPDATE SET
    request_time = excluded.request_time,
    usage_date = excluded.usage_date,
    credit = excluded.credit,
    model = excluded.model,
    client = excluded.client,
    agent_purpose = excluded.agent_purpose
`;

function validIdentity(value, label) {
  const text = String(value || '').trim();
  if (!text || text.length > 512 || text.includes('\0')) throw new Error(`${label} 无效`);
  return text;
}

function localDayRange(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!match) throw new Error('用量日期无效');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
    throw new Error('用量日期无效');
  }
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

function validDate(value) {
  const text = String(value || '');
  localDayRange(text);
  return text;
}

function createCreditUsageStore(options = {}) {
  const dbPath = path.resolve(String(options.dbPath || ''));
  const profileId = validIdentity(options.profileId, 'profile id');
  const db = options.adapter || createSessionDb({ dbPath });
  let initPromise = null;

  function initialize() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      await db.run(`
        CREATE TABLE IF NOT EXISTS credit_usage_records (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          request_id TEXT NOT NULL,
          request_time INTEGER NOT NULL,
          usage_date TEXT NOT NULL,
          credit REAL NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          client TEXT NOT NULL DEFAULT '',
          agent_purpose TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (profile_id, uid, request_id)
        )
      `);
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_credit_usage_uid_date
        ON credit_usage_records (profile_id, uid, usage_date, request_time)
      `);
      // 额度反推与周期锚点都按 24 小时时间窗查单账号账单，没有这个索引会扫全表。
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_credit_usage_uid_time
        ON credit_usage_records (profile_id, uid, request_time)
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS credit_usage_sync_state (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          anchor_request_id TEXT,
          last_success_at INTEGER NOT NULL,
          PRIMARY KEY (profile_id, uid)
        )
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS credit_history_days (
          profile_id TEXT NOT NULL, uid TEXT NOT NULL, usage_date TEXT NOT NULL,
          synced_at INTEGER NOT NULL, PRIMARY KEY (profile_id, uid, usage_date)
        )
      `);
      // 会话归属时间段：切号会改写 sessions.user_id，历史归属只存在这里。
      await db.run(`
        CREATE TABLE IF NOT EXISTS session_owner_periods (
          profile_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          from_at INTEGER NOT NULL,
          uid TEXT NOT NULL,
          to_at INTEGER,
          PRIMARY KEY (profile_id, session_id, from_at)
        )
      `);
      // 归属段只按会话查询（主键前缀就是 profile_id + session_id），uid 索引没有
      // 任何查询会用到，只会拖慢每次切号的批量写入。旧库升级时顺手清掉。
      await db.run('DROP INDEX IF EXISTS idx_session_owner_uid');
      await db.run(`
        CREATE TABLE IF NOT EXISTS daily_checkin_records (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          checkin_date TEXT NOT NULL,
          checked_at INTEGER NOT NULL,
          response_code INTEGER,
          message TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (profile_id, uid, checkin_date)
        )
      `);
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_daily_checkin_uid_date
        ON daily_checkin_records (profile_id, uid, checkin_date)
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS model_rate_limit_records (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          model_name TEXT NOT NULL DEFAULT '',
          reset_at INTEGER,
          observed_at INTEGER NOT NULL,
          source TEXT NOT NULL DEFAULT '',
          reason_code INTEGER,
          PRIMARY KEY (profile_id, uid, model_id)
        )
      `);
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_model_rate_limit_uid_reset
        ON model_rate_limit_records (profile_id, uid, reset_at)
      `);
      // 模型额度估算：官方只对免费行给百分比，其余模型命中 6000 用量限制时，
      // 把触发前一天的积分消耗记成该模型的额度估值，之后按这个值推算剩余。
      // 每次新的 6000 事件都会用更大的 window_end 覆盖，官方额度变化能跟上。
      await db.run(`
        CREATE TABLE IF NOT EXISTS model_quota_estimates (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          quota_credit REAL NOT NULL,
          quota_tokens REAL NOT NULL DEFAULT 0,
          tokens_metric INTEGER NOT NULL DEFAULT 0,
          window_start INTEGER NOT NULL,
          window_end INTEGER NOT NULL,
          reset_at INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (profile_id, uid, model_id)
        )
      `);
      // 旧库补列：估算额度同时记积分与 token 两份，展示直接用总额乘剩余比例，
      // 不再拿当日 token/积分比值反推。旧行没有 token 额度时按 0 处理。
      const estimateColumns = await db.all('PRAGMA table_info(model_quota_estimates)');
      if (!estimateColumns.some((column) => String(column && column.name) === 'quota_tokens')) {
        await db.run('ALTER TABLE model_quota_estimates ADD COLUMN quota_tokens REAL NOT NULL DEFAULT 0');
      }
      // token 额度口径版本：旧版把缓存命中的输入也算进额度，比实际计费虚高几十倍；
      // 版本号落后时按原反推窗口重算一次并覆盖旧值，之后同版本仍只涨不跌。
      if (!estimateColumns.some((column) => String(column && column.name) === 'tokens_metric')) {
        await db.run('ALTER TABLE model_quota_estimates ADD COLUMN tokens_metric INTEGER NOT NULL DEFAULT 0');
      }
      // 每个账号每个模型自己的 24 小时额度周期锚点：即使没撞过限额、借用别的
      // 账号额度，也按本账号自己的周期倒计时，不继承出借账号的解封时间。
      await db.run(`
        CREATE TABLE IF NOT EXISTS model_quota_cycles (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          anchor_at INTEGER NOT NULL,
          PRIMARY KEY (profile_id, uid, model_id)
        )
      `);
      try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
    return initPromise;
  }

  async function getSyncState(uid) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const rows = await db.all(
      `SELECT anchor_request_id, last_success_at
       FROM credit_usage_sync_state
       WHERE profile_id = ? AND uid = ?
       LIMIT 1`,
      [profileId, accountUid]
    );
    if (!rows.length) return null;
    return {
      anchorRequestId: rows[0].anchor_request_id || '',
      lastSuccessAt: Number(rows[0].last_success_at),
    };
  }

  async function saveRecords(accountUid, records) {
    await initialize();
    const ownerUid = validIdentity(accountUid, 'uid');
    const list = Array.isArray(records) ? records : [];
    for (let offset = 0; offset < list.length; offset += 200) {
      const statements = list.slice(offset, offset + 200).map((record) => ({
        sql: INSERT_USAGE_SQL,
        params: [
          profileId,
          ownerUid,
          validIdentity(record.requestId, 'request id'),
          Number(record.requestTime),
          String(record.usageDate || ''),
          Number(record.credit),
          String(record.model || ''),
          String(record.client || ''),
          String(record.agentPurpose || ''),
        ],
      }));
      if (statements.length) await db.transaction(statements);
    }
  }

  async function saveHistoryUsage({ uid, records, from, to, syncedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const start = localDayRange(validDate(from)).start;
    const end = localDayRange(validDate(to)).start;
    if (start > end || end - start > 90 * 86400000) throw new Error('用量日期范围无效');
    if (!Number.isSafeInteger(syncedAt) || syncedAt < 0) throw new Error('同步时间无效');
    await saveRecords(accountUid, records);
    const days = [];
    for (const date = new Date(start); date.getTime() <= end; date.setDate(date.getDate() + 1)) {
      const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      days.push({ sql: `INSERT INTO credit_history_days (profile_id, uid, usage_date, synced_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(profile_id, uid, usage_date) DO UPDATE SET synced_at = excluded.synced_at`,
        params: [profileId, accountUid, day, syncedAt] });
    }
    await db.transaction(days);
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function saveSuccessfulSync({ uid, records, anchorRequestId, syncedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const timestamp = Number(syncedAt);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('同步时间无效');
    await saveRecords(accountUid, records);
    await db.run(
      `INSERT INTO credit_usage_sync_state
         (profile_id, uid, anchor_request_id, last_success_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_id, uid) DO UPDATE SET
         anchor_request_id = excluded.anchor_request_id,
         last_success_at = excluded.last_success_at`,
      [profileId, accountUid, anchorRequestId ? validIdentity(anchorRequestId, 'anchor request id') : null, timestamp]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function listDailyUsage(uids, date) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    if (!accountUids.length) return {};
    const usageDate = String(date || '');
    const dayRange = localDayRange(usageDate);
    const placeholders = accountUids.map(() => '?').join(',');
    const rows = await db.all(
      `SELECT uid, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND usage_date = ? AND uid IN (${placeholders})
       GROUP BY uid`,
      [profileId, usageDate, ...accountUids]
    );
    const result = {};
    for (const row of rows) {
      const count = Number(row.count);
      const used = Number(row.used);
      if (!accountUids.includes(row.uid) || !Number.isFinite(used) || !Number.isSafeInteger(count) || count <= 0) continue;
      result[row.uid] = { date: usageDate, used, count, synced: true };
    }
    const syncedRows = await db.all(
      `SELECT uid
       FROM credit_usage_sync_state
       WHERE profile_id = ? AND uid IN (${placeholders})
         AND last_success_at >= ? AND last_success_at < ?`,
      [profileId, ...accountUids, dayRange.start, dayRange.end]
    );
    for (const row of syncedRows) {
      if (!accountUids.includes(row.uid) || result[row.uid]) continue;
      result[row.uid] = { date: usageDate, used: 0, count: 0, synced: true };
    }
    return result;
  }

  async function dailyUsageForUid(uid, date) {
    const accountUid = validIdentity(uid, 'uid');
    const summaries = await listDailyUsage([accountUid], date);
    return summaries[accountUid] || null;
  }

  async function listDailyUsageRange(uids, fromDate, toDate) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    if (!accountUids.length) return [];
    const from = validDate(fromDate);
    const to = validDate(toDate);
    if (from > to) throw new Error('用量日期范围无效');
    const placeholders = accountUids.map(() => '?').join(',');
    const rows = await db.all(
      `SELECT uid, usage_date AS date, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND usage_date >= ? AND usage_date <= ? AND uid IN (${placeholders})
       GROUP BY uid, usage_date ORDER BY usage_date ASC, uid ASC`,
      [profileId, from, to, ...accountUids]
    );
    const result = new Map(rows.map(row => [row.uid + ':' + row.date,
      { uid: String(row.uid), date: String(row.date), used: Number(row.used) || 0, count: Number(row.count) || 0, cached: true, complete: false }]));
    const coverage = await db.all(`SELECT uid, usage_date, synced_at FROM credit_history_days
      WHERE profile_id = ? AND usage_date >= ? AND usage_date <= ? AND uid IN (${placeholders})`,
      [profileId, from, to, ...accountUids]);
    for (const row of coverage) {
      const key = row.uid + ':' + row.usage_date;
      const item = result.get(key) || { uid: row.uid, date: row.usage_date, used: 0, count: 0, cached: true };
      item.complete = true; item.syncedAt = Number(row.synced_at);
      result.set(key, item);
    }
    return Array.from(result.values()).sort((a, b) => a.date.localeCompare(b.date) || a.uid.localeCompare(b.uid));
  }

  // ---- 请求级真实归属 ----
  //
  // 积分记录每行都带「这次请求发生在哪个账号」（uid 由服务端账单写入），与
  // sessions.user_id 完全解耦：共享池切号会改写会话归属，却改不动这张表。
  // token 用量记录里有同一个 request_id，据此把每笔用量对回真实账号，
  // 不必依赖「会话当时属于谁」这类推断，也不会因为迁移留下未归属。
  async function listRequestOwners() {
    await initialize();
    const rows = await db.all(
      'SELECT request_id, uid FROM credit_usage_records WHERE profile_id = ?',
      [profileId]
    );
    const owners = new Map();
    for (const row of rows) {
      const id = String(row.request_id || '').trim();
      const uid = String(row.uid || '').trim();
      if (id && uid) owners.set(id, uid);
    }
    return owners;
  }

  // ---- 会话归属时间段 ----
  //
  // 读：按会话返回按 fromAt 排序的段；调用方按记录时间戳查当时的归属。
  // 写：只在「归属即将被改写」或「第一次看到某会话」时落段，绝不覆盖已有历史。
  async function listOwnerPeriods(sessionIds) {
    await initialize();
    const ids = Array.isArray(sessionIds)
      ? Array.from(new Set(sessionIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 5000)))
      : null;
    // 显式传空数组表示「不问任何会话」：直接返回空表，不能拼出 IN () 让 SQL 报错。
    if (ids && !ids.length) return new Map();
    const rows = ids
      ? await db.all(
        `SELECT session_id, uid, from_at, to_at
         FROM session_owner_periods
         WHERE profile_id = ? AND session_id IN (${ids.map(() => '?').join(',')})`,
        [profileId, ...ids]
      )
      : await db.all(
        'SELECT session_id, uid, from_at, to_at FROM session_owner_periods WHERE profile_id = ?',
        [profileId]
      );
    const periods = [];
    for (const row of rows) {
      const period = normalizePeriod(row.session_id, { uid: row.uid, fromAt: row.from_at, toAt: row.to_at });
      if (period) periods.push(period);
    }
    return mergePeriods(periods);
  }

  async function saveOwnerPeriods(list) {
    await initialize();
    const periods = [];
    for (const item of Array.isArray(list) ? list : []) {
      const period = normalizePeriod(item && item.sessionId, item);
      if (period) periods.push(period);
    }
    if (!periods.length) return 0;
    let saved = 0;
    for (let offset = 0; offset < periods.length; offset += 200) {
      const statements = periods.slice(offset, offset + 200).map((period) => ({
        sql: `INSERT OR IGNORE INTO session_owner_periods (profile_id, session_id, from_at, uid, to_at)
          VALUES (?, ?, ?, ?, ?)`,
        params: [profileId, period.sessionId, period.fromAt, period.uid, period.toAt],
      }));
      await db.transaction(statements);
      saved += statements.length;
    }
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
    return saved;
  }

  /**
   * 归属转移：在 sessions.user_id 被改写之后立即调用。
   *
   * rows 必须是改写前的 [{ id, uid }]。已经有开口段的会话把段收在 at，再开新段；
   * 从没记录过归属的会话只从 at 开始记录——转移前的归属无法证明，不能补。
   * 转移目标相同的会话不产生任何记录。
   */
  async function recordOwnershipTransfer(options = {}) {
    await initialize();
    const at = Number(options.at);
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('归属转移时间无效');
    const plan = planOwnershipTransfer({ rows: options.rows, targetUid: options.targetUid, at });
    if (!plan.opens.length) return { closed: 0, opened: 0 };
    const ids = plan.changed.map((item) => item.sessionId);
    // 读取现有段与写入必须在同一个 BEGIN IMMEDIATE 事务里完成，避免并发转移
    // 同一会话时两次调用都基于过期快照写入。读数逻辑全部下沉到条件 SQL：
    //   1) 收尾所有 from_at < at 的开口段；
    //   2) 同刻已有收尾段（更晚的历史事实）或同刻已是目标账号时跳过；
    //   3) 新段的 to_at 取 at 之后最早的段起点，避免插出永不收尾的开口段；
    //   4) 同刻冲突只在旧段仍开口时覆盖目标账号。
    const statements = [];
    let closeStatements = 0;
    for (let offset = 0; offset < ids.length; offset += 400) {
      const chunk = ids.slice(offset, offset + 400);
      statements.push({
        sql: `UPDATE session_owner_periods SET to_at = ?
          WHERE profile_id = ? AND session_id IN (${chunk.map(() => '?').join(',')})
            AND to_at IS NULL AND from_at < ?`,
        params: [at, profileId, ...chunk, at],
      });
      closeStatements++;
    }
    const openIndexes = [];
    for (const open of plan.opens) {
      openIndexes.push(statements.length);
      statements.push({
        sql: `INSERT INTO session_owner_periods (profile_id, session_id, from_at, uid, to_at)
          SELECT ?, ?, ?, ?, (
            SELECT MIN(from_at) FROM session_owner_periods
            WHERE profile_id = ? AND session_id = ? AND from_at > ?
          )
          WHERE NOT EXISTS (
            SELECT 1 FROM session_owner_periods
            WHERE profile_id = ? AND session_id = ? AND from_at = ?
              AND (to_at IS NOT NULL OR uid = ?)
          )
          ON CONFLICT(profile_id, session_id, from_at) DO UPDATE SET
            uid = excluded.uid, to_at = excluded.to_at
          WHERE session_owner_periods.to_at IS NULL`,
        params: [profileId, open.sessionId, open.fromAt, open.uid,
          profileId, open.sessionId, open.fromAt,
          profileId, open.sessionId, open.fromAt, open.uid],
      });
    }
    const results = await db.transaction(statements);
    const changesOf = (index) => {
      const result = results && results[index];
      return result && typeof result.changes === 'number' ? result.changes : null;
    };
    let closed = 0;
    for (let index = 0; index < closeStatements; index++) {
      const changes = changesOf(index);
      // sqlite3 CLI 回退拿不到 changes，只影响返回计数，不影响数据一致性。
      closed += changes === null ? 0 : changes;
    }
    let opened = 0;
    for (const index of openIndexes) {
      const changes = changesOf(index);
      opened += changes === null ? 1 : changes;
    }
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
    return { closed, opened };
  }

  async function getDailyCheckin(uid, date) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const checkinDate = validDate(date);
    const rows = await db.all(
      `SELECT checkin_date, checked_at, response_code, message
       FROM daily_checkin_records
       WHERE profile_id = ? AND uid = ? AND checkin_date = ?
       LIMIT 1`,
      [profileId, accountUid, checkinDate]
    );
    if (!rows.length) return null;
    return {
      date: rows[0].checkin_date,
      ok: true,
      already: Number(rows[0].response_code) === 10001,
      code: rows[0].response_code === null ? null : Number(rows[0].response_code),
      message: String(rows[0].message || ''),
      at: Number(rows[0].checked_at),
      verified: true,
    };
  }

  async function listDailyCheckins(uids, date) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    const checkinDate = validDate(date);
    if (!accountUids.length) return {};
    const placeholders = accountUids.map(() => '?').join(',');
    const rows = await db.all(
      `SELECT uid, checkin_date, checked_at, response_code, message
       FROM daily_checkin_records
       WHERE profile_id = ? AND checkin_date = ? AND uid IN (${placeholders})`,
      [profileId, checkinDate, ...accountUids]
    );
    const result = {};
    for (const row of rows) {
      if (!accountUids.includes(row.uid)) continue;
      result[row.uid] = {
        date: row.checkin_date,
        ok: true,
        already: Number(row.response_code) === 10001,
        code: row.response_code === null ? null : Number(row.response_code),
        message: String(row.message || ''),
        at: Number(row.checked_at),
        verified: true,
      };
    }
    return result;
  }

  async function saveDailyCheckin({ uid, date, checkedAt, code, message, httpOk, result } = {}) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const checkinDate = validDate(date);
    const timestamp = Number(checkedAt);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('签到时间无效');
    const responseCode = code === null || code === undefined ? null : Number(code);
    if (responseCode !== null && !Number.isSafeInteger(responseCode)) throw new Error('签到响应 code 无效');
    if (result !== undefined && (!result || typeof result !== 'object' || typeof result.httpOk !== 'boolean')) {
      throw new Error('签到请求结果无效');
    }
    const classified = classifyCheckinResult({
      httpOk: result ? result.httpOk : httpOk,
      code: result ? result.code : responseCode,
      message: result ? result.message : message,
    });
    if (!classified.ok) throw new Error('签到响应未确认成功');
    await db.run(
      `INSERT INTO daily_checkin_records
         (profile_id, uid, checkin_date, checked_at, response_code, message)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, checkin_date) DO UPDATE SET
         checked_at = excluded.checked_at,
         response_code = excluded.response_code,
         message = excluded.message`,
      [profileId, accountUid, checkinDate, timestamp, classified.code, classified.message]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function saveModelRateLimit({ uid, modelId, modelName, resetAt, observedAt, source, reasonCode }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const name = String(modelName || '').slice(0, 256);
    const observed = Number(observedAt);
    if (!Number.isSafeInteger(observed) || observed < 0) throw new Error('限流观察时间无效');
    let reset = resetAt === null || resetAt === undefined || resetAt === '' ? null : Number(resetAt);
    if (reset !== null && (!Number.isSafeInteger(reset) || reset < 0)) throw new Error('限流解封时间无效');
    const reason = reasonCode === null || reasonCode === undefined ? null : Number(reasonCode);
    if (reason !== null && !Number.isSafeInteger(reason)) throw new Error('限流 code 无效');
    if (reason !== 6000 && reason !== 6004) throw new Error('不支持的模型限制 code');
    await db.run(
      `INSERT INTO model_rate_limit_records
         (profile_id, uid, model_id, model_name, reset_at, observed_at, source, reason_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, model_id) DO UPDATE SET
         model_name = excluded.model_name,
         -- 生效中的 6004 额度耗尽 不能被后到的 6000 请求受限 降级 降级会让耗尽灯 
         -- 重置倒计时与跨账号去重一起失效 6004 已过期或新记录也是 6004 时才覆盖 
         reset_at = CASE
           WHEN excluded.observed_at < model_rate_limit_records.observed_at
             THEN model_rate_limit_records.reset_at
           WHEN model_rate_limit_records.reason_code = 6004
             AND excluded.reason_code = 6000
             AND model_rate_limit_records.reset_at IS NOT NULL
             AND model_rate_limit_records.reset_at > excluded.observed_at
             THEN model_rate_limit_records.reset_at
           WHEN excluded.reset_at IS NULL THEN model_rate_limit_records.reset_at
           ELSE excluded.reset_at
         END,
         -- 观察时间只前进不后退 避免迟到的旧日志把记录改成更早的时间 
         observed_at = CASE
           WHEN excluded.observed_at > model_rate_limit_records.observed_at THEN excluded.observed_at
           ELSE model_rate_limit_records.observed_at
         END,
         -- 迟到的旧事件（observed_at 更早）不能改写较新记录的 source 与 reason_code，
         -- 与 reset_at 的保护条件保持一致，避免乱序日志把 6000 覆盖成旧 6004。
         source = CASE
           WHEN excluded.observed_at < model_rate_limit_records.observed_at
             THEN model_rate_limit_records.source
           WHEN model_rate_limit_records.reason_code = 6004
             AND excluded.reason_code = 6000
             AND model_rate_limit_records.reset_at IS NOT NULL
             AND model_rate_limit_records.reset_at > excluded.observed_at
             THEN model_rate_limit_records.source
           ELSE excluded.source
         END,
         reason_code = CASE
           WHEN excluded.observed_at < model_rate_limit_records.observed_at
             THEN model_rate_limit_records.reason_code
           WHEN model_rate_limit_records.reason_code = 6004
             AND excluded.reason_code = 6000
             AND model_rate_limit_records.reset_at IS NOT NULL
             AND model_rate_limit_records.reset_at > excluded.observed_at
             THEN model_rate_limit_records.reason_code
           ELSE excluded.reason_code
         END`,
      [profileId, accountUid, id, name, reset, observed, String(source || '').slice(0, 80), reason]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function hasModelRateLimitElsewhere({ uid, modelId, resetAt, reasonCode, now }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const reset = Number(resetAt);
    if (!Number.isSafeInteger(reset) || reset < 0) throw new Error('限流解封时间无效');
    const reason = reasonCode === null || reasonCode === undefined ? 6004 : Number(reasonCode);
    if (reason !== 6000 && reason !== 6004) throw new Error('限流 code 无效');
    const timestamp = Number(now === undefined ? Date.now() : now);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('限流查询时间无效');
    const rows = await db.all(
      `SELECT 1
       FROM model_rate_limit_records
       WHERE profile_id = ? AND uid <> ? AND model_id = ? AND reset_at = ? AND reason_code = ? AND reset_at > ?
       LIMIT 1`,
      [profileId, accountUid, id, reset, reason, timestamp]
    );
    return rows.length > 0;
  }

  // 成功回执：渲染端看到该模型刚刚跑完一次正常回复，说明这条限流记录已经不成立
  // （切号时把上个账号的 429 记到新账号、官方提前解封都会这样）。只删除不晚于回执
  // 时间的记录，避免把回执之后新出现的 429 一起抹掉。
  async function clearModelRateLimit({ uid, modelId, clearedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const timestamp = Number(clearedAt === undefined ? Date.now() : clearedAt);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('限流解除时间无效');
    const result = await db.run(
      `DELETE FROM model_rate_limit_records
       WHERE profile_id = ? AND uid = ? AND model_id = ? AND observed_at <= ?`,
      [profileId, accountUid, id, timestamp]
    );
    return Number(result && result.changes) || 0;
  }

  async function listModelRateLimits(uids, now) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    if (!accountUids.length) return {};
    const timestamp = Number(now === undefined ? Date.now() : now);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('限流查询时间无效');
    const placeholders = accountUids.map(() => '?').join(',');
    await db.run(
      `DELETE FROM model_rate_limit_records
       WHERE profile_id = ? AND uid IN (${placeholders})
         AND ((reset_at IS NOT NULL AND reset_at <= ?)
           OR (reset_at IS NULL AND observed_at <= ?)
           -- 官方成功用量晚于观察时间 说明这个账号在这个模型上确实跑通过 
           -- 这条 429 已不成立 切号错记 官方提前解封都走这里 
           OR EXISTS (SELECT 1 FROM credit_usage_records
                       WHERE credit_usage_records.profile_id = model_rate_limit_records.profile_id
                         AND credit_usage_records.uid = model_rate_limit_records.uid
                         AND credit_usage_records.model = model_rate_limit_records.model_id
                         AND credit_usage_records.request_time > model_rate_limit_records.observed_at))`,
      [profileId, ...accountUids, timestamp, timestamp - UNKNOWN_RESET_RATE_LIMIT_TTL_MS]
    );
    const rows = await db.all(
      `SELECT uid, model_id, model_name, reset_at, observed_at, source, reason_code
       FROM model_rate_limit_records
       WHERE profile_id = ? AND uid IN (${placeholders})
       ORDER BY uid ASC, observed_at DESC, model_id ASC`,
      [profileId, ...accountUids]
    );
    const result = {};
    for (const row of rows) {
      if (!accountUids.includes(row.uid)) continue;
      if (!result[row.uid]) result[row.uid] = [];
      result[row.uid].push({
        modelId: String(row.model_id), modelName: String(row.model_name || ''),
        resetAt: row.reset_at === null ? null : Number(row.reset_at),
        observedAt: Number(row.observed_at), source: String(row.source || ''),
        reasonCode: row.reason_code === null ? null : Number(row.reason_code),
      });
    }
    return result;
  }

  // 单账号单日的模型维度消耗：账单里的 model 是官方写法（hy4-flash-free），
  // 与模型目录 id（hy4flash-free）不一定逐字相同，调用方负责归一后再对齐。
  async function listModelUsage(uid, date) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const usageDate = validDate(date);
    const rows = await db.all(
      `SELECT model, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND uid = ? AND usage_date = ? AND model <> ''
       GROUP BY model ORDER BY used DESC`,
      [profileId, accountUid, usageDate]
    );
    const result = {};
    for (const row of rows) {
      const used = Number(row.used);
      const count = Number(row.count);
      const model = String(row.model || '');
      if (!model || !Number.isFinite(used) || !Number.isSafeInteger(count) || count <= 0) continue;
      result[model] = { used, count };
    }
    return result;
  }

  // 任意时间窗的模型维度消耗：额度反推用「触发限额前 24 小时」，剩余量用
  // 「本周期开始到今天」，两者都按毫秒时间戳取区间，不依赖 usage_date 的本地日界。
  async function listModelCreditTotals(uid, from, to) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const start = Number(from);
    const end = Number(to);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new Error('用量时间范围无效');
    }
    const rows = await db.all(
      `SELECT model, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND uid = ? AND model <> '' AND request_time >= ? AND request_time < ?
       GROUP BY model`,
      [profileId, accountUid, start, end]
    );
    const result = {};
    for (const row of rows) {
      const used = Number(row.used);
      const count = Number(row.count);
      const model = String(row.model || '');
      if (!model || !Number.isFinite(used) || !Number.isSafeInteger(count) || count <= 0) continue;
      result[model] = { used, count };
    }
    return result;
  }

  // 额度周期锚点要看到当前 24 小时里这个账号最早一笔有效消耗：账号借用别人额度
  // 或第一次进入插件时，直接拿 now 当周期起点会把已经用掉的积分全部漏掉，
  // 看起来「用了 100 多分还剩 100%」。只取时间，不把整段账单读进内存。
  async function listModelCreditSamples(uid, from, to) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const start = Number(from);
    const end = Number(to);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new Error('用量时间范围无效');
    }
    const rows = await db.all(
      `SELECT model, request_time
       FROM credit_usage_records
       WHERE profile_id = ? AND uid = ? AND model <> '' AND credit > 0
         AND request_time >= ? AND request_time < ?
       ORDER BY request_time ASC`,
      [profileId, accountUid, start, end]
    );
    const result = [];
    for (const row of rows) {
      const model = String(row.model || '');
      const requestTime = Number(row.request_time);
      if (!model || !Number.isSafeInteger(requestTime) || requestTime <= 0) continue;
      result.push({ model, requestTime });
    }
    return result;
  }

  async function saveModelQuotaEstimate({ uid, modelId, quotaCredit, quotaTokens, tokensMetric, windowStart, windowEnd, resetAt, updatedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const quota = Number(quotaCredit);
    const rawTokens = quotaTokens === undefined || quotaTokens === null ? 0 : Number(quotaTokens);
    const metric = tokensMetric === undefined || tokensMetric === null ? 0 : Number(tokensMetric);
    const start = Number(windowStart);
    const end = Number(windowEnd);
    const reset = resetAt === null || resetAt === undefined ? null : Number(resetAt);
    const at = Number(updatedAt === undefined ? Date.now() : updatedAt);
    // 免费模型账单积分记 0，但撞到限流仍然要落一行估值（积分 0、token 正常反推）。
    // 只在积分小于 0，或积分为 0 且没有可用 token 额度时才拒绝。
    if (!Number.isFinite(quota) || quota < 0) throw new Error('估算额度无效');
    if (!Number.isFinite(rawTokens) || rawTokens < 0) throw new Error('估算 token 额度无效');
    if (quota === 0 && !(rawTokens > 0)) throw new Error('估算额度无效');
    if (!Number.isSafeInteger(metric) || metric < 0) throw new Error('估算 token 口径无效');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) throw new Error('估算时间范围无效');
    if (reset !== null && (!Number.isSafeInteger(reset) || reset < 0)) throw new Error('估算重置时间无效');
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('估算时间无效');
    await db.run(
      `INSERT INTO model_quota_estimates
         (profile_id, uid, model_id, quota_credit, quota_tokens, tokens_metric, window_start, window_end, reset_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, model_id) DO UPDATE SET
         -- 同一轮限额只补记账 账单同步落后时后续查询会把估值抬高 不能反过来调低 
         -- 新的限额事件 window_end 更大 才整体替换 
         quota_credit = CASE
           WHEN excluded.window_end > model_quota_estimates.window_end THEN excluded.quota_credit
           WHEN excluded.window_end = model_quota_estimates.window_end AND excluded.quota_credit > model_quota_estimates.quota_credit THEN excluded.quota_credit
           ELSE model_quota_estimates.quota_credit END,
         -- token 额度口径升级时按新口径覆盖 新口径通常更小但更接近计费 
         -- 新窗口整体替换 同口径同窗口仍只涨不跌 
         quota_tokens = CASE
           WHEN excluded.window_end > model_quota_estimates.window_end THEN excluded.quota_tokens
           WHEN excluded.window_end = model_quota_estimates.window_end AND excluded.tokens_metric > model_quota_estimates.tokens_metric THEN excluded.quota_tokens
           WHEN excluded.window_end = model_quota_estimates.window_end AND excluded.tokens_metric = model_quota_estimates.tokens_metric AND excluded.quota_tokens > model_quota_estimates.quota_tokens THEN excluded.quota_tokens
           ELSE model_quota_estimates.quota_tokens END,
         tokens_metric = CASE
           WHEN excluded.window_end > model_quota_estimates.window_end THEN excluded.tokens_metric
           WHEN excluded.window_end = model_quota_estimates.window_end THEN MAX(model_quota_estimates.tokens_metric, excluded.tokens_metric)
           ELSE model_quota_estimates.tokens_metric END,
         window_start = CASE WHEN excluded.window_end >= model_quota_estimates.window_end THEN excluded.window_start ELSE model_quota_estimates.window_start END,
         window_end = MAX(model_quota_estimates.window_end, excluded.window_end),
         reset_at = CASE WHEN excluded.window_end >= model_quota_estimates.window_end THEN excluded.reset_at ELSE model_quota_estimates.reset_at END,
         updated_at = MAX(model_quota_estimates.updated_at, excluded.updated_at)`,
      [profileId, accountUid, id, quota, rawTokens, metric, start, end, reset, at]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function listModelQuotaEstimates(uid) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const rows = await db.all(
      `SELECT model_id, quota_credit, quota_tokens, tokens_metric, window_start, window_end, reset_at, updated_at
       FROM model_quota_estimates
       WHERE profile_id = ? AND uid = ?`,
      [profileId, accountUid]
    );
    const result = {};
    for (const row of rows) {
      const model = String(row.model_id || '');
      const quota = Number(row.quota_credit);
      const tokens = Number(row.quota_tokens);
      if (!model || !Number.isFinite(quota) || quota < 0) continue;
      if (quota === 0 && !(Number.isFinite(tokens) && tokens > 0)) continue;
      result[model] = {
        quotaCredit: quota,
        quotaTokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0,
        tokensMetric: Number(row.tokens_metric) || 0,
        windowStart: Number(row.window_start),
        windowEnd: Number(row.window_end),
        resetAt: row.reset_at === null ? 0 : Number(row.reset_at),
        updatedAt: Number(row.updated_at),
      };
    }
    return result;
  }

  // 所有账号的额度估值：按模型全局共享，任意账号撞限额算出的最新估值都可供参考。
  async function listAllModelQuotaEstimates() {
    await initialize();
    const rows = await db.all(
      `SELECT uid, model_id, quota_credit, quota_tokens, tokens_metric, window_start, window_end, reset_at, updated_at
       FROM model_quota_estimates
       WHERE profile_id = ?`,
      [profileId]
    );
    const result = {};
    for (const row of rows) {
      const uid = String(row.uid || '');
      const model = String(row.model_id || '');
      const quota = Number(row.quota_credit);
      const tokens = Number(row.quota_tokens);
      if (!uid || !model || !Number.isFinite(quota) || quota < 0) continue;
      if (quota === 0 && !(Number.isFinite(tokens) && tokens > 0)) continue;
      if (!result[uid]) result[uid] = {};
      result[uid][model] = {
        quotaCredit: quota,
        quotaTokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0,
        tokensMetric: Number(row.tokens_metric) || 0,
        windowStart: Number(row.window_start),
        windowEnd: Number(row.window_end),
        resetAt: row.reset_at === null ? 0 : Number(row.reset_at),
        updatedAt: Number(row.updated_at),
      };
    }
    return result;
  }

  // 每个账号每个模型自己的周期起点：只写一次，之后一直按这个锚点每 24 小时一轮。
  async function saveModelQuotaCycle({ uid, modelId, anchorAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const anchor = Number(anchorAt);
    if (!Number.isSafeInteger(anchor) || anchor < 0) throw new Error('周期锚点无效');
    await db.run(
      `INSERT INTO model_quota_cycles (profile_id, uid, model_id, anchor_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, model_id) DO UPDATE SET
         anchor_at = MIN(model_quota_cycles.anchor_at, excluded.anchor_at)`,
      [profileId, accountUid, id, anchor]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function listModelQuotaCycles(uid) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const rows = await db.all(
      `SELECT model_id, anchor_at FROM model_quota_cycles WHERE profile_id = ? AND uid = ?`,
      [profileId, accountUid]
    );
    const result = {};
    for (const row of rows) {
      const model = String(row.model_id || '');
      const anchor = Number(row.anchor_at);
      if (!model || !Number.isSafeInteger(anchor) || anchor <= 0) continue;
      result[model] = { anchorAt: anchor };
    }
    return result;
  }

  return {
    dailyUsageForUid,
    listDailyUsageRange,
    listModelUsage,
    listModelCreditTotals,
    listModelCreditSamples,
    saveModelQuotaEstimate,
    listModelQuotaEstimates,
    listAllModelQuotaEstimates,
    saveModelQuotaCycle,
    listModelQuotaCycles,
    getDailyCheckin,
    listDailyCheckins,
    getSyncState,
    initialize,
    listDailyUsage,
    listOwnerPeriods,
    listRequestOwners,
    saveOwnerPeriods,
    recordOwnershipTransfer,
    saveSuccessfulSync,
    saveCreditRecords: saveRecords,
    saveHistoryUsage,
    saveDailyCheckin,
    saveModelRateLimit,
    hasModelRateLimitElsewhere,
    clearModelRateLimit,
    listModelRateLimits,
  };
}

module.exports = { createCreditUsageStore };
