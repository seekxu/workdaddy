'use strict';

// 去重中断后的「行级补回」。
//
// 开启共享池的顺序是：先把重复副本的数据库行 DELETE（APPLYING → DB_COMMITTED），
// 再把正文搬进隔离区。进程在两步之间中断时，官方客户端里会话就少了一批：行不在
// 主库了，但去重前的备份库与隔离区都还完整。整体「恢复备份」能救回来，却要关闭
// 官方客户端并回滚全部改动，代价远大于把几十行插回去。
//
// 本模块只做两件可单测的事：
//   planRowRestore  —— 对比主库与备份库，算出缺哪些 id、需要写哪些列与值
//   applyRowRestore —— 在一个 BEGIN IMMEDIATE 事务里把这些行插回主库
//
// 不整体替换主库文件，所以官方客户端开着也能执行；任何一条写失败就整体回滚，
// 不会留下「补了一半」的列表。

const fs = require('node:fs');

const SESSION_TABLES = ['sessions', 'conversations'];
// 去重删会话行时还会同批清掉模型切换事件；补回行时一并从备份库补回，
// 否则会话回来了但模型切换历史永久丢失。
const EVENT_TABLE = 'session_model_switch_events';

function text(value) {
  return value == null ? '' : String(value).trim();
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function placeholders(count) {
  return new Array(Math.max(0, count)).fill('?').join(',');
}

function loadSqlite() {
  try {
    const sqlite = require('node:sqlite');
    if (sqlite && typeof sqlite.DatabaseSync === 'function') return sqlite;
  } catch (_) { /* 老版本 Node 没有 node:sqlite：调用方按不支持处理 */ }
  return null;
}

function listTables(db) {
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => String((row && row.name) || ''));
  } catch (_) { return []; }
}

function pickSessionTable(db) {
  const names = listTables(db);
  for (const name of SESSION_TABLES) {
    if (names.includes(name)) return name;
  }
  return '';
}

function tableColumns(db, table) {
  // PRAGMA 不接受标识符拼接与双引号形式，统一走表值函数以绑定表名，避免注入。
  return db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid;').all(table)
    .map((row) => text(row && row.name))
    .filter(Boolean);
}

