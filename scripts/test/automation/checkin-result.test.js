'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  classifyCheckinResult,
  tokenIssuerOrigin,
  checkinEndpointsForToken,
  resolveCheckinIdentity,
} = require('../../checkin-result.js');
const { checkinDisplayValue } = require('../../lib.js');

function tokenFor(payload) {
  return 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.signature';
}

function success(code = 0, message = 'ok', httpOk = true) {
  return classifyCheckinResult({ httpOk, code, message });
}

test('官方成功和明确已签到才记为成功，失败不得记成功', () => {
  assert.deepEqual(success(0), { ok: true, already: false, inactive: false, code: 0, message: 'ok' });
  const already = success(10001, '今日已签到');
  assert.equal(already.ok, true);
  assert.equal(already.already, true);
  for (const input of [
    { httpOk: false, code: 0, message: 'ok' },
    { httpOk: true, code: 10001, message: '参数无效' },
    { httpOk: true, code: 10001, message: '活动已结束，已签到' },
    { httpOk: true, code: 500, message: 'ok' },
    { httpOk: true, code: null, message: '' },
    { httpOk: true, code: null, message: 'ok' },
    { httpOk: true, code: 401, message: 'Unauthorized' },
  ]) assert.equal(classifyCheckinResult(input).ok, false, JSON.stringify(input));
});

test('WorkBuddy AI 国际版签到：官方域名、重复领取与活动结束文案都按真实返回处理', () => {
  const intlToken = tokenFor({ iss: 'https://www.workbuddy.ai/auth/realms/copilot' });
  assert.equal(tokenIssuerOrigin(intlToken), 'https://www.workbuddy.ai');
  assert.deepEqual(checkinEndpointsForToken(intlToken, { apiHost: 'https://www.workbuddy.ai', region: 'intl' }), [
    'https://www.workbuddy.ai/billing/meter/daily-checkin',
    'https://www.workbuddy.ai/v2/billing/meter/daily-checkin',
  ]);
  // 实测 WorkBuddy AI 5.12.5：首次领取 HTTP 200 + code 0；重复领取 HTTP 400 + code 10001。
  const claimed = classifyCheckinResult({
    httpOk: true, code: 0,
    message: 'OK',
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.already, false);
  const repeat = classifyCheckinResult({ httpOk: false, code: 10001, message: '今天已签到，请明天再来' });
  assert.equal(repeat.ok, true, '国际版重复领取必须记为已签到成功');
  assert.equal(repeat.already, true);
  for (const message of ['Event ended', 'Check-in is disabled', 'not eligible', 'Activity expired']) {
    const ended = classifyCheckinResult({ httpOk: false, code: 1002, message });
    assert.equal(ended.ok, false, message);
    assert.equal(ended.inactive, true, message);
  }
});

test('token issuer 使用官方域名白名单，未知域名不发送凭据', () => {
  assert.equal(tokenIssuerOrigin(tokenFor({ iss: 'HTTPS://WWW.CODEBUDDY.CN/auth' })), 'https://www.codebuddy.cn');
  assert.equal(tokenIssuerOrigin(tokenFor({ iss: 'https://copilot.tencent.com/auth' })), 'https://copilot.tencent.com');
  assert.equal(tokenIssuerOrigin(tokenFor({ iss: 'https://evil.example/auth' })), null);
  assert.equal(tokenIssuerOrigin('not-a-token'), null);
  assert.deepEqual(checkinEndpointsForToken(tokenFor({ iss: 'https://www.codebuddy.ai/auth' }), { apiHost: 'https://www.codebuddy.cn', region: 'cn' }), [
    'https://www.codebuddy.ai/billing/meter/daily-checkin',
    'https://www.codebuddy.ai/v2/billing/meter/daily-checkin',
  ]);
  assert.deepEqual(checkinEndpointsForToken('', { region: 'cn' }), [
    'https://www.workbuddy.cn/billing/meter/daily-checkin',
    'https://www.workbuddy.cn/v2/billing/meter/daily-checkin',
    'https://www.codebuddy.cn/billing/meter/daily-checkin',
    'https://www.codebuddy.cn/v2/billing/meter/daily-checkin',
  ]);
  assert.deepEqual(checkinEndpointsForToken('', { apiHost: 'https://evil.example', region: 'cn' }), [
    'https://www.workbuddy.cn/billing/meter/daily-checkin',
    'https://www.workbuddy.cn/v2/billing/meter/daily-checkin',
    'https://www.codebuddy.cn/billing/meter/daily-checkin',
    'https://www.codebuddy.cn/v2/billing/meter/daily-checkin',
  ]);
});

test('签到身份复用账号作用域别名，冲突时不猜测归属', () => {
  assert.equal(resolveCheckinIdentity({ uid: 'wdent_a', rawUid: 'official-a' }, { 'official-a': ['wdent_a'] }), 'wdent_a');
  assert.equal(resolveCheckinIdentity({ uid: 'official-a' }, { 'official-a': ['wdent_a'] }), 'wdent_a');
  assert.equal(resolveCheckinIdentity({ uid: 'official-b' }, { 'official-a': ['wdent_a'] }), 'official-b');
  assert.equal(resolveCheckinIdentity({ uid: 'official-a' }, { 'official-a': ['wdent_a', 'wdent_b'] }), 'official-a');
  assert.equal(resolveCheckinIdentity({ uid: 'wdent_a' }, { 'official-a': ['wdent_a'], 'official-b': ['wdent_b'] }), 'wdent_a');
  assert.throws(() => resolveCheckinIdentity({ uid: '' }, {}), /签到账号 ID 无效/);
});

test('卡片只展示当日已确认签到，未签到、失败与跨天记录不显示', () => {
  const checked = { date: '2026-12-08', ok: true, already: true, code: 10001, message: '今日已签到' };
  assert.deepEqual(checkinDisplayValue(checked, '2026-12-08'), {
    ok: true, already: true, code: 10001, message: '今日已签到',
  });
  assert.equal(checkinDisplayValue(null, '2026-12-08'), null);
  assert.equal(checkinDisplayValue({ ...checked, ok: false }, '2026-12-08'), null);
  assert.equal(checkinDisplayValue(checked, '2026-12-09'), null);
  assert.equal(checkinDisplayValue({ ...checked, date: undefined }, '2026-12-08'), null);
});

test('未带日期的旧缓存记录不能直接显示为今日已签到', () => {
  assert.equal(checkinDisplayValue({ ok: true, code: 0, message: 'ok' }, '2026-12-08'), null);
  assert.equal(checkinDisplayValue({ ok: true, inactive: true, date: '2026-12-08' }, '2026-12-08'), null);
});
