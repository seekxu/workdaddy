'use strict';

// CodeDaddy 在 CodeBuddy IDE 里的限速数据源。
//
// 注入脚本运行在 workbench（VS Code 主窗口），聊天界面是它的 webview，
// 两个页面跨进程隔离：renderer 侧的模型限速观察器（依赖会话 controller）
// 在 IDE 下永远发现不到会话，面板因此一直显示「健康」。
// 宿主扩展会把每次模型请求的 429 写进 <dataRoot>/logs/<日期>/<窗口>.log，
// 这里只增量读取这些日志尾部，把「频率限制 + 重置时间 + 模型」落进限流记录，
// 让面板在限速后立即刷新。日志是官方自己写的诊断输出，不新增任何请求。

const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');

// 6004 = 频率限制（与 renderer-error 上报的 code 语义一致）。
const RATE_LIMIT_REASON_CODE = 6004;
const DEFAULT_INTERVAL_MS = 1500;
// 首次回看 30 分钟不能只靠固定字节数：日志写得快的项目 30 分钟就接近 1MB。
// 4MB 覆盖常见会话的半小时输出；首次只有一次，之后都是按 offset 增量读。
const INITIAL_TAIL_BYTES = 4 * 1024 * 1024;
// 只接受最近两分钟的事件：限速记录按「当前账号」归属，窗口拉太长会把
// 切换账号前的 429 错记到新账号。
const EVENT_MAX_AGE_MS = 2 * 60 * 1000;
// 首次扫描（daemon 刚启动）回看更久：客户端重启往往发生在刚被限速之后，
// 此时账号通常没变，补记能让面板一打开就显示限流而不是「健康」。
const INITIAL_LOOKBACK_MS = 30 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 60 * 1000;
const SUPPRESS_REPEAT_MS = 5000;
const RECENT_LIMIT = 200;

const LINE_TIME_RE = /^\[(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/;
// 「将在 2026-12-09 19:20:02 UTC+8 重置」；也兼容没有时区或写「重置时间」的变体。
const RESET_TIME_RE = /(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})(?:\s*\(?\s*(?:UTC|GMT)\s*([+-]\d{1,2})(?::?(\d{2}))?\s*\)?)?/i;

function localDateKey(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseLineTime(line) {
  const match = LINE_TIME_RE.exec(String(line || ''));
  if (!match) return null;
  const millis = Number(match[7] || 0);
  const time = new Date(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6]), millis
  ).getTime();
  return Number.isFinite(time) ? time : null;
}

// 官方 cap 的重置时间默认是上海墙钟（与 inject.js 的 resetAt 解析保持一致），
// 日志里通常显式带 UTC+8，显式时区优先。
function parseResetAt(lineTime, text) {
  const match = RESET_TIME_RE.exec(String(text || ''));
  if (!match || lineTime === null) return null;
  const offsetHours = match[7] === undefined ? 8 : Number(match[7]);
  const offsetMinutes = match[8] === undefined ? 0 : Number(match[8]);
  if (!Number.isFinite(offsetHours) || !Number.isFinite(offsetMinutes)) return null;
  const utc = Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6])
  );
  const resetAt = utc - (offsetHours * 60 + Math.sign(offsetHours || 1) * offsetMinutes) * 60 * 1000;
  // 明显早于日志行或超出九十天的值不作数，避免把历史时间当成解封时间。
  if (!Number.isFinite(resetAt) || resetAt < lineTime - 86400000 || resetAt > lineTime + 90 * 86400000) return null;
  return resetAt;
}

function parseJsonTail(text) {
  const source = String(text || '');
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(source.slice(start, end + 1)); } catch (_) { return null; }
}

