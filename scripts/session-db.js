'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const JS_SAFE_INTEGER_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const JS_SAFE_INTEGER_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SESSION_ID_BATCH = 100;
const MAX_SESSION_ID_LENGTH = 200;

// node:sqlite 以只读方式打开一个还没有生成的库时，只会返回一句
// “unable to open database file”。用户看到的却是「会话加载失败」，
// 会误以为会话被删光。这里把「宿主还没生成库」单独标出来，交给上层
// 翻译成空态提示。
const DB_OPEN_FAILURE = /unable to open database file|SQLITE_CANTOPEN|unable to open the database file/i;
// 客户端 checkpoint / 迁移 / 杀软扫描期间，读查询可能拿到 SQLITE_BUSY（busy_timeout
// 用尽）或 SQLITE_IOERR。它们和“打不开”一样属于瞬时读故障，必须走同一套重试与
// 503 语义；否则会退化成 500，前端把已渲染的会话列表换成“加载失败”。
const DB_TRANSIENT_FAILURE = /database is locked|database table is locked|SQLITE_BUSY|disk i\/o error|SQLITE_IOERR/i;
// 损坏不是瞬时错误，重试没有意义；但也不能伪装成“没有会话”或普通 500，
// 仍按“库不可读”提示用户保留列表并走恢复流程。
const DB_CORRUPT_FAILURE = /file is not a database|database disk image is malformed|SQLITE_CORRUPT|SQLITE_NOTADB/i;
const SESSION_DB_MISSING = 'SESSION_DB_MISSING';
const SESSION_DB_UNREADABLE = 'SESSION_DB_UNREADABLE';
// 客户端 checkpoint / 迁移 / 杀软扫描会让库在几百毫秒内读不到。只读查询先
// 重试几次，别把一次瞬时故障直接暴露成“缺少数据库”。
const READ_RETRY_DELAYS_MS = [50, 150, 400];
// 只读连接默认 busy_timeout=0，客户端正在写库时读会立刻 SQLITE_BUSY。
// node:sqlite 是同步驱动，等待期间会阻塞 daemon 事件循环，因此只给较短窗口；
// 必须小于 READ_RETRY_BUDGET_MS，否则单次等待就会吃掉整个重试预算。
const READ_BUSY_TIMEOUT_MS = 750;
// 写路径（run/transaction）必须给同一个锁等待预算：官方客户端占库时，写操作
// 应当等它释放再成功，而不是立刻 SQLITE_BUSY 把整次写入退化成失败。
const WRITE_BUSY_TIMEOUT_MS = 8000;
// 读路径的重试是同步等待（node:sqlite 与 sqlite3 CLI 都是阻塞式），累计等待
// 必须压在一个很短的总预算内；否则一次库故障就会把 daemon 事件循环卡住数秒。
const READ_RETRY_BUDGET_MS = 1000;
// ACL 拒绝（EACCES/EPERM）是确定性失败：库不会自己变得可写，重试只会白等。
const ACL_DENIED_CODES = new Set(['EACCES', 'EPERM']);

function wait(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * stat 失败的 errno 只有 ENOENT/ENOTDIR 才等于“宿主还没生成库”。
 * EACCES/EPERM/EBUSY/EMFILE 等都是“读不到”：当成 missing 会让面板把一次
 * 故障渲染成“没有会话”的空态，真实原因被彻底掩盖。
 */
function classifyStatError(code) {
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
}

function isAclDeniedCode(code) {
  return ACL_DENIED_CODES.has(String(code || ''));
}

/**
 * 写路径还要额外探测目标是否可写：stat 成功但 ACL 拒绝写入时，SQLite 只会给出
 * 笼统的 unable to open database file，无法区分「被占用」和「没权限」。
 * 只有 EACCES/EPERM 才算确定性拒绝，其余 errno（EBUSY/EMFILE 等）仍按瞬时处理。
 */
function probeWriteAccess(dbPath, probe) {
  const target = probe.state === 'missing' ? path.dirname(dbPath) : dbPath;
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return '';
  } catch (error) {
    const code = String(error && error.code || '');
    return isAclDeniedCode(code) ? code : '';
  }
}

