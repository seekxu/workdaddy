'use strict';

// 账号卡片与账号设置弹窗：连登/签到/有效期状态、个人版徽标、今日消耗、
// 积分分段提示与归属、汇总到期分布、吊销提示与英文译文。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return injectSource.slice(start, end);
}

function runInSandbox(code, globals) {
  const sandbox = Object.assign({ Date, Math, Number, String, Object, Array, RegExp, console }, globals || {});
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

const TAG_SOURCE = slice('var CHECKIN_STATES = {', 'function el(tag, cls, text) {');
const RINGS_SOURCE = slice('function dailyProgressLabel(progress) {', 'function formatDailyTravelCountdown(');
const REVOKED_DETAIL = '刷新凭据已被服务端吊销 可能另一台设备正在使用同一份导出备份 请在各设备分别官方登录 当前设备需要重新登录该账号';

function cardSandbox(overrides) {
  return runInSandbox(TAG_SOURCE + '\n' + RINGS_SOURCE, Object.assign({
    CAPS: { checkin: true, growthDaily: true },
    WBS_PROFILE_IS_AI: false,
    WORKBUDDY_CAT_MARK: '__WBS_BUDDY_MARK__',
    CHECKIN_OK_SVG: '<svg data-icon="ok"></svg>',
    CHECKIN_NO_SVG: '<svg data-icon="no"></svg>',
    CHECKIN_LOADING_SVG: '<svg data-icon="loading"></svg>',
    CHECKIN_FAIL_SVG: '<svg data-icon="fail"></svg>',
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
  }, overrides || {}));
}

test('连登入口只显示文字：连登 N 天 / 读取中 / 读取失败，0 天弱化，无图标', () => {
  const box = cardSandbox();
  const ready = box.activityStreakHtml({ activityStreak: { status: 'ready', days: 3 } });
  assert.match(ready, /wbs-streak-label">连登 3 天</);
  assert.match(ready, /wbs-streak-ghost" aria-hidden="true">连登 99 天</, '占位保证宽度不跳');
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'ready', days: 0 } }), /wbs-daily-streak-label is-ready is-zero/);
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'loading' } }), /wbs-streak-label">读取中</);
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'unavailable' } }), /wbs-streak-label">读取失败</);
  assert.match(box.activityStreakHtml({ dailyProgress: { streak: { status: 'ready', days: 5 } } }), /连登 5 天/);
  const html = box.dailyRingsHtml({ uid: 'u1', dailyProgress: null, activityStreak: { status: 'ready', days: 2 } });
  assert.match(html, /连登 2 天/);
  assert.doesNotMatch(html, /wbs-daily-vessel/, '连登文字前不能再有成长图标');
  assert.equal(cardSandbox({ CAPS: { checkin: true, growthDaily: false } })
    .activityStreakHtml({ activityStreak: { status: 'ready', days: 3 } }), '', '没有成长能力的产品不输出');
});

