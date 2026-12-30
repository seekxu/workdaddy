'use strict';

// Local session-search API request normalization. Kept independent from
// daemon.js so the query contract can be unit-tested without starting the
// service. This module performs no I/O and never logs request content.

const MAX_QUERY_CHARS = 200;
const MAX_ACCOUNT_CHARS = 200;
const MAX_WORKSPACE_CHARS = 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_OFFSET = 10000;

// 搜索时间边界：接受毫秒/秒时间戳或 ISO 日期字符串。
function parseBoundary(value) {
  if (value == null) return { value: null, valid: true };
  const text = String(value).trim();
  if (!text) return { value: null, valid: true };
  const number = Number(text);
  if (Number.isFinite(number) && number > 0) {
    return { value: number < 1e12 ? Math.round(number * 1000) : Math.round(number), valid: true };
  }
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed) && parsed >= 0) return { value: Math.round(parsed), valid: true };
  return { value: null, valid: false };
}

// params 可以是 URLSearchParams 或普通对象（测试用）。
function normalizeSearchRequest(params) {
  const get = (name) => {
    if (params && typeof params.get === 'function') return params.get(name);
    return params && params[name] != null ? params[name] : null;
  };
  const q = String(get('q') || '').trim();
  if (q.length > MAX_QUERY_CHARS) return { ok: false, error: '搜索关键词过长' };
  const account = String(get('account') || '').trim();
  if (account.length > MAX_ACCOUNT_CHARS) return { ok: false, error: '账号参数无效' };
  const workspace = String(get('workspace') || '').trim();
  if (workspace.length > MAX_WORKSPACE_CHARS) return { ok: false, error: '工作区参数无效' };
  const from = parseBoundary(get('from'));
  const to = parseBoundary(get('to'));
  if (!from.valid || !to.valid) return { ok: false, error: '时间范围参数无效' };
  if (from.value != null && to.value != null && from.value > to.value) {
    return { ok: false, error: '时间范围参数无效' };
  }
  const rawLimit = Number.parseInt(get('limit'), 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(MAX_LIMIT, Math.max(1, rawLimit)) : DEFAULT_LIMIT;
  const rawOffset = Number.parseInt(get('offset'), 10);
  const offset = Number.isFinite(rawOffset) ? Math.min(MAX_OFFSET, Math.max(0, rawOffset)) : 0;
  return { ok: true, params: { q, account, workspace, from: from.value, to: to.value, limit, offset } };
}

module.exports = {
  normalizeSearchRequest,
  parseBoundary,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_OFFSET,
};