/**
 * 库文件此刻的真实状态，并带回 stat 的 errno。
 * file=普通文件、blocked=路径被目录/其它文件占用、missing=确实不存在、
 * unreadable=stat 本身失败但不是“不存在”。
 */
function probeDbPath(dbPath) {
  try {
    return { state: fs.statSync(dbPath).isFile() ? 'file' : 'blocked', errno: '' };
  } catch (error) {
    const code = String(error && error.code || '');
    return { state: classifyStatError(code), errno: code };
  }
}

function dbPathState(dbPath) {
  return probeDbPath(dbPath).state;
}

/** 写操作（run/transaction）允许自建目录：新建用户的库目录可能还没被创建。 */
function ensureDbDirectory(dbPath) {
  try { fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 }); } catch (_) {}
}

/**
 * 把底层 sqlite 错误分成三类：
 * - 库文件不存在 → SESSION_DB_MISSING（面板显示“尚未生成”空态）
 * - 库存在但打不开 → SESSION_DB_UNREADABLE（提示占用/权限）
 * - 其余（SQL 语法、缺表等）保持原文案，不掩盖真实缺陷
 */
function translateDbError(error, dbPath, action, options = {}) {
  const message = String(error && error.message || error || '');
  const corrupt = DB_CORRUPT_FAILURE.test(message);
  if (DB_OPEN_FAILURE.test(message) || corrupt ||
      (options.transientUnreadable === true && DB_TRANSIENT_FAILURE.test(message))) {
    const probe = probeDbPath(dbPath);
    // 写路径的 ACL 拒绝只能靠额外探测发现：stat 本身通常是成功的。
    const aclErrno = options.checkWritable === true ? probeWriteAccess(dbPath, probe) : '';
    if (probe.state === 'missing' && !aclErrno) {
      const missing = new Error(`会话数据库尚未生成 ${dbPath}`);
      missing.code = SESSION_DB_MISSING;
      missing.dbPath = dbPath;
      return missing;
    }
    const detail = probe.state === 'blocked'
      ? '路径被其他文件或目录占用'
      : (probe.state === 'unreadable' || aclErrno)
        ? `无法读取 ${probe.errno || aclErrno || '未知系统错误'}`
        : '文件被其他程序占用或没有读取权限';
    const blocked = new Error(`会话数据库无法打开 ${dbPath} ${detail}`);
    blocked.code = SESSION_DB_UNREADABLE;
    blocked.dbPath = dbPath;
    // ACL 拒绝是确定性失败，不能进多轮同步重试。
    blocked.aclDenied = !!(aclErrno || isAclDeniedCode(probe.errno));
    // 路径被目录/其它文件占用、库文件损坏、ACL 拒绝都是确定性状态，重试只会白等。
    blocked.retryable = !corrupt && probe.state !== 'blocked' && !blocked.aclDenied;
    // 保留 stat 的 errno（EACCES/EPERM/EBUSY 等）与原始错误码，排障时不能丢。
    blocked.errno = probe.errno || aclErrno;
    blocked.causeCode = String(error && error.code || '');
    blocked.causeMessage = message;
    return blocked;
  }
  const failure = new Error(`sqlite ${action}失败: ${message}`);
  // 通用失败同样要保留底层错误码与 sqlite errcode，否则只能靠文案猜原因。
  failure.causeCode = String(error && error.code || '');
  failure.causeMessage = message;
  const errcode = Number(error && error.errcode);
  if (Number.isFinite(errcode)) failure.sqliteErrcode = errcode;
  return failure;
}

function loadNodeSqlite() {
  try {
    return require('node:sqlite');
  } catch (_) {
    return null;
  }
}

function parameterCount(sql) {
  const text = String(sql || '');
  let count = 0;
  let state = 'plain';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'single') {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") state = 'plain';
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') i++;
      else if (ch === '"') state = 'plain';
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') i++;
      else if (ch === '`') state = 'plain';
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') state = 'plain';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { state = 'plain'; i++; }
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
    else if (ch === '-' && next === '-') { state = 'line-comment'; i++; }
    else if (ch === '/' && next === '*') { state = 'block-comment'; i++; }
    else if (ch === '?') count++;
  }
  return count;
}