test('签到标签三态与失败态：带图标、占位文案、吊销给出可诊断提示', () => {
  const box = cardSandbox();
  const checked = box.checkinHtml({ checkin: { ok: true } });
  assert.match(checked, /wbs-checkin-tag ok/);
  assert.match(checked, /data-icon="ok"/);
  assert.match(checked, /wbs-checkin-label">已签到</);
  assert.match(checked, /title="今日已签到"/);

  const pending = box.checkinHtml({ checkin: null });
  assert.match(pending, /wbs-checkin-tag pending/);
  assert.match(pending, /wbs-checkin-label">未签到</);
  assert.match(pending, /title="今日未签到"/);
  assert.match(box.checkinHtml({ checkin: { ok: false } }), /wbs-checkin-label">未签到</);

  const loading = box.checkinHtml({});
  assert.match(loading, /wbs-checkin-tag loading/);
  assert.match(loading, /wbs-checkin-label">读取中</);
  for (const html of [checked, pending, loading]) {
    for (const label of ['已签到', '未签到', '读取中']) {
      assert.match(html, new RegExp('wbs-checkin-ghost" aria-hidden="true">' + label + '<'));
    }
  }

  for (const account of [{ checkinUnavailable: true }, { authRejected: true }, { checkinUnavailable: true, checkin: null }]) {
    const html = box.checkinHtml(account);
    assert.match(html, /wbs-checkin-tag fail/);
    assert.match(html, /data-icon="fail"/);
    assert.match(html, /wbs-checkin-label">读取失败</);
    assert.doesNotMatch(html, /wbs-checkin-label">读取中</);
    assert.match(html, account.authRejected === true
      ? new RegExp(`title="${REVOKED_DETAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
      : /title="账号凭据不可读 请重新登录"/);
  }
  assert.match(box.checkinHtml({ checkin: { ok: true }, authRejected: false }), /wbs-checkin-tag ok/);
  assert.equal(cardSandbox({ CAPS: { checkin: false, growthDaily: true } }).checkinHtml({ checkin: { ok: true } }), '');
});

function tokenBox(advanceDays) {
  const timeSource = slice('function fmtDateTime(ts) {', 'function fmtCredits(');
  const tokenSource = slice('function tokenAdvanceDays(value) {', 'function accountRevokedDetail(a) {');
  const metaSource = slice('function accountMetaCellsHtml(account) {', 'function nearestCreditExpiry(account) {');
  return runInSandbox(timeSource + '\n' + tokenSource + '\n' + metaSource, {
    isIdentityExpired: () => false,
    state: { tokenRefreshAdvanceDays: advanceDays === undefined ? 7 : advanceDays, mask: false },
    esc: (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
    accountDisplayId: (account) => String(account.phone || account.uin || '-'),
  });
}

test('有效期阈值跟随续期档位：3 天档不提前标红，14 天档提前显示待续期，临期与过期仍标红', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const far = tokenBox().tokenState(now + 30 * day, null);
  assert.equal(far.level, 'ok');
  assert.equal(far.warn, false);
  assert.match(far.label, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(far.tag, '');

  const sevenDay = tokenBox(7);
  assert.equal(sevenDay.tokenState(now + 10 * day, null).level, 'ok', '7 天档 10 天后到期未到续期点');
  const window7 = sevenDay.tokenState(now + 5 * day, null);
  assert.deepEqual({ level: window7.level, warn: window7.warn, renewing: window7.renewing, tag: window7.tag }, { level: 'renewing', warn: false, renewing: true, tag: '待续期' });
  assert.match(window7.label, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  const fourteen = tokenBox(14).tokenState(now + 10 * day, null, 14);
  assert.equal(fourteen.level, 'renewing');
  assert.equal(fourteen.warn, false);
  assert.equal(fourteen.tag, '待续期', '14 天档剩 10 天已进入续期窗口');

  const three = tokenBox(3);
  const five = three.tokenState(now + 5 * day, null, 3);
  assert.deepEqual({ level: five.level, warn: five.warn, tag: five.tag }, { level: 'ok', warn: false, tag: '' }, '3 天档剩 5 天不能按固定 7 天标红');
  assert.match(five.label, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(three.tokenState(now + 2 * day, null, 3).tag, '待续期');

  const urgent = sevenDay.tokenState(now + 3600 * 1000, null);
  assert.equal(urgent.warn, true);
  assert.match(urgent.label, /^即将过期 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const gone = sevenDay.tokenState(now - day, null);
  assert.equal(gone.expired, true);
  assert.match(gone.label, /^已过期 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(sevenDay.tokenState(0, null).label, '-');
});

test('续期失败、已续期与吊销在有效期状态里分别呈现', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const box = tokenBox(7);
  const failed = box.tokenState(now + 5 * day, {
    lastRefreshTime: now - 2 * day,
    tokenRefreshAttempt: { at: now - 3600 * 1000, ok: false },
  });
  assert.deepEqual({ level: failed.level, warn: failed.warn, tag: failed.tag }, { level: 'failed', warn: true, tag: '续期失败' });

  const recovered = box.tokenState(now + 5 * day, {
    lastRefreshTime: now - 10 * 60 * 1000,
    tokenRefreshAttempt: { at: now - 2 * 3600 * 1000, ok: false },
  });
  assert.equal(recovered.warn, false, '失败之后已有更晚的成功换发不再标红');
  assert.equal(recovered.tag, '已续期');

  const refreshed = box.tokenState(now + 5 * day, { lastRefreshTime: now - 3600 * 1000 });
  assert.equal(refreshed.tag, '已续期');
  assert.equal(refreshed.warn, false);

  const rejected = box.tokenState(now + 5 * day, { authRejected: true });
  assert.equal(rejected.tag, '', '已吊销账号由徽标提示，不再叠加待续期');
  assert.equal(rejected.warn, false);
  assert.equal(rejected.renewing, true);

  const seconds = box.tokenState(now + 5 * day, { lastRefreshTime: Math.floor((now - 3600 * 1000) / 1000) });
  assert.equal(seconds.tag, '已续期', '秒级 lastRefreshTime 也按毫秒比较');
});

test('有效期悬浮详情展示提前续期天数、续期状态与上次检查结果', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const box = tokenBox(14);
  const pending = box.tokenDetailHtml({ uid: 'u1', tokenExpiresAt: now + 10 * day });
  assert.match(pending, /class="wbs-token-tip"/);
  assert.match(pending, /class="wbs-token-tip-rows"/);
  assert.match(pending, /自动续期/);
  assert.match(pending, /到期前 14 天续期/);
  assert.match(pending, /续期状态/);
  assert.match(pending, /已进入续期窗口 打开面板时自动检查/);
  assert.match(pending, /上次检查/);
  assert.match(pending, /尚未检查/);

  const failed = box.tokenDetailHtml({
    uid: 'u1', tokenExpiresAt: now + 10 * day,
    lastRefreshTime: now - 2 * day,
    tokenRefreshAttempt: { at: now - 3600 * 1000, ok: false },
  });
  assert.match(failed, /上次续期失败 将自动重试/);
  assert.match(failed, /续期失败/);
  assert.match(failed, /wbs-token-tip-row is-warn"><span>续期状态/);
  assert.match(failed, /wbs-token-tip-row is-warn"><span>上次检查/);

  const ok = box.tokenDetailHtml({
    uid: 'u1', tokenExpiresAt: now + 10 * day,
    lastRefreshTime: now - 2 * day,
    tokenRefreshAttempt: { at: now - 3600 * 1000, ok: true },
  });
  assert.match(ok, /续期成功/);
  assert.match(ok, /wbs-token-tip-row is-ok"><span>上次检查/);

  const renewed = box.tokenDetailHtml({ uid: 'u1', tokenExpiresAt: now + 10 * day, lastRefreshTime: now - 3600 * 1000 });
  assert.match(renewed, /今日已续期 明天再次检查/);
  assert.match(renewed, /wbs-token-tip-row is-ok"><span>续期状态/);

  const rejected = box.tokenDetailHtml({ uid: 'u1', tokenExpiresAt: now + 10 * day, authRejected: true, authRejectedAt: now - 7200 * 1000 });
  assert.match(rejected, /凭据已失效 需重新登录/);
  assert.match(rejected, /凭据已失效/);
  assert.match(rejected, /wbs-token-tip-row is-warn"><span>续期状态/);
});

test('有效期格输出续期标签与状态类，未到窗口不标红', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const html14 = tokenBox(14).accountMetaCellsHtml({ uid: 'u1', phone: '13800000000', tokenExpiresAt: now + 10 * day });
  assert.match(html14, /wbs-token-cell is-renewing" data-token-uid="u1"/);
  assert.match(html14, /wbs-token-tag">待续期</);
  assert.doesNotMatch(html14, /wbs-warn/);

  const html3 = tokenBox(3).accountMetaCellsHtml({ uid: 'u2', uin: '10001', tokenExpiresAt: now + 5 * day });
  assert.doesNotMatch(html3, /wbs-token-tag/);
  assert.doesNotMatch(html3, /wbs-warn/);
  assert.match(html3, /data-token-uid="u2"/);

  const failed = tokenBox(7).accountMetaCellsHtml({
    uid: 'u3', phone: '13800000000', tokenExpiresAt: now + 5 * day,
    lastRefreshTime: now - 2 * day, tokenRefreshAttempt: { at: now - 3600 * 1000, ok: false },
  });
  assert.match(failed, /wbs-token-cell is-warn is-renewing" data-token-uid="u3"/);
  assert.match(failed, /wbs-token-tag is-warn">续期失败</);
  assert.match(failed, /wbs-val wbs-warn/);
});

test('个人账号不再输出「个人版」徽标，企业名照常显示', () => {
  const line = /var editionBadge = [^\n]+/.exec(injectSource);
  assert.ok(line, '找不到版本标签生成逻辑');
  const editionBadge = vm.runInNewContext('(function (a) {' + line[0] + ' return editionBadge; })');
  assert.equal(editionBadge({ type: 'personal' }), '');
  assert.equal(editionBadge({ type: 'personal', enterpriseName: '星海科技' }), '');
  assert.equal(editionBadge({ type: 'enterprise', enterpriseName: '星海科技' }), '星海科技');
  assert.equal(editionBadge({ type: 'enterprise' }), '企业');
});

test('今日消耗只在已同步且非零时显示，口径不变', () => {
  const creditsSource = slice('function fmtCredits(value) {', 'function fmtCreditExpiry(');
  const usageSource = slice('function todayUsageHtml(a) {', 'function accountStatusTagsHtml(a) {');
  const box = runInSandbox(creditsSource + '\n' + usageSource, { CREDIT_ICON: '<svg data-icon="credit"></svg>' });
  const html = box.todayUsageHtml({ todayUsage: { synced: true, used: 12.5 } });
  assert.match(html, /今日消耗/);
  assert.doesNotMatch(html, /今日已使用/);
  assert.match(html, /12\.50/);
  assert.equal(box.todayUsageHtml({ todayUsage: { synced: false, used: 5 } }), '');
  assert.equal(box.todayUsageHtml({ todayUsage: { synced: true, used: 0 } }), '');
});

test('积分分段提示：每个积分块显示自己的内容，已固定浮层不被抢占', () => {
  const start = injectSource.indexOf('function creditPopoverHtml(segment) {');
  const end = injectSource.indexOf('function hideCreditTooltip()');
  assert.ok(start > 0 && end > start, '找不到分段提示生成函数');
  const helper = runInSandbox(injectSource.slice(start, end), { esc: (value) => String(value) });
  const html = helper.creditPopoverHtml({
    getAttribute: () => '赠送与加量包\n10.00 积分\n到期时间 2026-12-20（剩余 3 天）\n测试账号',
  });
  assert.match(html, /赠送与加量包/);
  assert.match(html, /10\.00 积分/);
  assert.match(html, /剩余 3 天/);
  assert.doesNotMatch(html, /合计/);

  const fn = /function creditDetailHoverEnabled\(\) \{[\s\S]*?\n    \}/.exec(injectSource);
  assert.ok(fn, '找不到积分明细悬浮开关');
  const key = 'workdaddy.account.creditDetailHover.p';
  assert.equal(runInSandbox(fn[0], { WBS_CREDIT_DETAIL_HOVER_KEY: key, localStorage: { getItem: (k) => (k === key ? '0' : null) } })
    .creditDetailHoverEnabled(), false);
  assert.equal(runInSandbox(fn[0], { WBS_CREDIT_DETAIL_HOVER_KEY: key, localStorage: { getItem: () => null } })
    .creditDetailHoverEnabled(), true);

  const node = () => ({
    id: '', className: '', hidden: true, innerHTML: '', style: {},
    setAttribute() {},
    getAttribute: (name) => (name === 'data-tip' ? '赠送与加量包\n10.00 积分' : name === 'data-id' ? 'u1' : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }),
  });
  const statusSource = slice('var statusPopover = null;', 'function creditPopoverHtml(segment) {');
  const tooltipSource = slice('var creditTooltipSegment = null;', '\n    if (accountsPane) {');
  const box = runInSandbox(statusSource + '\n' + tooltipSource, {
    document: { createElement: node },
    mountPersistentOverlay: () => {},
    applyI18n: () => {},
    window: { innerWidth: 1000, innerHeight: 800 },
    accountsPane: {},
    creditDetailHoverEnabled: () => true,
    esc: (value) => String(value),
  });
  const pinned = node();
  const popup = box.showStatusPopover(pinned, '<div>成长计划</div>', 'daily', 'side');
  box.showCreditTooltip(node());
  assert.equal(popup.innerHTML, '<div>成长计划</div>', '已固定的浮层不能被分段提示换掉');
  assert.equal(box.statusPopoverOwner, pinned);
  box.hideCreditTooltip();
  assert.equal(popup.hidden, false, '没有自己的属主时不能收起别人的浮层');
});

test('积分汇总按到期日聚合，缺失到期字段不猜测余额，账号名走统一解析', () => {
  const start = injectSource.indexOf('function summarizeCreditDays(');
  const end = injectSource.indexOf('function creditOpacity(');
  assert.ok(start > 0 && end > start, '找不到积分汇总函数');
  const box = runInSandbox(injectSource.slice(start, end), { isIdentityExpired: () => false });
  const now = Date.now();
  const DAY = 24 * 3600 * 1000;
  const summary = box.summarizeCreditDays([
    { uid: 'u1', credits: 30, creditSegments: [
      { remaining: 10, expiresAt: now + DAY, source: 'package' },
      { remaining: 20, expiresAt: now + 3 * DAY, source: 'meter' },
    ] },
    { uid: 'u2', credits: 5, creditSegments: [{ remaining: 5, expiresAt: now + DAY, source: 'meter' }] },
    { uid: 'u3', credits: 7, creditSegments: [{ remaining: 7, expiresAt: null }] },
    { uid: 'u4', credits: null },
  ], now, (account, fallback) => '已脱敏-' + (account.uid || fallback));
  assert.equal(summary.rows.length, 2);
  assert.equal(summary.rows[0].days, 1);
  assert.equal(summary.rows[0].credits, 15);
  assert.equal(summary.rows[1].days, 3);
  assert.equal(summary.rows[1].credits, 20);
  const segments = Object.getOwnPropertyDescriptor(summary.rows[0], 'segments').value;
  assert.equal(segments.map((segment) => segment.accountName).join(','), '已脱敏-u1,已脱敏-u2');
  assert.equal(summary.unavailable, 1);
  assert.equal(summary.accountCount, 4);
  assert.match(injectSource, /var summary = summarizeCreditDays\(state\.accounts, Date\.now\(\), resolveAccountLabel\)/);
});

test('账号设置二级窗口可关闭、四项开关成组并翻译，吊销详情区分外链', () => {
  const start = injectSource.indexOf('function openAccountOrderModal()');
  const end = injectSource.indexOf('function setupCreditSummary()');
  assert.ok(start > 0 && end > start, '找不到账号设置弹窗');
  const body = injectSource.slice(start, end);
  assert.match(body, /data-order-close/);
  assert.match(body, /mask\.querySelector\('\[data-order-close\]'\)\.addEventListener\('click', close\)/);
  assert.match(body, /wbs-account-settings-group/);
  assert.match(body, /鼠标悬浮显示账号备注/);
  assert.match(body, /鼠标悬浮显示成长计划/);
  assert.match(body, /鼠标悬浮显示积分明细/);
  assert.match(body, /鼠标悬浮显示自动续期/);
  assert.match(body, /data-token-detail-hover/);
  assert.match(body, /applyI18n\(mask\)/);

  const detailStart = injectSource.indexOf('function accountRevokedDetail(a) {');
  const detailEnd = injectSource.indexOf('function accountHealth(a) {', detailStart);
  const detail = runInSandbox(injectSource.slice(detailStart, detailEnd), {});
  assert.equal(detail.accountRevokedDetail({ authRejected: true, authRejectedReason: '' }), REVOKED_DETAIL);
  assert.equal(detail.accountRevokedDetail({ authRejected: true, authRejectedReason: 'foreign-chain' }),
    '同一登录态已在其它产品使用 请在本产品重新登录该账号');
  assert.equal(detail.accountRevokedDetail({ authRejected: true, authRejectedReason: 'seamless-unbound' }),
    '旧版无感登录签发的凭据缺少设备绑定 已失效 请重新登录该账号');
  assert.equal(detail.accountRevokedDetail({ authRejected: false }), '');
});

test('账号卡片与导出导入新增文案都有英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const box = runInSandbox(injectSource.slice(start, end), { navigator: { language: 'en' } });
  const en = (value) => box.wbsTranslateString(value, 'en');
  for (const value of ['连登 3 天', '已签到', '未签到', '读取中', '读取失败', '正在读取签到状态', '今日已签到', '今日未签到',
    '今日消耗', '积分明细', '合计', '鼠标悬浮显示积分明细', '鼠标悬浮显示自动续期', '鼠标悬浮在账号卡片上时显示的内容', '保存失败',
    '多设备使用请各自官方登录 不要共用迁移导出', '导出方式', '含登录凭据', '可多设备导入', '迁移导出',
    '导出设置', '不含登录凭据 导入不会改变登录状态', '账号备注', '自动续期', '语言与悬浮偏好', '账号脱敏', '背景外观',
    '导入设置', '只合并账号备注与常用设置 不会写入登录凭据 本机没有的账号会自动跳过',
    '待续期', '已续期', '续期失败', '到期前 14 天续期', '续期状态', '上次检查', '尚未到续期时间',
    '已进入续期窗口 打开面板时自动检查', '今日已续期 明天再次检查', '上次续期失败 将自动重试',
    '距离到期不足 1 天 打开面板时自动检查', '凭据已过期 请在当前设备重新登录', '凭据已失效 需重新登录',
    '尚未检查', '续期成功',
    REVOKED_DETAIL, '已导出 3 个账号设置 已加密', '已应用 1 个账号设置',
    '成功导入 2 个账号', '成功导入 2 个账号 其中 1 个登录态已过期 请在当前设备重新登录',
    '成功导入 2 个账号 请在旧设备停用这些账号',
    '导出设置附带自动化任务', '含 2 个自动化任务 导入后默认停用', '本机没有可导出的自动化任务',
    '已导出 2 个账号设置 含 2 个自动化任务 已加密', '换电脑或重装用 导入后请在旧设备停用这些账号 不含自动化任务',
    '确认导入设置', '通用设置', '用文件覆盖', '保留本机', '覆盖备注', '新增备注', '保持不变', '待匹配', '无备注',
    '新增 2 个', '覆盖 1 个', '保持不变 1 个', '待匹配 1 个', '跳过 1 个', '本机没有该账号',
    '背景蒙版透明度', '背景模糊', '透明度 30%', '强度 40%', '固定排序 含 2 个账号', '到期时间排序 含 2 个账号',
    '提前 7 天', '含 2 个任务 导入后默认停用', '需在会话页手动开启', '待匹配 登录或迁入后套用',
    '确认导入', '导入设置完成', '导入设置部分失败', '写入失败', '已应用',
    '已应用备注 2 个', '保留本机备注 1 个', '待匹配备注 1 个', '设置项 2 项已应用', '设置项 1 项失败', '自动化任务导入 1 个', '自动化任务跳过 1 个', '自动化任务无效 1 个',
    '待匹配 1 个账号 登录后自动套用', '共享会话池需在会话页手动开启', '开启 需在会话页手动开启', '已应用 2 个账号设置\n设置项 2 项已应用\n设置项 1 项失败',
    '只合并账号备注 排序 主账号 常用设置与自动化任务 不会写入登录凭据 下一步可预览确认 本机没有的账号会先保存 登录或迁入后自动套用']) {
    assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
  assert.equal(en('连登 3 天'), 'Streak 3 days');
  assert.equal(en('保存失败'), 'Save failed');
  assert.equal(en('待续期'), 'Refresh due');
  assert.equal(en('到期前 14 天续期'), 'Refresh 14 days before expiry');
  assert.equal(en('鼠标悬浮显示自动续期'), 'Show auto refresh on hover');
});
