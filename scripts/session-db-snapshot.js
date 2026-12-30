'use strict';

// 硬删会话前的整库一致性快照（仅 WorkBuddy，SQLite 在线快照）。
//
// 面板删除是硬删：数据库行提交后不保留副本，误删只能靠隔离区里 24 小时内的消息
// 文件兜底，数据库里的标题/工作区/事件等元数据没有第二份。删前用 SQLite 的
// VACUUM INTO 生成单文件快照：它在同一个读事务里读出已提交状态，自动包含 WAL
// 里的内容，不需要也不应复制易失的 -shm。失败只记录不阻塞删除，只保留最近 keep 份。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SNAPSHOT_DIR = path.join('backups', 'pre-delete');
const DEFAULT_KEEP = 3;

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

function snapshotStamp(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-` +
    `${pad(date.getMilliseconds(), 3)}-${crypto.randomBytes(3).toString('hex')}`;
}

function quoteSqlText(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function rotateSnapshots(dir, keep = DEFAULT_KEEP) {
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  const snapshots = names.filter((name) => /^workbuddy-.*\.db$/.test(name)).sort();
  const removed = [];
  for (const name of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
    try {
      fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch (_) {}
  }
  // 上次异常退出留下的临时文件不在保留计数内，顺手清掉。
  for (const name of names.filter((item) => /^\.workbuddy-.*\.tmp$/.test(item))) {
    try { fs.rmSync(path.join(dir, name), { force: true }); } catch (_) {}
  }
  return removed;
}

function snapshotSessionDbBeforeDelete(options = {}) {
  const dbPath = String(options.dbPath || '');
  const log = typeof options.log === 'function' ? options.log : () => {};
  const ids = Array.isArray(options.ids) ? options.ids : [];
  const keep = Number.isFinite(Number(options.keep)) && Number(options.keep) >= 1
    ? Math.floor(Number(options.keep))
    : DEFAULT_KEEP;
  if (!dbPath) return { ok: false, error: '缺少会话数据库路径' };
  try {
    if (!fs.statSync(dbPath).isFile()) return { ok: false, error: '会话数据库不是普通文件' };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, skipped: true };
    return { ok: false, error: String(error && error.message || error) };
  }

  const dir = options.targetDir ? String(options.targetDir) : path.join(path.dirname(dbPath), SNAPSHOT_DIR);
  const label = 'workbuddy-' + snapshotStamp(new Date()) + '-' + ids.length + '条';
  const finalPath = path.join(dir, label + '.db');
  const tempPath = path.join(dir, '.' + label + '.tmp');
  let sqliteModule = options.sqlite || null;
  let conn = null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!sqliteModule) sqliteModule = require('node:sqlite');
    if (!sqliteModule || typeof sqliteModule.DatabaseSync !== 'function') throw new Error('node:sqlite 不可用');
    // 独立连接做快照；VACUUM INTO 需要读取已提交状态，busy_timeout 只影响等锁。
    conn = new sqliteModule.DatabaseSync(dbPath);
    try { conn.exec('PRAGMA busy_timeout = 5000;'); } catch (_) {}
    try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
    conn.exec('VACUUM INTO ' + quoteSqlText(tempPath));
    try { fs.chmodSync(tempPath, 0o600); } catch (_) {}
    fs.renameSync(tempPath, finalPath);
    rotateSnapshots(dir, keep);
    log('删前快照 ' + path.basename(finalPath) + '（' + ids.length + ' 条会话）');
    return { ok: true, path: finalPath };
  } catch (error) {
    if (conn) { try { conn.close(); } catch (_) {} }
    conn = null;
    try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
    log('删前快照失败，继续删除: ' + (error && error.message || error));
    return { ok: false, error: String(error && error.message || error) };
  } finally {
    if (conn) { try { conn.close(); } catch (_) {} }
  }
}

module.exports = {
  SNAPSHOT_DIR,
  DEFAULT_KEEP,
  rotateSnapshots,
  snapshotSessionDbBeforeDelete,
};