function assertParameterCount(sql, params) {
  if (!Array.isArray(params)) throw new TypeError('sqlite 参数必须是数组');
  const expected = parameterCount(sql);
  if (expected !== params.length) {
    throw new Error(`sqlite 参数数量不匹配: SQL 需要 ${expected} 个 实际收到 ${params.length} 个`);
  }
}

function assertNoSqliteMetaCommands(sql) {
  const text = String(sql || '');
  let state = 'plain';
  let lineOnlyWhitespace = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\r' || ch === '\n') {
      if (state === 'line-comment') state = 'plain';
      lineOnlyWhitespace = true;
      continue;
    }
    if (state === 'single') {
      if (ch === "'" && next === "'") { lineOnlyWhitespace = false; i++; }
      else if (ch === "'") state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') { lineOnlyWhitespace = false; i++; }
      else if (ch === '"') state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') { lineOnlyWhitespace = false; i++; }
      else if (ch === '`') state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'line-comment') {
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { lineOnlyWhitespace = false; state = 'plain'; i++; }
      else if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (lineOnlyWhitespace && ch === '.') {
      throw new Error('sqlite SQL 不允许 CLI 点命令 (dot command)');
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\ufeff') lineOnlyWhitespace = false;
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
    else if (ch === '-' && next === '-') { state = 'line-comment'; i++; }
    else if (ch === '/' && next === '*') { state = 'block-comment'; i++; }
  }
}

function leadingSqlKeyword(sql) {
  const text = String(sql || '');
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index++;
    if (text[index] === '-' && text[index + 1] === '-') {
      index += 2;
      while (index < text.length && text[index] !== '\r' && text[index] !== '\n') index++;
      continue;
    }
    if (text[index] === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) return '';
      index = end + 2;
      continue;
    }
    break;
  }
  const match = /^[A-Za-z]+/.exec(text.slice(index));
  return match ? match[0].toUpperCase() : '';
}

function assertNoTransactionControl(sql) {
  const keyword = leadingSqlKeyword(sql);
  if (new Set(['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE']).has(keyword)) {
    throw new Error(`sqlite 事务 item 不允许事务控制语句: ${keyword}`);
  }
}

function assertSingleStatement(sql) {
  if (typeof sql !== 'string') throw new TypeError('sqlite 事务 SQL 必须是字符串');
  let state = 'plain';
  let hasContent = false;
  let hasTrailingSemicolon = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === 'single') {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") state = 'plain';
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') i++;
      else if (ch === '"') state = 'plain';
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') i++;
      else if (ch === '`') state = 'plain';
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') state = 'plain';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { state = 'plain'; i++; }
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '-' && next === '-') { state = 'line-comment'; i++; continue; }
    if (ch === '/' && next === '*') { state = 'block-comment'; i++; continue; }
    if (ch === ';') {
      if (hasTrailingSemicolon) throw new Error('sqlite 事务的每个 item 只能包含单条 SQL 语句');
      hasTrailingSemicolon = true;
      continue;
    }
    if (hasTrailingSemicolon) throw new Error('sqlite 事务的每个 item 只能包含单条 SQL 语句');
    hasContent = true;
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
  }
  if (state === 'single' || state === 'double' || state === 'backtick' || state === 'bracket' || state === 'block-comment') {
    throw new Error('sqlite 事务 SQL 包含未闭合的引号 标识符或注释');
  }
  if (!hasContent) throw new Error('sqlite 事务的每个 item 必须包含单条 SQL 语句');
  return { hasTrailingSemicolon };
}

function normalizeParameters(sql, params) {
  assertNoSqliteMetaCommands(sql);
  assertParameterCount(sql, params);
  return params.map((value) => {
    if (value === null) return value;
    if (typeof value === 'string') {
      if (value.includes('\0')) throw new TypeError('sqlite 文本参数不能包含 NUL 字符');
      return value;
    }
    if (typeof value === 'bigint') {
      if (value < JS_SAFE_INTEGER_MIN || value > JS_SAFE_INTEGER_MAX) {
        throw new RangeError('sqlite bigint 参数必须在 JavaScript 安全整数范围内');
      }
      return value;
    }
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new RangeError('sqlite number 整数参数必须在 JavaScript 安全整数范围内');
      }
      return value;
    }
    throw new TypeError(`sqlite 不支持参数类型: ${value === undefined ? 'undefined' : typeof value}`);
  });
}