// 解析器只做纯文本 → 事件，便于用真实日志片段做单测。
// 同一会话先出现 qua.end(429) 再出现 stream loop failed(429 … 重置)，
// 前者给出模型名，后者补上重置时间；两条都会产生事件，由 watcher 去重。
function createRateLimitLogParser() {
  const sessions = new Map(); // sessionId -> { model, observedAt }

  function remember(sessionId, model, observedAt) {
    if (!sessionId || !model) return;
    sessions.set(sessionId, { model, observedAt });
    if (sessions.size > 50) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function sessionModel(sessionId, observedAt) {
    const record = sessions.get(sessionId);
    if (!record) return '';
    if (observedAt - record.observedAt > EVENT_MAX_AGE_MS) return '';
    return record.model;
  }

  return function parseLine(line) {
    const observedAt = parseLineTime(line);
    if (observedAt === null) return null;

    // SSE 监控结束行带完整的请求元数据：conversation_id / model / http_end_status_code。
    const sseIndex = line.indexOf('qua.end: ');
    if (sseIndex >= 0) {
      const payload = parseJsonTail(line.slice(sseIndex + 'qua.end: '.length));
      if (!payload) return null;
      const status = String(payload.http_end_status_code === undefined ? payload.http_status_code : payload.http_end_status_code);
      if (status !== '429') return null;
      const sessionId = String(payload.conversation_id || '');
      const model = String(payload.model || '');
      if (!sessionId || !model) return null;
      remember(sessionId, model, observedAt);
      return { sessionId, modelId: model, modelName: model, resetAt: null, observedAt };
    }

    // AgentService 的失败行同时给出重置时间与会话 id（括号内 requestId/sessionId）。
    const failed = /stream loop failed:\s*429\b([^\n]*)/.exec(line);
    if (failed) {
      const detail = failed[1] || '';
      const ids = /\(([^()/]+)\/([^()]+)\)/.exec(detail);
      const sessionId = ids ? ids[2].trim() : '';
      const model = sessionId ? sessionModel(sessionId, observedAt) : '';
      if (!model) return null;
      return {
        sessionId,
        modelId: model,
        modelName: model,
        resetAt: parseResetAt(observedAt, detail),
        observedAt,
      };
    }

    // 部分版本只写模型调用事件 JSON（含 model + http_status_code=429），
    // 没有中文文案行时也能记录，重置时间留空由面板显示「时间未知」。
    if (/"http_status_code"\s*:\s*429\b/.test(line)) {
      const payload = parseJsonTail(line);
      if (!payload) return null;
      const sessionId = String(payload.conversation_id || '');
      const model = String(payload.model || '');
      if (!sessionId || !model) return null;
      remember(sessionId, model, observedAt);
      return { sessionId, modelId: model, modelName: model, resetAt: null, observedAt };
    }

    return null;
  };
}

function createCodeBuddyRateLimitLogWatcher(options = {}) {
  const logsRoot = String(options.logsRoot || '');
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const onRateLimit = typeof options.onRateLimit === 'function' ? options.onRateLimit : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const files = new Map(); // filePath -> { offset, decoder, leftover }
  const parseLine = createRateLimitLogParser();
  const recent = new Map(); // sessionId|modelId -> { observedAt, resetAt }
  let timer = null;
  let scanning = null;
  let firstScan = true;

  function trimRecent() {
    while (recent.size > RECENT_LIMIT) {
      const oldest = recent.keys().next().value;
      recent.delete(oldest);
    }
  }

  function emit(event, at, maxAgeMs) {
    if (!event || !event.modelId) return;
    if (!Number.isFinite(event.observedAt)) return;
    if (event.observedAt < at - maxAgeMs || event.observedAt > at + FUTURE_TOLERANCE_MS) return;
    const key = `${event.sessionId}|${event.modelId}`;
    const previous = recent.get(key);
    const hasReset = Number.isFinite(event.resetAt);
    // 同一请求的 qua.end 行（无重置时间）先到，stream loop 行（有重置时间）随后到达；
    // 后者的同一 key 必须放行，否则面板会一直显示「时间未知」。
    if (previous && event.observedAt - previous.observedAt < SUPPRESS_REPEAT_MS &&
        (!hasReset || previous.resetAt === event.resetAt)) return;
    recent.set(key, { observedAt: event.observedAt, resetAt: hasReset ? event.resetAt : null });
    trimRecent();
    Promise.resolve()
      .then(() => onRateLimit(event))
      .catch((error) => log('[model-rate-limit] IDE 日志事件处理失败: ' + (error && error.message || error)));
  }

  function scanFile(file, at) {
    let stat = null;
    try { stat = fs.statSync(file); } catch (_) { return; }
    if (!stat.isFile() || stat.size <= 0) return;
    let state = files.get(file);
    if (!state) {
      // 首次看到文件只回看末尾一小段：既覆盖 daemon 启动前刚发生的限速，
      // 也不会把整天的历史 429 重放成新事件（记录本身已持久化）。
      state = { offset: Math.max(0, stat.size - INITIAL_TAIL_BYTES), decoder: new StringDecoder('utf8'), leftover: '' };
      files.set(file, state);
    } else if (stat.size < state.offset) {
      state.offset = 0;
      state.decoder = new StringDecoder('utf8');
      state.leftover = '';
    }
    if (stat.size <= state.offset) return;
    const length = stat.size - state.offset;
    const buffer = Buffer.allocUnsafe(length);
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const read = fs.readSync(fd, buffer, 0, length, state.offset);
      state.offset += read;
      const text = state.leftover + state.decoder.write(buffer.subarray(0, read));
      const lines = text.split(/\r?\n/);
      state.leftover = lines.pop() || '';
      for (const line of lines) {
        if (line.indexOf('429') < 0) continue;
        emit(parseLine(line), at, firstScan ? INITIAL_LOOKBACK_MS : EVENT_MAX_AGE_MS);
      }
    } catch (error) {
      log('[model-rate-limit] 读取 IDE 日志失败: ' + (error && error.message || error));
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  }

  function scanOnce() {
    if (scanning) return scanning;
    const at = now();
    scanning = Promise.resolve()
      .then(() => {
        if (!logsRoot) return;
        const dates = [localDateKey(new Date(at))];
        const yesterday = localDateKey(new Date(at - 86400000));
        if (yesterday !== dates[0]) dates.push(yesterday);
        for (const date of dates) {
          const dir = path.join(logsRoot, date);
          let names = [];
          try { names = fs.readdirSync(dir); } catch (_) { continue; }
          for (const name of names) {
            if (!/\.log$/i.test(name)) continue;
            scanFile(path.join(dir, name), at);
          }
        }
      })
      .finally(() => {
        scanning = null;
        firstScan = false;
      });
    return scanning;
  }

  return {
    scanOnce,
    start() {
      if (timer) return;
      scanOnce();
      timer = setInterval(() => { scanOnce(); }, intervalMs);
      if (timer.unref) timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = {
  RATE_LIMIT_REASON_CODE,
  createCodeBuddyRateLimitLogWatcher,
  createRateLimitLogParser,
  localDateKey,
  parseLineTime,
  parseResetAt,
};