function tablePrimaryKeyColumns(db, table) {
  try {
    return db.prepare('SELECT name, pk FROM pragma_table_info(?) ORDER BY pk;').all(table)
      .filter((row) => Number(row && row.pk) > 0)
      .map((row) => text(row && row.name))
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

function valueKey(value) {
  if (value === null || value === undefined) return 'null';
  return typeof value + ':' + String(value);
}

function rowKey(row, columns) {
  return columns.map((name) => valueKey(row ? row[name] : null)).join('\u0000');
}

// 从备份库挑出主库缺失的模型切换事件行。备份库没有这张表（如 CodeDaddy）时
// 直接跳过；主库缺表或列不匹配时返回错误，避免调用方静默清 journal。
function planEventRows(backupDb, liveDb, ids) {
  const result = { table: EVENT_TABLE, columns: [], rows: [], primaryKeys: [], error: '' };
  if (!listTables(backupDb).includes(EVENT_TABLE)) return result;
  if (!listTables(liveDb).includes(EVENT_TABLE)) { result.error = 'event-table-missing'; return result; }
  const liveColumns = tableColumns(liveDb, EVENT_TABLE);
  result.columns = tableColumns(backupDb, EVENT_TABLE).filter((name) => liveColumns.includes(name));
  if (!result.columns.length) { result.error = 'event-columns-missing'; return result; }
  if (!result.columns.includes('session_id')) { result.error = 'event-session-column-missing'; return result; }
  result.primaryKeys = tablePrimaryKeyColumns(backupDb, EVENT_TABLE).filter((name) => result.columns.includes(name));
  const matchColumns = result.primaryKeys.length ? result.primaryKeys : result.columns;
  const matchSelect = matchColumns.map(quoteIdent).join(',');
  const liveKeys = new Set();
  const backupRows = [];
  for (let offset = 0; offset < ids.length; offset += 90) {
    const chunk = ids.slice(offset, offset + 90);
    const where = ' WHERE session_id IN (' + placeholders(chunk.length) + ');';
    const liveRows = liveDb.prepare('SELECT ' + matchSelect + ' FROM ' + quoteIdent(EVENT_TABLE) + where).all(...chunk);
    for (const row of liveRows) liveKeys.add(rowKey(row, matchColumns));
    const selectCols = result.columns.map(quoteIdent).join(',');
    const rows = backupDb.prepare('SELECT ' + selectCols + ' FROM ' + quoteIdent(EVENT_TABLE) + where).all(...chunk);
    backupRows.push(...rows);
  }
  result.rows = backupRows.filter((row) => !liveKeys.has(rowKey(row, matchColumns)));
  return result;
}

function normalizeIds(ids) {
  const seen = new Set();
  const list = [];
  for (const value of Array.isArray(ids) ? ids : []) {
    const id = text(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push(id);
  }
  return list;
}

/**
 * 计算把 ids 补回主库所需的行。
 *
 * 返回 { ids, missing, columns, rows, error }：
 *   missing — 主库里不存在的 id（已删除或从未写入）
 *   columns — 主库与备份库都有的列；只写这些，新增列交给库默认值
 *   rows    — 来自备份库、需要插入的行（只含 missing）
 *   error   — 读不到库/表时的原因；有值时调用方必须保留恢复状态
 */
function planRowRestore(options = {}) {
  const ids = normalizeIds(options.ids);
  const plan = {
    ids, missing: [], columns: [], rows: [], error: '',
    eventTable: EVENT_TABLE, eventColumns: [], eventRows: [],
  };
  if (!ids.length) return plan;
  const backupDbPath = text(options.backupDbPath);
  const liveDbPath = text(options.liveDbPath);
  if (!backupDbPath || !liveDbPath) { plan.error = 'db-path-missing'; return plan; }
  if (!fs.existsSync(backupDbPath)) { plan.error = 'backup-db-missing'; return plan; }
  if (!fs.existsSync(liveDbPath)) { plan.error = 'live-db-missing'; return plan; }
  const sqlite = loadSqlite();
  if (!sqlite) { plan.error = 'sqlite-unavailable'; return plan; }

  let backupDb = null;
  let liveDb = null;
  try {
    backupDb = new sqlite.DatabaseSync(backupDbPath, { readOnly: true });
    liveDb = new sqlite.DatabaseSync(liveDbPath, { readOnly: true });
    const table = pickSessionTable(backupDb);
    if (!table) { plan.error = 'session-table-missing'; return plan; }
    if (pickSessionTable(liveDb) !== table) { plan.error = 'session-table-mismatch'; return plan; }
    const liveColumns = tableColumns(liveDb, table);
    plan.columns = tableColumns(backupDb, table).filter((name) => liveColumns.includes(name));
    if (!plan.columns.length) { plan.error = 'session-columns-missing'; return plan; }

    const liveIds = new Set();
    for (let offset = 0; offset < ids.length; offset += 90) {
      const chunk = ids.slice(offset, offset + 90);
      const rows = liveDb.prepare('SELECT id FROM ' + quoteIdent(table) + ' WHERE id IN (' + placeholders(chunk.length) + ');').all(...chunk);
      for (const row of rows) liveIds.add(text(row && row.id));
    }
    plan.missing = ids.filter((id) => !liveIds.has(id));
    for (let offset = 0; offset < plan.missing.length; offset += 90) {
      const chunk = plan.missing.slice(offset, offset + 90);
      const sql = 'SELECT ' + plan.columns.map(quoteIdent).join(',') + ' FROM ' + quoteIdent(table)
        + ' WHERE id IN (' + placeholders(chunk.length) + ');';
      plan.rows.push(...backupDb.prepare(sql).all(...chunk));
    }
    const events = planEventRows(backupDb, liveDb, ids);
    plan.eventColumns = events.columns;
    plan.eventRows = events.rows;
    if (events.error) {
      plan.eventError = events.error;
      plan.error = events.error;
    }
    return plan;
  } catch (error) {
    plan.error = text((error && error.message) || error);
    return plan;
  } finally {
    try { if (backupDb) backupDb.close(); } catch (_) {}
    try { if (liveDb) liveDb.close(); } catch (_) {}
  }
}

/**
 * 把 planRowRestore 给出的行插回主库。
 *
 * INSERT OR IGNORE 让并发补写安全（另一处已经补过就跳过）；整批一个事务，
 * 任一条抛错都会回滚，返回 { inserted, error }。
 */
function applyRowRestore(options = {}) {
  const plan = options.plan || {};
  const liveDbPath = text(options.liveDbPath);
  const rows = Array.isArray(plan.rows) ? plan.rows : [];
  const columns = Array.isArray(plan.columns) ? plan.columns : [];
  const eventRows = Array.isArray(plan.eventRows) ? plan.eventRows : [];
  const eventColumns = Array.isArray(plan.eventColumns) ? plan.eventColumns : [];
  const hasSessionRows = rows.length > 0 && columns.length > 0;
  const hasEventRows = eventRows.length > 0 && eventColumns.length > 0;
  if (!hasSessionRows && !hasEventRows) return { inserted: 0, eventsInserted: 0 };
  if (rows.length > 0 && !columns.length) return { inserted: 0, eventsInserted: 0, error: 'session-columns-missing' };
  if (eventRows.length > 0 && !eventColumns.length) return { inserted: 0, eventsInserted: 0, error: 'event-columns-missing' };
  if (!liveDbPath) return { inserted: 0, eventsInserted: 0, error: 'live-db-missing' };
  // 主库文件不存在时绝不能打开：DatabaseSync 会顺手创建空 SQLite 文件，
  // 把「主库还没就绪/路径不对」伪装成空会话库。
  if (!fs.existsSync(liveDbPath)) return { inserted: 0, eventsInserted: 0, error: 'live-db-missing' };
  const sqlite = loadSqlite();
  if (!sqlite) return { inserted: 0, eventsInserted: 0, error: 'sqlite-unavailable' };

  let db = null;
  try {
    db = new sqlite.DatabaseSync(liveDbPath);
    db.exec('PRAGMA busy_timeout = 8000;');
    let table = '';
    let statement = null;
    if (hasSessionRows) {
      table = pickSessionTable(db);
      if (!table) throw new Error('主库缺少会话表');
      const sql = 'INSERT OR IGNORE INTO ' + quoteIdent(table) + ' (' + columns.map(quoteIdent).join(',') + ')'
        + ' VALUES (' + placeholders(columns.length) + ');';
      statement = db.prepare(sql);
    }
    let eventStatement = null;
    if (hasEventRows) {
      if (!listTables(db).includes(EVENT_TABLE)) throw new Error('主库缺少模型切换事件表');
      const eventSql = 'INSERT OR IGNORE INTO ' + quoteIdent(EVENT_TABLE) + ' (' + eventColumns.map(quoteIdent).join(',') + ')'
        + ' VALUES (' + placeholders(eventColumns.length) + ');';
      eventStatement = db.prepare(eventSql);
    }
    let inserted = 0;
    let eventsInserted = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of rows) {
        const params = columns.map((name) => (row[name] === undefined ? null : row[name]));
        const result = statement.run(...params);
        if (result && Number(result.changes) > 0) inserted++;
      }
      for (const row of eventRows) {
        const params = eventColumns.map((name) => (row[name] === undefined ? null : row[name]));
        const result = eventStatement.run(...params);
        if (result && Number(result.changes) > 0) eventsInserted++;
      }
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw error;
    }
    return { inserted, eventsInserted };
  } catch (error) {
    return { inserted: 0, eventsInserted: 0, error: text((error && error.message) || error) };
  } finally {
    try { if (db) db.close(); } catch (_) {}
  }
}

module.exports = {
  EVENT_TABLE,
  SESSION_TABLES,
  planRowRestore,
  applyRowRestore,
  pickSessionTable,
};