function normalizeTransactionStatements(statements) {
  if (!Array.isArray(statements) || !statements.length) throw new Error('sqlite 事务至少需要一条语句');
  return statements.map((statement) => {
    if (!statement || typeof statement.sql !== 'string') throw new TypeError('sqlite 事务语句无效');
    const statementInfo = assertSingleStatement(statement.sql);
    assertNoTransactionControl(statement.sql);
    return {
      sql: statement.sql,
      params: normalizeParameters(statement.sql, statement.params || []),
      hasTrailingSemicolon: statementInfo.hasTrailingSemicolon,
    };
  });
}

function normalizeSessionIdBatch(value, options = {}) {
  if (!Array.isArray(value)) throw new TypeError('会话 ID 批次必须是数组');
  // Most batch endpoints keep the defensive cap. Destructive deletion passes
  // maxBatch:null after validating every ID and matching it back to the DB,
  // so large user selections are processed as one logical request.
  const maxBatch = options && options.maxBatch === null ? null : MAX_SESSION_ID_BATCH;
  if (maxBatch !== null && value.length > maxBatch) {
    throw new RangeError(`单次最多接收 ${MAX_SESSION_ID_BATCH} 个会话 ID`);
  }
  const ids = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item) throw new TypeError('会话 ID 必须是非空字符串');
    if (item.length > MAX_SESSION_ID_LENGTH) {
      throw new RangeError(`会话 ID 长度不能超过 ${MAX_SESSION_ID_LENGTH} 个字符`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

function cliLiteral(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('sqlite 数值参数必须是有限数值');
    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'string') throw new TypeError(`sqlite CLI 不支持参数类型: ${typeof value}`);
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;
}

function bindCliSql(sql, params = []) {
  const values = normalizeParameters(sql, params);
  const text = String(sql || '');
  let output = '';
  let index = 0;
  let state = 'plain';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    output += ch;
    if (state === 'single') {
      if (ch === "'" && next === "'") { output += next; i++; }
      else if (ch === "'") state = 'plain';
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') { output += next; i++; }
      else if (ch === '"') state = 'plain';
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') { output += next; i++; }
      else if (ch === '`') state = 'plain';
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') state = 'plain';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { output += next; i++; state = 'plain'; }
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
    else if (ch === '-' && next === '-') { output += next; i++; state = 'line-comment'; }
    else if (ch === '/' && next === '*') { output += next; i++; state = 'block-comment'; }
    else if (ch === '?') {
      output = output.slice(0, -1) + cliLiteral(values[index++]);
    }
  }
  return output;
}

function runCli(command, args, input) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      reject(new Error(`sqlite3 CLI 不可用: ${error.message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdinError = null;
    let settled = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.once('error', (error) => {
      settle(new Error(`sqlite3 CLI 不可用: ${error.message}`));
    });
    child.stdin.once('error', (error) => {
      stdinError = error;
    });
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail = String(stderr || stdout).trim().slice(0, 500);
        if (/(?:unknown|unrecognized|bad) option.*json|unknown command.*json/i.test(detail)) {
          settle(new Error('sqlite3 CLI 不支持 -json 无法安全解析结构化结果'));
          return;
        }
        settle(new Error(`sqlite3 CLI 执行失败(${code}): ${detail || (stdinError && stdinError.message) || '未知错误'}`));
        return;
      }
      if (stdinError) {
        settle(new Error(`sqlite3 CLI stdin 写入失败: ${stdinError.message}`));
        return;
      }
      settle(null, stdout);
    });
    try {
      child.stdin.end(String(input || ''), 'utf8');
    } catch (error) {
      try { child.kill(); } catch (_) {}
      settle(new Error(`sqlite3 CLI stdin 写入失败: ${error.message}`));
    }
  });
}

// ---- 只读连接复用 ----
//
// 会话列表一次请求要跑多条只读查询，每次都 new DatabaseSync 等于反复打开文件、
// 重新解析 schema，客户端占库时还更容易撞上打不开。这里按「解析后的真实 dbPath」
// 缓存只读连接。三条硬约束：
//   1. 不缓存任何预编译语句：官方客户端升级会新增列，只有重新 prepare 才能让
//      schema cookie 生效；缓存语句会让新增列永远读不到。
//   2. 不引入长事务 / WAL 快照复用：每条查询仍是独立的隐式读事务，外部进程写入
//      并提交后，复用连接的下一次查询必须能读到新数据。
//   3. 库文件被整体替换（恢复备份、回滚 undo、用户直接换文件）时必须调用
//      invalidateReadCache()，否则旧连接会一直返回替换前的数据。
//
// 只在「长期存活的宿主会话库」上启用复用：dbPath 传函数表示该路径在运行期会被
// 重新解析（daemon 的 SESSION_DB），这是唯一需要复用的场景。固定字符串路径多为
// 一次性的导入库/辅助库（如第三方客户端库），长期持有句柄会锁住用户自己的文件
// ——Windows 上连临时目录都删不掉。需要时可以用 cacheReadConnections 显式覆盖。
const READ_CONNECTION_CACHE = new Map();
// 上限只防句柄泄漏：路径在运行期可能变化（用户迁移数据目录），旧连接要及时淘汰。
const READ_CONNECTION_CACHE_LIMIT = 8;

function normalizeReadCacheKey(dbPath) {
  const raw = String(dbPath || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function closeReadConnection(conn) {
  if (!conn) return;
  try { conn.close(); } catch (_) {}
}

function dropReadConnection(key) {
  if (!key) return false;
  const conn = READ_CONNECTION_CACHE.get(key);
  if (!conn) return false;
  READ_CONNECTION_CACHE.delete(key);
  closeReadConnection(conn);
  return true;
}

/**
 * 失效只读连接缓存。
 * 恢复备份/回滚覆盖主库之后必须调用，否则复用连接仍会读到替换前的数据。
 * @param {string} [dbPath] 不传（或空串）时清空全部缓存；传入时只失效该路径。
 * @returns {number} 实际关闭的连接数。
 */
function invalidateReadCache(dbPath) {
  if (dbPath === undefined || dbPath === null || !String(dbPath).trim()) {
    const keys = Array.from(READ_CONNECTION_CACHE.keys());
    for (const key of keys) dropReadConnection(key);
    return keys.length;
  }
  return dropReadConnection(normalizeReadCacheKey(dbPath)) ? 1 : 0;
}

function acquireReadConnection(sqliteModule, dbPath) {
  const key = normalizeReadCacheKey(dbPath);
  const cached = key ? READ_CONNECTION_CACHE.get(key) : null;
  if (cached) {
    // 库被删除/路径被占用时不能继续复用旧连接，否则「缺库空态」会被旧数据掩盖。
    if (probeDbPath(dbPath).state === 'file') {
      // 刷新插入顺序，让上限淘汰的是最久未用的连接。
      READ_CONNECTION_CACHE.delete(key);
      READ_CONNECTION_CACHE.set(key, cached);
      return { conn: cached, key, reused: true };
    }
    dropReadConnection(key);
  }
  const conn = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
  try { conn.exec(`PRAGMA busy_timeout = ${READ_BUSY_TIMEOUT_MS}`); } catch (_) {}
  if (key) {
    READ_CONNECTION_CACHE.set(key, conn);
    while (READ_CONNECTION_CACHE.size > READ_CONNECTION_CACHE_LIMIT) {
      const oldest = READ_CONNECTION_CACHE.keys().next();
      if (oldest.done) break;
      dropReadConnection(oldest.value);
    }
  }
  return { conn, key, reused: false };
}

function createSessionDb(options = {}) {
  // dbPath 既支持固定字符串，也支持函数：宿主数据目录可能在运行期间被迁移，
  // daemon 需要在每次查询时取最新路径，而不是永远绑定启动时的值。
  const dbPathOption = options.dbPath;
  const resolveDbPath = typeof dbPathOption === 'function'
    ? () => String(dbPathOption() || '')
    : () => String(dbPathOption || '');
  if (!resolveDbPath()) throw new Error('缺少 sqlite 数据库路径');
  const sqliteModule = options.disableNodeSqlite
    ? null
    : (Object.prototype.hasOwnProperty.call(options, 'nodeSqlite') ? options.nodeSqlite : loadNodeSqlite());
  const sqliteCommand = options.sqliteCommand || process.env.WORKDADDY_SQLITE3 || 'sqlite3';
  // CLI 执行的唯一入口：默认走 runCli，测试可注入假 CLI，避免依赖本机是否装了 sqlite3。
  const runCommand = typeof options.cliRunner === 'function' ? options.cliRunner : runCli;
  const readRetryDelays = Array.isArray(options.readRetryDelaysMs) ? options.readRetryDelaysMs : READ_RETRY_DELAYS_MS;
  // 只读连接复用：显式 cacheReadConnections 优先，否则只在 dbPath 是函数
  // （长期存活、路径运行期可变的宿主会话库）时启用。
  const cacheReadConnections = options.cacheReadConnections === undefined || options.cacheReadConnections === null
    ? typeof dbPathOption === 'function'
    : options.cacheReadConnections === true;

  if (sqliteModule && typeof sqliteModule.DatabaseSync === 'function') {
    return {
      backend: 'node:sqlite',
      async all(sql, params = []) {
        const values = normalizeParameters(sql, params);
        const collect = (conn) => conn.prepare(sql).all(...values)
          .map((row) => Object.fromEntries(Object.entries(row)));
        // 同步等待总预算：整次查询的累计阻塞时间不能超过 READ_RETRY_BUDGET_MS。
        const startedAt = Date.now();
        for (let attempt = 0; ; attempt += 1) {
          // 每次重试都重新解析路径：宿主数据目录可能在查询之间被迁移。
          const dbPath = resolveDbPath();
          let failure = null;
          try {
            if (!cacheReadConnections) {
              // 不复用的库：每次查询单独开一个只读连接，读完立刻关闭，
              // 不把用户的一次性库文件长期锁在进程里。
              const conn = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
              try {
                try { conn.exec(`PRAGMA busy_timeout = ${READ_BUSY_TIMEOUT_MS}`); } catch (_) {}
                return collect(conn);
              } finally {
                closeReadConnection(conn);
              }
            }
            const opened = acquireReadConnection(sqliteModule, dbPath);
            try {
              return collect(opened.conn);
            } catch (error) {
              // 复用的连接可能已经被关闭，或库文件已被整体替换：关闭并从缓存删除，
              // 重建一次后把结果直接返回给调用方。
              dropReadConnection(opened.key);
              if (!opened.reused) throw error;
              const rebuilt = acquireReadConnection(sqliteModule, dbPath);
              try {
                return collect(rebuilt.conn);
              } catch (retryError) {
                dropReadConnection(rebuilt.key);
                throw retryError;
              }
            }
          } catch (error) {
            failure = error;
          }
          const translated = translateDbError(failure, dbPath, '查询', { transientUnreadable: true });
          // 库存在、只是这一瞬间打不开（客户端 checkpoint / 迁移）才重试；
          // 真·缺库/路径被占用/库损坏/ACL 拒绝要立刻返回，不能让面板每次轮询都白等。
          const delay = readRetryDelays[attempt];
          const remaining = READ_RETRY_BUDGET_MS - (Date.now() - startedAt);
          if (translated.code !== SESSION_DB_UNREADABLE || translated.retryable === false ||
              attempt >= readRetryDelays.length || delay > remaining) {
            throw translated;
          }
          await wait(delay);
        }
      },
      async run(sql, params = []) {
        const dbPath = resolveDbPath();
        const values = normalizeParameters(sql, params);
        ensureDbDirectory(dbPath);
        let db;
        try {
          db = new sqliteModule.DatabaseSync(dbPath);
          // 与 transaction 使用同一个锁等待预算：官方客户端占库时，写在预算内
          // 等它释放再成功，而不是立刻抛 SQLITE_BUSY 退化成写入失败。
          db.exec(`PRAGMA busy_timeout = ${WRITE_BUSY_TIMEOUT_MS}`);
          const result = db.prepare(sql).run(...values);
          return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
        } catch (error) {
          throw translateDbError(error, dbPath, '写入', { checkWritable: true });
        } finally {
          if (db) { try { db.close(); } catch (_) {} }
        }
      },
      async transaction(statements) {
        const dbPath = resolveDbPath();
        const preparedStatements = normalizeTransactionStatements(statements);
        ensureDbDirectory(dbPath);
        let db;
        try {
          db = new sqliteModule.DatabaseSync(dbPath);
          // 官方客户端可能正在写库；默认 busy_timeout=0 会让 BEGIN IMMEDIATE 立刻
          // 抛 SQLITE_BUSY，把整组写入退化成随机失败。
          db.exec(`PRAGMA busy_timeout = ${WRITE_BUSY_TIMEOUT_MS}`);
          db.exec('BEGIN IMMEDIATE');
          const results = preparedStatements.map((statement) => {
            const result = db.prepare(statement.sql).run(...statement.params);
            return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
          });
          db.exec('COMMIT');
          return results;
        } catch (error) {
          if (db) { try { db.exec('ROLLBACK'); } catch (_) {} }
          throw translateDbError(error, dbPath, '事务', { checkWritable: true });
        } finally {
          if (db) { try { db.close(); } catch (_) {} }
        }
      },
    };
  }

  return {
    backend: 'sqlite3-cli',
    async all(sql, params = []) {
      const compiled = bindCliSql(sql, params);
      const startedAt = Date.now();
      for (let attempt = 0; ; attempt += 1) {
        const dbPath = resolveDbPath();
        let stdout = '';
        try {
          // CLI 回退同样要给锁等待窗口；否则客户端写库时读查询会立刻 SQLITE_BUSY。
          stdout = await runCommand(sqliteCommand, ['-readonly', '-json', dbPath], `.timeout ${READ_BUSY_TIMEOUT_MS}\n${compiled}\n`);
        } catch (error) {
          // 回退实现必须和 node:sqlite 一样把「库被锁」映射成不可读（而不是 500），
          // 并复用同一套重试次数与同步等待总预算。
          const translated = translateDbError(error, dbPath, '查询', { transientUnreadable: true });
          const delay = readRetryDelays[attempt];
          const remaining = READ_RETRY_BUDGET_MS - (Date.now() - startedAt);
          if (translated.code !== SESSION_DB_UNREADABLE || translated.retryable === false ||
              attempt >= readRetryDelays.length || delay > remaining) {
            throw translated;
          }
          await wait(delay);
          continue;
        }
        if (!stdout.trim()) return [];
        try {
          const rows = JSON.parse(stdout);
          if (!Array.isArray(rows)) throw new Error('结果不是数组');
          return rows;
        } catch (error) {
          throw new Error(`sqlite3 CLI 不支持可靠的 -json 结构化输出: ${error.message}`);
        }
      }
    },
    async run(sql, params = []) {
      const dbPath = resolveDbPath();
      const compiled = bindCliSql(sql, params);
      ensureDbDirectory(dbPath);
      try {
        // 与 node:sqlite 写路径保持同一个锁等待预算。
        await runCommand(sqliteCommand, [dbPath], `.timeout ${WRITE_BUSY_TIMEOUT_MS}\n${compiled}\n`);
      } catch (error) {
        throw translateDbError(error, dbPath, '写入', { checkWritable: true });
      }
      return { changes: null, lastInsertRowid: null };
    },
    async transaction(statements) {
      const dbPath = resolveDbPath();
      const preparedStatements = normalizeTransactionStatements(statements);
      ensureDbDirectory(dbPath);
      const sql = preparedStatements.map((statement) => {
        const compiled = bindCliSql(statement.sql, statement.params);
        return statement.hasTrailingSemicolon ? compiled : compiled + '\n;';
      }).join('\n');
      try {
        await runCommand(sqliteCommand, ['-bail', dbPath], `.timeout ${WRITE_BUSY_TIMEOUT_MS}\nBEGIN IMMEDIATE;\n${sql}\nCOMMIT;\n`);
      } catch (error) {
        throw translateDbError(error, dbPath, '事务', { checkWritable: true });
      }
      return preparedStatements.map(() => ({ changes: null, lastInsertRowid: null }));
    },
  };
}

module.exports = {
  bindCliSql,
  classifyStatError,
  createSessionDb,
  invalidateReadCache,
  normalizeSessionIdBatch,
  parameterCount,
  dbPathState,
  probeDbPath,
  translateDbError,
  SESSION_DB_MISSING,
  SESSION_DB_UNREADABLE,
};
