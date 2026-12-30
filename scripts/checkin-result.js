'use strict';

// 国内版与国际版共用签到接口：活动未开启/结束时文案可能是中文或英文
// （WorkBuddy AI 国际版界面语言为英文，活动结束后可能返回 Event ended 之类提示）。
const INACTIVE_MESSAGE = /未开启|未开始|未开放|已过期|无.*活动|活动.*(?:结束|关闭|暂停)|\bnot\s+(?:started|open|available|eligible)\b|\bended\b|\bexpired\b|\binactive\b|\bdisabled\b/i;
const ALREADY_MESSAGE = /已签到|已领取|已经.*(?:签到|领取)|重复签到|already\s*(?:checked[- ]?in|claimed)|already/i;
const CHECKIN_PATHS = ['/billing/meter/daily-checkin', '/v2/billing/meter/daily-checkin'];
const ISSUER_HOST_MAP = new Map([
  ['https://www.workbuddy.ai', 'https://www.workbuddy.ai'],
  ['https://www.workbuddy.cn', 'https://www.workbuddy.cn'],
  ['https://www.codebuddy.cn', 'https://www.codebuddy.cn'],
  ['https://www.codebuddy.ai', 'https://www.codebuddy.ai'],
]);

function numericCode(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Accept only an explicit successful response from the official check-in API.
 * A successful HTTP status alone is insufficient because gateways can return
 * an empty or non-JSON 200 response. Code 10001 is accepted only when its
 * message proves that today's check-in was already completed. WorkBuddy AI
 * returns HTTP 400 with code 10001 and 今天已签到，请明天再来 for a repeat claim,
 * which is the same shape as the CN endpoint.
 */
function classifyCheckinResult({ httpOk, code, message }) {
  const normalizedCode = numericCode(code);
  const text = String(message || '');
  const inactive = INACTIVE_MESSAGE.test(text);
  const already = normalizedCode === 10001 && !inactive && ALREADY_MESSAGE.test(text);
  const ok = !inactive && ((normalizedCode === 0 && !!httpOk) || already);
  return { ok, already, inactive, code: normalizedCode, message: text };
}

function tokenIssuerOrigin(accessToken) {
  try {
    const part = String(accessToken || '').split('.')[1];
    if (!part) return null;
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    const raw = String(payload.iss || '');
    const origin = normalizeCheckinOrigin(raw);
    return ISSUER_HOST_MAP.has(origin) || origin === 'https://copilot.tencent.com' ? origin : null;
  } catch (_) {
    return null;
  }
}

function normalizeCheckinOrigin(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== 'https:') return '';
    return url.origin.toLowerCase();
  } catch (_) {
    return '';
  }
}

function checkinEndpointsForToken(accessToken, profile = {}) {
  const issuerOrigin = tokenIssuerOrigin(accessToken);
  const issuerHost = issuerOrigin ? ISSUER_HOST_MAP.get(issuerOrigin) : null;
  const region = profile.region === 'intl' ? 'intl' : profile.region === 'cn' ? 'cn' : '';
  const fallbackHosts = region === 'cn'
    ? ['https://www.workbuddy.cn', 'https://www.codebuddy.cn']
    : region === 'intl' ? ['https://www.workbuddy.ai', 'https://www.codebuddy.ai'] : [];
  const profileHost = normalizeCheckinOrigin(profile.apiHost);
  const hosts = issuerHost ? [issuerHost] : fallbackHosts.slice();
  if (!issuerHost && profileHost && (region ? fallbackHosts.includes(profileHost) : ISSUER_HOST_MAP.has(profileHost))) {
    if (!hosts.includes(profileHost)) hosts.unshift(profileHost);
  }
  return hosts.flatMap((host) => CHECKIN_PATHS.map((pathname) => host + pathname));
}

function resolveCheckinIdentity(account = {}, knownIdentities = {}) {
  const uid = String(account.uid || '').trim();
  const rawUid = String(account.rawUid || '').trim();
  if (!uid) throw new Error('签到账号 ID 无效');
  // meta.accountIdentities 的格式为 { 官方rawUid: [规范账号ID...] }。
  // 官方 ID 只对应一个规范账号时才复用；多个账号共用同一官方 ID 时无法判断归属。
  const identities = knownIdentities && typeof knownIdentities === 'object' ? knownIdentities : {};
  for (const key of [rawUid, uid]) {
    if (!key) continue;
    const aliases = identities[key];
    if (!Array.isArray(aliases)) continue;
    const scoped = Array.from(new Set(aliases.map((value) => String(value || '').trim()).filter(Boolean)));
    if (scoped.length === 1) return scoped[0];
    if (scoped.length > 1) return uid;
  }
  return uid;
}

module.exports = { classifyCheckinResult, tokenIssuerOrigin, checkinEndpointsForToken, resolveCheckinIdentity, ISSUER_HOST_MAP, INACTIVE_MESSAGE, ALREADY_MESSAGE };
