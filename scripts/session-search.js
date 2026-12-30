'use strict';

// Local, cross-account session search. The index is a private SQLite database
// (never the official session DB); transcript text is read locally only.
// All failures degrade to empty results so the daemon can keep serving.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { buildTranscriptFileIndex } = require('./transcript-file-index.js');
const { validSessionId } = require('./session-id.js');

const SCHEMA_VERSION = '1';
const BODY_MAX_CHARS = 1000000;
const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
const INDEX_BATCH_SIZE = 8;
const REINDEX_LOAD_TIMEOUT_MS = 30000;
const DB_SOFT_MAX_BYTES = 512 * 1024 * 1024;
const DEBOUNCE_MS = 500;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MIN_FTS_QUERY_CHARS = 3;

const TEXT_KEYS = new Set(['text', 'content', 'markdown']);
// Tool payloads and attachment binaries can be very large and are not
// conversation text; skip those subtrees entirely.
const SKIP_KEYS = new Set([
  'tool', 'tools', 'tool_use', 'toolUse', 'tool_result', 'toolResult',
  'tool_results', 'toolResults', 'toolUseResult', 'toolCalls', 'tool_calls',
  'toolCall', 'tool_call', 'function', 'input', 'arguments',
  'attachments', 'attachment', 'images', 'image', 'base64', 'blob', 'binary',
  'bytes', 'fileData', 'file_data', 'result', 'results',
]);

function loadNodeSqlite() {
  try {
    return require('node:sqlite');
  } catch (_) {
    return null;
  }
}

function sanitizeErrorMessage(error) {
  const text = String(error && error.message ? error.message : error || 'unknown error');
  return text.replace(/(?:[A-Za-z]:)?[\\/][^\s'",;)]+/g, '<path>').slice(0, 240);
}

// SQLite text bindings must not contain NUL characters.
function cleanText(value) {
  return value == null ? null : String(value).replace(/\0/g, '');
}

function normalizeTimestamp(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  // Official timestamps are milliseconds; tolerate second-precision values.
  return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
}

function ftsPhrase(query) {
  // A quoted phrase avoids FTS5 operator injection from user input.
  return '"' + query.replace(/"/g, '""') + '"';
}

function likePattern(query) {
  return '%' + query.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

function composeTitleSnippet(row) {
  const title = row.customTitle || row.title || '';
  const cwd = row.cwd || '';
  if (title && cwd) return title + ' — ' + cwd;
  return title || cwd;
}

// Extract only conversational strings from a transcript record. Tool arguments,
// tool results and binary payloads are skipped by key.
function extractRecordText(record, out, state, depth) {
  if (state.total >= BODY_MAX_CHARS || depth > 20) return;
  if (!record || typeof record !== 'object') return;
  if (Array.isArray(record)) {
    for (const item of record) {
      if (state.total >= BODY_MAX_CHARS) return;
      extractRecordText(item, out, state, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(record)) {
    if (state.total >= BODY_MAX_CHARS) return;
    if (SKIP_KEYS.has(key)) continue;
    const value = record[key];
    if (TEXT_KEYS.has(key)) collectText(value, out, state, depth + 1);
    else extractRecordText(value, out, state, depth + 1);
  }
}

function collectText(value, out, state, depth) {
  if (state.total >= BODY_MAX_CHARS || depth > 20) return;
  if (typeof value === 'string') {
    if (!value) return;
    const remaining = BODY_MAX_CHARS - state.total;
    if (remaining <= 0) return;
    const text = value.length > remaining ? value.slice(0, remaining) : value;
    out.push(text);
    state.total += text.length + 1;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (state.total >= BODY_MAX_CHARS) return;
      collectText(item, out, state, depth + 1);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (state.total >= BODY_MAX_CHARS) break;
    if (SKIP_KEYS.has(key)) continue;
    if (TEXT_KEYS.has(key)) collectText(value[key], out, state, depth + 1);
  }
}

// 单个 .json 文件（CodeDaddy 旧历史树的 index.json / messages/*.json）是一整份
// JSON 文档，不是 JSONL；整份解析失败时退回逐行解析，避免一处格式差异丢正文。
async function readJsonDocument(file, chunks, state) {
  let text;
  try { text = await fs.promises.readFile(file, 'utf8'); } catch (_) { return false; }
  if (!text.trim()) return true;
  try {
    extractRecordText(JSON.parse(text), chunks, state, 0);
    return true;
  } catch (_) { return false; }
}

async function readTranscriptBody(file, sharedState) {
  const state = sharedState || { total: 0 };
  const chunks = [];
  if (/\.json$/i.test(String(file))) {
    if (await readJsonDocument(file, chunks, state)) return chunks.join('\n');
  }
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (state.total >= BODY_MAX_CHARS) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record;
      try { record = JSON.parse(trimmed); }
      catch (_) { continue; } // Partially written or corrupt line: skip it.
      extractRecordText(record, chunks, state, 0);
    }
  } finally {
    try { rl.close(); } catch (_) {}
    try { stream.destroy(); } catch (_) {}
  }
  return chunks.join('\n');
}

function createSessionSearch(options = {}) {
  const dbPath = options.dbPath ? String(options.dbPath) : '';
  const dataRoot = options.dataRoot ? path.resolve(String(options.dataRoot)) : '';
  const listSessions = typeof options.listSessions === 'function' ? options.listSessions : null;
  // 可选的正文定位注入：默认实现只认 <dataRoot>/projects/<项目>/<id>.jsonl。
  // 宿主把正文放在别处（CodeDaddy 的 per-account 历史树）时由 daemon 注入解析器，
  // 产品差异不进本文件。不传时行为与之前逐字一致。
  //   resolveTranscriptDirs()          -> 目录列表（替换默认的 projects 目录）
  //   resolveTranscriptFiles(sessionId)-> 额外候选正文文件（与默认结果合并）
  const resolveTranscriptDirs = typeof options.resolveTranscriptDirs === 'function'
    ? options.resolveTranscriptDirs : null;
  const resolveTranscriptFiles = typeof options.resolveTranscriptFiles === 'function'
    ? options.resolveTranscriptFiles : null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const dbMaxBytes = Number.isFinite(Number(options.dbMaxBytes)) && Number(options.dbMaxBytes) > 0
    ? Number(options.dbMaxBytes) : DB_SOFT_MAX_BYTES;
  const sqliteModule = Object.prototype.hasOwnProperty.call(options, 'nodeSqlite')
    ? options.nodeSqlite
    : loadNodeSqlite();

  let db = null;
  let initialized = false;
  let ftsEnabled = false;
  let state = 'idle';
  let ftsBroken = false;
  let closed = false;
  let started = false;
  let startPromise = null;
  let startToken = null;
  let reindexPromise = null;
  let reindexToken = null;
  // 失效计数：invalidate 之后，首次扫描、校正和增量索引都必须立刻停手，
  // 不能把失效前的会话列表、正文或账号标签写回索引。
  let invalidationSerial = 0;
  // invalidate 清库失败时置位：后续搜索/重建必须先补清一次，绝不能把旧文档当成有效结果。
  let pendingClear = false;
  let totalSessions = 0;
  let updatedAt = null;
  let bodyLimitedLogged = false;
  const sessionCache = new Map();
  const pendingTimers = new Map();
  // 删除墓碑：删除期间可能已有一次增量索引在读取文件，读完后不能把已删除
  // 的会话重新写回索引。force=true 供测试/显式重建绕过。
  const removedIds = new Set();

  function safeLog(message) {
    try { log('[session-search] ' + message); } catch (_) {}
  }

  function fail(message, error) {
    safeLog(message + ': ' + sanitizeErrorMessage(error));
  }

  function databaseBytes() {
    if (!dbPath || dbPath === ':memory:') return 0;
    try { return fs.statSync(dbPath).size; } catch (_) { return 0; }
  }

  function schemaSql() {
    return [
      'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)',
      'CREATE TABLE IF NOT EXISTS docs (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'session_id TEXT UNIQUE, uid TEXT, title TEXT, custom_title TEXT, cwd TEXT, ' +
        'updated_at INTEGER, indexed_at INTEGER, source_mtime INTEGER, source_size INTEGER, doc_chars INTEGER)',
      'CREATE INDEX IF NOT EXISTS docs_uid ON docs(uid)',
      'CREATE INDEX IF NOT EXISTS docs_updated_at ON docs(updated_at)',
      "INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '" + SCHEMA_VERSION + "')",
    ].join(';\n') + ';';
  }

  function enableFts() {
    try {
      db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(title, body, tokenize='trigram')");
      ftsEnabled = true;
      ftsBroken = false;
    } catch (error) {
      ftsEnabled = false;
      fail('FTS5 不可用 回退 LIKE', error);
    }
  }

  function openDatabase() {
    if (!dbPath) throw new Error('缺少索引数据库路径');
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = new sqliteModule.DatabaseSync(dbPath);
    database.exec(schemaSql());
    // The index stores local conversation text; keep it owner-only on POSIX.
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
    return database;
  }

  function removeSidecarFiles() {
    for (const suffix of ['-wal', '-shm']) {
      try { fs.rmSync(dbPath + suffix, { force: true }); } catch (_) {}
    }
  }

  function rebuildDatabase() {
    const backup = dbPath + '.corrupt-' + Date.now();
    let renamed = false;
    try { fs.renameSync(dbPath, backup); renamed = true; }
    catch (_) { try { fs.rmSync(dbPath, { force: true }); } catch (_) {} }
    removeSidecarFiles();
    const database = new sqliteModule.DatabaseSync(dbPath);
    database.exec(schemaSql());
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
    if (renamed) safeLog('索引库损坏 已重建');
    return database;
  }

  async function initialize() {
    if (closed) return status();
    if (initialized) return status();
    if (!sqliteModule || typeof sqliteModule.DatabaseSync !== 'function') {
      state = 'degraded';
      initialized = true;
      safeLog('node:sqlite 不可用 跨账号检索已降级');
      return status();
    }
    try {
      db = openDatabase();
      ftsEnabled = false;
      enableFts();
      initialized = true;
      // start() marks the instance as building before it awaits initialization;
      // do not let the successful open hide an in-progress background scan.
      if (state !== 'building') state = 'ready';
      try {
        const row = db.prepare("SELECT value FROM meta WHERE key = 'updated_at'").get();
        updatedAt = row && row.value ? Number(row.value) || null : null;
      } catch (_) { updatedAt = null; }
    } catch (error) {
      fail('索引库初始化失败 尝试重建', error);
      try {
        if (db) { try { db.close(); } catch (_) {} }
        db = null;
        db = rebuildDatabase();
        ftsEnabled = false;
        enableFts();
        initialized = true;
        if (state !== 'building') state = 'ready';
      } catch (rebuildError) {
        fail('索引库重建失败 已降级', rebuildError);
        if (db) { try { db.close(); } catch (_) {} }
        db = null;
        initialized = true;
        state = 'degraded';
      }
    }
    return status();
  }

  function docCount() {
    if (!db) return 0;
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM docs').get();
      return Number(row && row.n) || 0;
    } catch (error) {
      fail('统计索引数量失败', error);
      return 0;
    }
  }

  function docSessionIds() {
    if (!db) return [];
    try {
      return db.prepare('SELECT session_id FROM docs').all()
        .map((row) => String(row.session_id));
    } catch (error) {
      fail('读取索引会话列表失败', error);
      return [];
    }
  }

  function status() {
    return {
      state,
      started: !!started,
      indexed: docCount(),
      total: Math.max(totalSessions, 0),
      ftsEnabled: !!ftsEnabled,
      updatedAt,
    };
  }

  async function loadSessions() {
    if (!listSessions) return [];
    try {
      const value = await Promise.resolve(listSessions());
      return Array.isArray(value) ? value : [];
    } catch (error) {
      fail('读取会话列表失败', error);
      // null 表示读取失败；空数组才表示确实没有会话。调用方必须区分，
      // 否则一次数据库/身份校验异常会被误当成“全部会话已删除”。
      return null;
    }
  }

  function cacheSessions(sessions) {
    sessionCache.clear();
    for (const session of sessions) {
      if (!session || typeof session !== 'object') continue;
      if (!validSessionId(session.id)) continue;
      sessionCache.set(session.id, session);
    }
  }

  // 本地读取不应无限挂起；超时后释放 reindexPromise，避免后续校正永远复用卡死任务。
  function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + '超时')), ms);
      if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function normalizeSession(session) {
    return {
      id: session.id,
      uid: session.user_id == null ? null : String(session.user_id),
      title: session.title == null ? null : String(session.title),
      customTitle: session.custom_title == null ? null : String(session.custom_title),
      cwd: session.cwd == null ? null : String(session.cwd),
      updatedAt: normalizeTimestamp(session.updated_at != null ? session.updated_at : session.last_activity_at),
    };
  }

  async function projectDirectories() {
    if (resolveTranscriptDirs) {
      let value;
      try { value = await resolveTranscriptDirs(); }
      catch (error) { fail('解析会话正文目录失败', error); return []; }
      return (Array.isArray(value) ? value : [])
        .filter((dir) => typeof dir === 'string' && dir)
        .map((dir) => path.resolve(dir));
    }
    if (!dataRoot) return [];
    let entries;
    try { entries = await fs.promises.readdir(path.join(dataRoot, 'projects'), { withFileTypes: true }); }
    catch (error) {
      if (error && error.code !== 'ENOENT') fail('读取项目目录失败', error);
      return [];
    }
    const dirs = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      dirs.push(path.join(dataRoot, 'projects', entry.name));
    }
    return dirs;
  }

  async function locateTranscript(sessionId, projectDirs, transcriptIndex) {
    if (!validSessionId(sessionId)) return null;
    const indexed = transcriptIndex && transcriptIndex.get(sessionId);
    const dirs = indexed ? indexed.map(file => path.dirname(file)) : projectDirs || await projectDirectories();
    for (const dir of dirs) {
      const file = path.join(dir, sessionId + '.jsonl');
      try {
        const info = await fs.promises.lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        return { file, stat: info };
      } catch (_) { /* not in this project directory */ }
    }
    return null;
  }

  function acceptTranscriptFile(list, seen, file, stat) {
    const target = path.resolve(String(file));
    if (seen.has(target)) return;
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return;
    seen.add(target);
    list.push({ file: target, stat });
  }

  // 一条会话可能有多份正文（默认 projects 落点 + 注入解析器给出的历史树文件）。
  // 没有注入时这里只会返回 0 或 1 个文件，行为与只扫 projects 完全一致。
  async function transcriptCandidates(sessionId, projectDirs, transcriptIndex) {
    const files = [];
    const seen = new Set();
    if (!validSessionId(sessionId)) return files;
    const located = await locateTranscript(sessionId, projectDirs, transcriptIndex);
    if (located) acceptTranscriptFile(files, seen, located.file, located.stat);
    if (!resolveTranscriptFiles) return files;
    let extra;
    try { extra = await resolveTranscriptFiles(sessionId); }
    catch (error) { fail('解析会话正文文件失败', error); return files; }
    for (const item of Array.isArray(extra) ? extra : []) {
      const file = typeof item === 'string' ? item : item && item.file;
      if (typeof file !== 'string' || !file) continue;
      let stat = item && typeof item === 'object' ? item.stat : null;
      if (!stat) {
        try { stat = await fs.promises.lstat(file); } catch (_) { continue; }
      }
      acceptTranscriptFile(files, seen, file, stat);
    }
    return files;
  }

  function existingSource(sessionId) {
    if (!db) return null;
    try {
      return db.prepare(
        'SELECT source_mtime, source_size, uid, title, custom_title, cwd FROM docs WHERE session_id = ?'
      ).get(sessionId) || null;
    } catch (error) {
      fail('读取索引状态失败', error);
      return null;
    }
  }

  function writeDoc(doc) {
    if (!db) return false;
    const now = Date.now();
    const title = cleanText(doc.title);
    const customTitle = cleanText(doc.customTitle);
    const cwd = cleanText(doc.cwd);
    const uid = cleanText(doc.uid);
    const body = cleanText(doc.body) || '';
    const ftsTitle = [title, customTitle, cwd].filter(Boolean).join('\n');
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT id FROM docs WHERE session_id = ?').get(doc.id);
      let docId;
      if (existing) {
        docId = Number(existing.id);
        db.prepare(
          'UPDATE docs SET uid = ?, title = ?, custom_title = ?, cwd = ?, updated_at = ?, ' +
          'indexed_at = ?, source_mtime = ?, source_size = ?, doc_chars = ? WHERE id = ?'
        ).run(uid, title, customTitle, cwd, doc.updatedAt, now,
          doc.sourceMtime, doc.sourceSize, body.length, docId);
      } else {
        const result = db.prepare(
          'INSERT INTO docs(session_id, uid, title, custom_title, cwd, updated_at, indexed_at, source_mtime, source_size, doc_chars) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(doc.id, uid, title, customTitle, cwd, doc.updatedAt, now,
          doc.sourceMtime, doc.sourceSize, body.length);
        docId = Number(result.lastInsertRowid);
      }
      if (ftsEnabled) {
        try {
          db.prepare('DELETE FROM docs_fts WHERE rowid = ?').run(docId);
          db.prepare('INSERT INTO docs_fts(rowid, title, body) VALUES (?, ?, ?)')
            .run(docId, ftsTitle, body);
        } catch (error) {
          // A damaged FTS table must not block metadata updates. Disable FTS
          // for this process and let searches fall back to LIKE.
          ftsEnabled = false;
          ftsBroken = true;
          fail('FTS 写入失败 回退 LIKE', error);
          try { db.prepare('DELETE FROM docs_fts WHERE rowid = ?').run(docId); } catch (_) {}
        }
      }
      db.exec('COMMIT');
      return true;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      fail('写入索引失败', error);
      return false;
    }
  }

  async function indexSessionNow(sessionId, indexOptions = {}) {
    const serial = Number.isInteger(indexOptions.invalidationSerial)
      ? indexOptions.invalidationSerial
      : invalidationSerial;
    const invalidated = () => closed || serial !== invalidationSerial;
    await initialize();
    if (invalidated()) return { indexed: false, reason: 'invalidated' };
    if (!db) return { indexed: false, reason: 'unavailable' };
    if (!ensureIndexCleared()) return { indexed: false, reason: 'clear-failed' };
    if (!validSessionId(sessionId)) return { indexed: false, reason: 'invalid-id' };
    // force 表示显式重建，可覆盖删除墓碑；普通增量索引仍必须尊重删除。
    if (indexOptions.force) removedIds.delete(sessionId);

    let session = sessionCache.get(sessionId) || null;
    let sessionsLoaded = false;
    // 遇到墓碑先确认会话是否真实存在：会话恢复后必须清除墓碑并正常索引，
    // 不能因为旧墓碑一直跳过它。
    if (!indexOptions.force && removedIds.has(sessionId)) {
      const sessions = await loadSessions();
      if (invalidated()) return { indexed: false, reason: 'invalidated' };
      if (!sessions) return { indexed: false, reason: 'list-unavailable' };
      cacheSessions(sessions);
      totalSessions = sessions.length;
      sessionsLoaded = true;
      session = sessionCache.get(sessionId) || null;
      if (!session) return { indexed: false, reason: 'removed' };
      removedIds.delete(sessionId);
    }
    // 标题、账号归属、工作区都可能在没有改动消息文件的情况下变化。
    // 增量索引必须重新读取会话元数据，否则会一直使用首次缓存里的旧标题/旧账号。
    if (!session || (indexOptions.refreshMetadata !== false && !sessionsLoaded)) {
      const sessions = await loadSessions();
      if (invalidated()) return { indexed: false, reason: 'invalidated' };
      if (!sessions) return { indexed: false, reason: 'list-unavailable' };
      cacheSessions(sessions);
      totalSessions = sessions.length;
      session = sessionCache.get(sessionId) || null;
    }
    if (!session) return { indexed: false, reason: 'missing-session' };

    const meta = normalizeSession(session);
    const projectDirs = indexOptions.projectDirs || await projectDirectories();
    if (invalidated()) return { indexed: false, reason: 'invalidated' };
    const transcripts = await transcriptCandidates(sessionId, projectDirs, indexOptions.transcriptIndex);
    if (invalidated()) return { indexed: false, reason: 'invalidated' };
    const transcriptBytes = transcripts.reduce((sum, entry) => sum + (Number(entry.stat.size) || 0), 0);

    // 单文件（默认 projects 落点）时与旧口径完全一致：取该文件的 mtime / size。
    const sourceMtime = transcripts.length
      ? Math.round(transcripts.reduce((latest, entry) => Math.max(latest, Number(entry.stat.mtimeMs) || 0), 0))
      : null;
    const sourceSize = transcripts.length ? transcriptBytes : null;

    if (!indexOptions.force) {
      const known = existingSource(sessionId);
      // Rename/migrate changes session metadata without touching the transcript.
      const metadataSame = !!known &&
        String(known.uid == null ? '' : known.uid) === String(meta.uid == null ? '' : meta.uid) &&
        String(known.title == null ? '' : known.title) === String(meta.title == null ? '' : meta.title) &&
        String(known.custom_title == null ? '' : known.custom_title) === String(meta.customTitle == null ? '' : meta.customTitle) &&
        String(known.cwd == null ? '' : known.cwd) === String(meta.cwd == null ? '' : meta.cwd);
      if (known && metadataSame && known.source_mtime != null && sourceMtime != null &&
          Number(known.source_mtime) === sourceMtime && Number(known.source_size) === sourceSize) {
        return { indexed: false, reason: 'unchanged' };
      }
      if (known && metadataSame && sourceMtime == null && known.source_mtime == null) {
        return { indexed: false, reason: 'unchanged' };
      }
    }

    let body = '';
    const dbBytes = databaseBytes();
    const bodyAllowed = transcripts.length > 0 && transcriptBytes <= TRANSCRIPT_MAX_BYTES && dbBytes <= dbMaxBytes;
    if (transcripts.length && !bodyAllowed && dbBytes > dbMaxBytes && !bodyLimitedLogged) {
      bodyLimitedLogged = true;
      safeLog('索引库达到软上限 后续只索引标题 工作区');
    }
    if (bodyAllowed) {
      // 多份正文共享一个字符预算，避免同一会话的旧树文件把预算吃满。
      const state = { total: 0 };
      const parts = [];
      for (const entry of transcripts) {
        if (state.total >= BODY_MAX_CHARS) break;
        try {
          const text = await readTranscriptBody(entry.file, state);
          if (text) parts.push(text);
        } catch (error) { fail('读取会话消息失败', error); }
      }
      body = parts.join('\n');
    }

    // 读文件期间可能刚发生删除或索引失效；写入前再检查一次，避免把旧正文写回。
    if (invalidated()) return { indexed: false, reason: 'invalidated' };
    if (!indexOptions.force && removedIds.has(sessionId)) return { indexed: false, reason: 'removed' };
    const ok = writeDoc({
      id: sessionId,
      uid: meta.uid,
      title: meta.title,
      customTitle: meta.customTitle,
      cwd: meta.cwd,
      updatedAt: meta.updatedAt,
      sourceMtime,
      sourceSize,
      body: body || '',
    });
    return ok ? { indexed: true, reason: 'indexed' } : { indexed: false, reason: 'write-failed' };
  }

  function start() {
    if (closed) return Promise.resolve(status());
    // One full scan per process. A scheduled incremental index may have opened
    // the database already, so "initialized" alone cannot prove a full scan ran.
    if (started) return startPromise || Promise.resolve(status());
    // 先同步创建并保存初始化 Promise，再标记 started：并发 start()/reindex()
    // 必须复用同一次全量扫描，不能各自再扫一遍。
    const serial = invalidationSerial;
    const token = {};
    const invalidated = () => closed || !db || serial !== invalidationSerial;
    const build = (async () => {
      try {
        // Publish "building" synchronously so an immediate search request reports
        // index construction instead of an empty, seemingly complete index.
        if (state !== 'degraded') state = 'building';
        await initialize();
        if (closed || serial !== invalidationSerial) return status();
        if (!db) return status();
        if (!ensureIndexCleared()) {
          safeLog('全量索引中止 强制清理旧索引失败');
          if (startToken === token) started = false;
          if (!closed && db && state !== 'degraded') state = 'ready';
          return status();
        }

        const startedAt = Date.now();
        let failures = 0;
        const sessions = await loadSessions();
        if (closed || serial !== invalidationSerial) return status();
        if (!sessions) {
          failures += 1;
          safeLog('全量索引中止 读取会话列表失败 保留现有索引');
          // 允许后续搜索/手动重建再次触发全量扫描。
          if (startToken === token) started = false;
          // 不能在 building 状态直接返回：没有新的触发点时前端会一直显示“构建中”。
          if (!closed && db && state !== 'degraded') state = 'ready';
          return status();
        }
        cacheSessions(sessions);
        totalSessions = sessions.length;
        const ids = [...sessionCache.keys()];
        safeLog('开始后台索引: 会话=' + ids.length);
        const projectDirs = await projectDirectories();
        if (invalidated()) return status();
        // 全量扫描只枚举一次项目目录；增量索引仍走实时 lstat，不缓存文件清单，
        // 因此新建/追加会话不会被旧索引掩盖。
        const transcriptIndex = await buildTranscriptFileIndex(dataRoot, {
          onError: (message, error) => fail(message, error),
        });
        if (invalidated()) return status();
        for (let i = 0; i < ids.length; i += INDEX_BATCH_SIZE) {
          if (invalidated()) break;
          const batch = ids.slice(i, i + INDEX_BATCH_SIZE);
          for (const id of batch) {
            if (invalidated()) break;
            try {
              await indexSessionNow(id, { projectDirs, transcriptIndex, refreshMetadata: false, invalidationSerial: serial });
            } catch (error) { failures += 1; fail('索引会话失败', error); }
          }
          // Yield to the event loop between batches so live requests stay responsive.
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (invalidated()) return status();
        if (db) {
          updatedAt = Date.now();
          try {
            db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('updated_at', ?)").run(String(updatedAt));
          } catch (_) { /* meta persistence is best-effort */ }
        }
        safeLog('全量索引完成: 文档=' + docCount() + ' 失败=' + failures + ' 耗时=' + (Date.now() - startedAt) + 'ms');
        return status();
      } catch (error) {
        fail('全量索引失败', error);
        // 失败路径必须复位 started，否则后续搜索与定时校正都会误以为全量扫描已完成。
        if (startToken === token) {
          started = false;
          if (!closed && db && state !== 'degraded') state = 'ready';
        }
        return status();
      } finally {
        // 失效后可能已经有新的 start 在跑；旧扫描只能清自己的槽位与状态。
        if (startToken === token) {
          if (!closed && db && state !== 'degraded') state = 'ready';
          startPromise = null;
          startToken = null;
        }
      }
    })();
    startPromise = build;
    startToken = token;
    started = true;
    return build;
  }

  // 定时校正/手动重建：以当前会话列表为准全量对齐索引。
  // 同时只允许一个 reindex 在跑，并发调用返回同一个 Promise。
  function reindex(options = {}) {
    if (closed) {
      return Promise.resolve({ ok: false, state, indexed: 0, removed: 0, total: 0, failures: 0, durationMs: 0 });
    }
    if (reindexPromise) return reindexPromise;
    const serial = invalidationSerial;
    const token = {};
    const aborted = () => closed || !db || serial !== invalidationSerial;
    const finishState = () => {
      if (reindexToken === token && !closed && db && state === 'building') state = 'ready';
    };
    const build = (async () => {
      const startedAt = Date.now();
      let indexed = 0;
      let removed = 0;
      let failures = 0;
      let total = 0;
      try {
        await initialize();
        if (!db) {
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }
        // 先等首次全量扫描结束，避免同一批 JSONL 被并发扫描两次。
        if (!started) {
          await start();
        } else if (startPromise) {
          await startPromise.catch(() => {});
        }
        if (aborted()) {
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }
        if (!ensureIndexCleared()) {
          failures += 1;
          fail('索引校正强制清理旧索引失败', new Error('清空索引失败'));
          finishState();
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }
        // 校正期间标记 building，让前端展示“重建中”；降级状态保持不变。
        if (state !== 'degraded') state = 'building';

        let sessions;
        try {
          sessions = await withTimeout(loadSessions(), REINDEX_LOAD_TIMEOUT_MS, '读取会话列表');
        } catch (error) {
          failures += 1;
          fail('索引校正读取会话列表失败', error);
        }
        if (!sessions) {
          // 读取失败/超时：保留现有索引与缓存，不做任何清理。
          finishState();
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }
        // 读取期间索引被失效：手里的列表已经过期，连内存缓存都不能再写。
        if (aborted()) {
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }
        cacheSessions(sessions);
        totalSessions = sessions.length;
        const ids = [...sessionCache.keys()];
        total = ids.length;
        // 重新出现在列表里的会话视为恢复，清除删除墓碑以允许重新写入索引。
        for (const id of ids) removedIds.delete(id);

        // 校正前已存在的文档快照。校正期间新建并写入的文档不在这个集合里，
        // 清理阶段不能把它们误删。
        const initialDocIds = docSessionIds();
        let projectDirs;
        try {
          projectDirs = options.projectDirs || await withTimeout(projectDirectories(), REINDEX_LOAD_TIMEOUT_MS, '读取项目目录');
        } catch (error) {
          failures += 1;
          fail('索引校正读取项目目录失败', error);
          finishState();
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }
        for (let i = 0; i < ids.length; i += INDEX_BATCH_SIZE) {
          if (aborted()) break;
          const batch = ids.slice(i, i + INDEX_BATCH_SIZE);
          for (const id of batch) {
            if (aborted()) break;
            try {
              const result = await indexSessionNow(id, { projectDirs, refreshMetadata: false, invalidationSerial: serial });
              if (result && result.indexed) indexed += 1;
            } catch (error) {
              failures += 1;
              fail('校正索引会话失败', error);
            }
          }
          // 分批之间让出事件循环，避免长时间阻塞搜索等实时请求。
          await new Promise((resolve) => setImmediate(resolve));
        }
        // 校正期间索引被失效：立刻停手，绝不按失效前的列表清理文档或写回 meta。
        if (aborted()) {
          return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
        }

        // 清理索引中已不在当前会话列表里的文档。清理前重新读取列表，
        // 只删除“校正前已存在且现在已消失”的文档；读取失败时跳过清理。
        if (!aborted()) {
          let latest = null;
          try {
            latest = await withTimeout(loadSessions(), REINDEX_LOAD_TIMEOUT_MS, '校正会话列表');
          } catch (error) {
            failures += 1;
            fail('索引校正清理前读取会话列表失败', error);
          }
          // 等待会话列表期间索引可能已失效：不能再按失效前的快照删除文档或写墓碑。
          if (aborted()) {
            return { ok: false, state, indexed, removed, total, failures, durationMs: Date.now() - startedAt };
          }
          if (latest) {
            const current = new Set(latest
              .map((session) => session && String(session.id || '').trim())
              .filter(validSessionId));
            total = current.size;
            for (const id of initialDocIds) {
              if (current.has(id)) continue;
              try {
                if (removeSession(id)) removed += 1;
              } catch (error) {
                failures += 1;
                fail('清理失效索引失败', error);
              }
            }
          } else {
            // 无法确认当前列表时绝不删除文档，避免瞬时 DB 错误清空索引。
            safeLog('索引校正清理跳过 无法读取当前会话列表');
          }
        }

        if (!aborted()) {
          updatedAt = Date.now();
          try {
            db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('updated_at', ?)").run(String(updatedAt));
          } catch (_) { /* meta 持久化失败不影响校正结果 */ }
        }
        const durationMs = Date.now() - startedAt;
        // 返回对象中的状态要反映校正结束后的实际状态（降级保持降级）。
        finishState();
        safeLog('索引校正完成: 索引=' + indexed + ' 删除=' + removed + ' 会话=' + total +
          ' 失败=' + failures + ' 耗时=' + durationMs + 'ms');
        return { ok: true, state, indexed, removed, total, failures, durationMs };
      } catch (error) {
        // 定时任务失败只记录日志，绝不向上抛出影响 daemon。
        fail('索引校正失败', error);
        finishState();
        return { ok: false, state, indexed, removed, total, failures: failures + 1, durationMs: Date.now() - startedAt };
      } finally {
        finishState();
        // 只清自己的槽位：失效后新起的校正不能被旧校正的收尾清掉。
        if (reindexToken === token) { reindexToken = null; reindexPromise = null; }
      }
    })();
    reindexPromise = build;
    reindexToken = token;
    return build;
  }

  function scheduleSession(sessionId) {
    if (!validSessionId(sessionId) || closed) return false;
    const previous = pendingTimers.get(sessionId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      pendingTimers.delete(sessionId);
      indexSessionNow(sessionId).catch((error) => fail('延迟索引失败', error));
    }, DEBOUNCE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingTimers.set(sessionId, timer);
    return true;
  }

  // 会话恢复后清除删除墓碑，允许后续增量索引立即重建文档。
  function clearRemoved(sessionId) {
    if (!validSessionId(sessionId)) return false;
    return removedIds.delete(sessionId);
  }

  function removeSession(sessionId) {
    const pending = pendingTimers.get(sessionId);
    if (pending) { clearTimeout(pending); pendingTimers.delete(sessionId); }
    removedIds.add(sessionId);
    if (!db) return false;
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT id FROM docs WHERE session_id = ?').get(sessionId);
        if (row && ftsEnabled) db.prepare('DELETE FROM docs_fts WHERE rowid = ?').run(Number(row.id));
        db.prepare('DELETE FROM docs WHERE session_id = ?').run(sessionId);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw error;
      }
      return true;
    } catch (error) {
      fail('删除索引失败', error);
      return false;
    }
  }

  // 共享会话池切换账号后，会话物理 id 不变但归属账号已迁移。直接更新索引中
  // 的 uid，并清掉旧元数据缓存，避免后续增量索引把旧账号写回去。
  function adoptOwner(sessionIds, uid) {
    if (!db) return 0;
    const ids = (Array.isArray(sessionIds) ? sessionIds : [sessionIds])
      .map((id) => String(id == null ? '' : id).trim())
      .filter(validSessionId);
    if (!ids.length) return 0;
    const owner = cleanText(uid);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const update = db.prepare('UPDATE docs SET uid = ? WHERE session_id = ?');
        let changed = 0;
        for (const id of ids) {
          changed += Number(update.run(owner, id).changes) || 0;
          sessionCache.delete(id);
        }
        db.exec('COMMIT');
        return changed;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw error;
      }
    } catch (error) {
      fail('更新索引归属失败', error);
      return 0;
    }
  }

  function clearIndexDocs() {
    if (!db) return false;
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (ftsEnabled) { try { db.exec('DELETE FROM docs_fts'); } catch (_) {} }
        db.exec('DELETE FROM docs');
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw error;
      }
      updatedAt = null;
      return true;
    } catch (error) {
      fail('清空索引失败', error);
      return false;
    }
  }

  function ensureIndexCleared() {
    if (!pendingClear) return true;
    if (!db) return false;
    if (!clearIndexDocs()) return false;
    pendingClear = false;
    return true;
  }

  // 恢复备份后 catalog 已整体回退，索引里的账号标签与正文可能全部过期。
  // 清空索引并允许下一次 start() 重新做一次全量扫描，避免「恢复成功但搜索仍按旧账号」。
  function invalidate(reason) {
    // 在跑的校正必须作废：它手里是失效前的会话列表，继续写会把旧 catalog 写回索引；
    // 同时清掉 reindexPromise，否则恢复后立刻触发的 reindex 只会复用这条旧 Promise。
    invalidationSerial += 1;
    reindexPromise = null;
    reindexToken = null;
    startToken = null;
    sessionCache.clear();
    totalSessions = 0;
    started = false;
    startPromise = null;
    pendingClear = true;
    if (!closed && initialized && state !== 'degraded') state = 'ready';
    for (const timer of pendingTimers.values()) { try { clearTimeout(timer); } catch (_) {} }
    pendingTimers.clear();
    removedIds.clear();
    if (!db) return false;
    if (!clearIndexDocs()) return false;
    pendingClear = false;
    safeLog('索引已失效' + (reason ? ' ' + reason : '') + ' 等待重建');
    return true;
  }

  function buildFilters(account, workspace, from, to) {
    const where = [];
    const params = [];
    if (account) { where.push('d.uid = ?'); params.push(String(account)); }
    if (workspace) { where.push('d.cwd = ?'); params.push(String(workspace)); }
    if (from != null) { where.push('d.updated_at >= ?'); params.push(from); }
    if (to != null) { where.push('d.updated_at <= ?'); params.push(to); }
    return { where, params };
  }

  function mapRow(row) {
    const snippet = (row.snippet && String(row.snippet).trim()) || composeTitleSnippet({
      title: row.title, customTitle: row.customTitle, cwd: row.cwd,
    });
    return {
      sessionId: row.sessionId,
      uid: row.uid,
      title: row.title,
      customTitle: row.customTitle,
      cwd: row.cwd,
      updatedAt: row.updatedAt == null ? null : Number(row.updatedAt),
      snippet,
    };
  }

  function searchFts(query, filters, limit, offset) {
    const sqlFilter = filters.where.length ? ' AND ' + filters.where.join(' AND ') : '';
    const rows = db.prepare(
      'SELECT d.session_id AS sessionId, d.uid AS uid, d.title AS title, d.custom_title AS customTitle, ' +
      'd.cwd AS cwd, d.updated_at AS updatedAt, ' +
      "snippet(docs_fts, 1, '', '', '…', 24) AS snippet " +
      'FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid ' +
      'WHERE docs_fts MATCH ?' + sqlFilter + ' ' +
      'ORDER BY bm25(docs_fts) ASC LIMIT ? OFFSET ?'
    ).all(ftsPhrase(query), ...filters.params, limit, offset);
    const countRow = db.prepare(
      'SELECT COUNT(*) AS n FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid ' +
      'WHERE docs_fts MATCH ?' + sqlFilter
    ).get(ftsPhrase(query), ...filters.params);
    return { rows, total: Number(countRow && countRow.n) || 0 };
  }

  function searchLike(query, filters, limit, offset) {
    const pattern = likePattern(query);
    const likeSql = "(d.title LIKE ? ESCAPE '\\' OR d.custom_title LIKE ? ESCAPE '\\' OR d.cwd LIKE ? ESCAPE '\\')";
    const sqlFilter = filters.where.length ? ' AND ' + filters.where.join(' AND ') : '';
    const likeParams = [pattern, pattern, pattern];
    const rows = db.prepare(
      'SELECT d.session_id AS sessionId, d.uid AS uid, d.title AS title, d.custom_title AS customTitle, ' +
      'd.cwd AS cwd, d.updated_at AS updatedAt, NULL AS snippet ' +
      'FROM docs d WHERE ' + likeSql + sqlFilter + ' ' +
      'ORDER BY d.updated_at DESC LIMIT ? OFFSET ?'
    ).all(...likeParams, ...filters.params, limit, offset);
    const countRow = db.prepare(
      'SELECT COUNT(*) AS n FROM docs d WHERE ' + likeSql + sqlFilter
    ).get(...likeParams, ...filters.params);
    return { rows, total: Number(countRow && countRow.n) || 0 };
  }

  function normalizeQuery(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\0/g, '').trim();
  }

  function normalizeBound(value) {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number) : null;
  }

  function search(input = {}) {
    const query = normalizeQuery(input.q);
    const account = typeof input.account === 'string' && input.account.trim() ? input.account.trim() : null;
    const workspace = typeof input.workspace === 'string' && input.workspace.trim() ? input.workspace.trim() : null;
    const from = normalizeBound(input.from);
    const to = normalizeBound(input.to);
    const rawLimit = Number.parseInt(input.limit, 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(MAX_LIMIT, Math.max(1, rawLimit)) : DEFAULT_LIMIT;
    const rawOffset = Number.parseInt(input.offset, 10);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;

    let indexed = docCount();
    const currentState = state;
    const sessions = Math.max(totalSessions, 0);
    if (pendingClear && db && state !== 'degraded') {
      if (!ensureIndexCleared()) {
        return { ok: true, state: currentState, mode: 'simple', indexed: 0, sessions, total: 0, results: [] };
      }
      indexed = docCount();
    }
    if (!query) {
      return { ok: true, state: currentState, mode: 'simple', indexed, sessions, total: 0, results: [] };
    }
    if (!db || state === 'degraded') {
      // While the index is still opening, report the real lifecycle state so
      // callers can show "building" rather than a false "degraded" result.
      return { ok: true, state: currentState, mode: 'simple', indexed: 0, sessions, total: 0, results: [] };
    }

    const filters = buildFilters(account, workspace, from, to);
    const tryFts = query.length >= MIN_FTS_QUERY_CHARS && ftsEnabled && !ftsBroken;
    try {
      if (tryFts) {
        try {
          const { rows, total } = searchFts(query, filters, limit, offset);
          if (rows.length || total > 0) {
            return { ok: true, state: currentState, mode: 'fts', indexed, sessions, total, results: rows.map(mapRow) };
          }
        } catch (error) {
          // A malformed MATCH expression must not break search: fall through to LIKE.
          ftsBroken = true;
          fail('FTS 查询失败 回退 LIKE', error);
        }
      }
      const { rows, total } = searchLike(query, filters, limit, offset);
      return { ok: true, state: currentState, mode: 'simple', indexed, sessions, total, results: rows.map(mapRow) };
    } catch (error) {
      fail('检索失败', error);
      return { ok: false, state: currentState, mode: 'simple', indexed, sessions, total: 0, results: [] };
    }
  }

  function close() {
    closed = true;
    for (const timer of pendingTimers.values()) {
      try { clearTimeout(timer); } catch (_) {}
    }
    pendingTimers.clear();
    sessionCache.clear();
    if (db) {
      try { db.close(); } catch (_) {}
      db = null;
    }
    initialized = false;
    state = 'idle';
    return true;
  }

  return {
    initialize,
    start,
    reindex,
    scheduleSession,
    removeSession,
    clearRemoved,
    adoptOwner,
    invalidate,
    indexSessionNow,
    search,
    status,
    close,
    // Test/inspection helper.
    get ftsEnabled() { return ftsEnabled; },
  };
}

module.exports = {
  createSessionSearch,
  BODY_MAX_CHARS,
  TRANSCRIPT_MAX_BYTES,
};
