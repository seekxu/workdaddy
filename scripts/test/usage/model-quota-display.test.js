'use strict';
// 模型额度展示行为锁：字段归一化、百分比优先级、额度行渲染、颜色阈值与悬浮换算。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const QUOTA_SLICE = ['function usageModelFreeQuota(', 'function usageOfficialContext('];

function sliceBetween(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, '源码切片失败: ' + from);
  return injectSource.slice(start, end);
}

function functionBlock(marker) {
  const start = injectSource.indexOf(marker);
  assert.ok(start > 0, '缺少 ' + marker);
  let depth = 0;
  for (let i = injectSource.indexOf('{', start); i < injectSource.length; i++) {
    if (injectSource[i] === '{') depth += 1;
    else if (injectSource[i] === '}' && --depth === 0) return injectSource.slice(start, i + 1);
  }
  throw new Error('花括号不配对: ' + marker);
}

function makeSandbox(extra) {
  const sandbox = {
    isFinite, Number, String, Math, Object, Date,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    formatUsageTokens: (value) => String(Math.round(value || 0)),
    esc: (value) => String(value),
    escAttr: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    ...extra,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceBetween(QUOTA_SLICE[0], QUOTA_SLICE[1]), sandbox);
  return sandbox;
}

const helpers = makeSandbox({ usageProviderBridge: () => helpers.__bridge, __bridge: null });

function loadBlocks(sandbox, markers) {
  for (const marker of markers) vm.runInContext(functionBlock(marker), sandbox);
  return sandbox;
}

function renderQuotaRows(state) {
  const now = state.now === undefined ? 0 : state.now;
  const sandbox = makeSandbox({
    Date: { now: () => now },
    usageProviderBridge: () => sandbox.__bridge,
    __bridge: state.bridge || null,
    api: () => ({ then() { return this; }, catch() { return this; } }),
  });
  loadBlocks(sandbox, ['function usageModelQuotaNum(', 'function usagePopoverQuotaKey(', 'function usageModelQuotaRows(', 'function usageQuotaHasEstimate(', 'function usageQuotaTableData(', 'function usageQuotaTableUsable(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(', 'function usageModelQuotaModelHtml(', 'function usageModelQuotaRowHtml(']);
  sandbox.modelQuotaOfficial = { at: 1, retryAt: 0, models: state.models || [], account: state.account || null, pending: false };
  return { html: sandbox.usageModelQuotaRows().map((row) => sandbox.usageModelQuotaRowHtml(row, now, '', sandbox.usageQuotaConvertParts(row, row.percent !== null ? row.percent : row.estimatePercent))).join('') };
}

function convertParts(row, percent) {
  const sandbox = loadBlocks(makeSandbox({}), ['function usageModelQuotaNum(', 'function usageQuotaHasEstimate(', 'function usageQuotaTableData(', 'function usageQuotaConvertParts(']);
  return sandbox.usageQuotaConvertParts(row, percent);
}

function rowHtml(row, convert, extra) {
  const sandbox = loadBlocks(makeSandbox(Object.assign({ Date: { now: () => 0 } }, extra || {})), ['function usageModelQuotaNum(', 'function usageQuotaHasEstimate(', 'function usageQuotaTableData(', 'function usageQuotaTableUsable(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(', 'function usageModelQuotaModelHtml(', 'function usageModelQuotaRowHtml(']);
  return sandbox.usageModelQuotaRowHtml(row, 0, '', convert);
}

test('freeQuota 归一化只认官方字段，状态与上下限不猜数', () => {
  for (const raw of [null, {}, { freeQuota: {} }, { freeQuota: { remainPercent: 'abc' } }]) assert.deepEqual(helpers.usageModelFreeQuota(raw), null);
  const normal = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: 22.9, resetAt: 1797215549000 } });
  assert.deepEqual([normal.percent, normal.exhausted, normal.resetAt], [22, false, 1797215549000]);
  const low = helpers.usageModelFreeQuota({ freeQuota: { status: 'low', remainPercent: 5 } });
  const exhausted = helpers.usageModelFreeQuota({ freeQuota: { status: 'exhausted', remainPercent: 0 } });
  const creditUsing = helpers.usageModelFreeQuota({ freeQuota: { status: 'creditUsing', remainPercent: 0 } });
  assert.deepEqual([low.exhausted, exhausted.exhausted, creditUsing.exhausted, creditUsing.creditUsing], [false, true, true, true]);
  assert.equal(helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: 180 } }).percent, 100);
  const floored = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: -4 } });
  assert.deepEqual([floored.percent, floored.exhausted], [0, true]);
});

test('重置时间按分钟、小时、天降级，到点显示即将重置', () => {
  const minute = 60 * 1000, hour = 60 * minute, day = 24 * hour;
  const parts = (resetAt, now) => {
    const value = helpers.usageQuotaResetParts(resetAt, now);
    return value ? { unit: value.unit, n: value.n, m: value.m } : null;
  };
  assert.deepEqual(parts(30 * 1000, 0), { unit: 'minutes', n: 1, m: 0 });
  assert.deepEqual(parts(90 * minute, 0), { unit: 'hours', n: 1, m: 30 });
  assert.deepEqual(parts(2 * day, 0), { unit: 'days', n: 2, m: 0 });
  assert.deepEqual(parts(hour, hour), { unit: 'soon', n: 0, m: 0 }, '到点显示即将重置');
  assert.equal(parts(0, 0), null);
  assert.equal(helpers.usageQuotaResetText({ resetAt: 90 * minute }, 0), '约 1 小时 30 分后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: 30 * 1000 }, 0), '约 1 分钟后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: 2 * day }, 0), '约 2 天后重置');
});

test('当前模型额度：宿主 freeQuota 优先，缺失时回落官方免费行，付费行不挂额度', () => {
  const options = [
    { id: 'hy4std', name: 'Hy4' },
    { id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'normal', remainPercent: 22, resetAt: 1797215549000 } },
  ];
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options } };
  const snapshot = helpers.usageModelQuotaSnapshot();
  assert.deepEqual([snapshot.modelId, snapshot.modelName, snapshot.quota.percent], ['hy4flash-free', 'Hy4 flash', 22]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4std' }, options } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '这个模型没有免费额度');
  helpers.__bridge = { model: { selectedModel: { id: 'missing' }, options } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '选中项不在目录里时不猜额度');
  helpers.__bridge = null;
  assert.equal(helpers.usageModelQuotaSnapshot(), null);

  const line = { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 19, resetAt: 1797215549000, status: 'low' };
  const official = (models) => { helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models, account: null, pending: false }; };
  official([line]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash' }, { id: 'hy4flash', name: 'Hy4 flash' }] } };
  const fallback = helpers.usageModelQuotaSnapshot();
  assert.deepEqual([fallback.fromOfficial, fallback.quota.percent, fallback.quota.resetAt], [true, 19, 1797215549000]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash' }, options: [{ id: 'hy4flash', name: 'Hy4 flash' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '付费行不挂免费额度');
  helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: [], account: null, pending: false };
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '官方没有额度行时整块隐藏');

  official([{ ...line, remainPercent: 90, resetAt: 0, status: 'normal' }]);
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'low', remainPercent: 19, resetAt: 1797215549000 } }] } };
  const hostFirst = helpers.usageModelQuotaSnapshot();
  assert.deepEqual([hostFirst.fromOfficial, hostFirst.quota.percent], [false, 19], '宿主字段优先');
  assert.equal(helpers.usageModelQuotaFromOfficial({ freeId: 'x-free' }), null, '缺百分比不能编造');
});

test('额度行渲染：免费行显示官方剩余与倒计时，颜色阈值与下拉灯一致', () => {
  const { html } = renderQuotaRows({ now: 0, account: { credits: 1234.5, todayCredits: 1838.78 }, models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 19, resetAt: 90 * 60 * 1000, status: 'low', creditRate: 0, todayCredits: 0, estimateQuota: 0, estimateQuotaTokens: 5000000 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, todayCredits: 1838.78 },
    { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, todayCredits: 0 },
  ] });
  assert.match(html, /剩余 19%/);
  assert.match(html, /约 1 小时 30 分后重置/);
  assert.match(html, /class="wbs-model-quota-row is-low"/);
  assert.equal((html.match(/wbs-model-quota-row/g) || []).length, 3, '所有模型都要出现');
  assert.equal((html.match(/剩余 \d+%/g) || []).length, 1, '只有免费行有剩余百分比');
  assert.doesNotMatch(html, /额度已耗尽/);

  const rowClass = (pct) => {
    const out = renderQuotaRows({ now: 0, models: [{ id: 'm', name: 'M', freeId: 'm', paidId: 'm-paid', remainPercent: pct, resetAt: 0, status: 'normal', creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 1000000 }] }).html;
    return (out.match(/class="([^"]*wbs-model-quota-row[^"]*)"/) || [])[1];
  };
  assert.equal(rowClass(60), 'wbs-model-quota-row', '高于50绿');
  assert.equal(rowClass(50), 'wbs-model-quota-row is-low');
  assert.equal(rowClass(29), 'wbs-model-quota-row is-low');
  assert.equal(rowClass(10), 'wbs-model-quota-row is-low');
  assert.equal(rowClass(9), 'wbs-model-quota-row is-crit');
  assert.equal(rowClass(0), 'wbs-model-quota-row is-exhausted');

  const paid = renderQuotaRows({ now: 0, models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 0, resetAt: 0, status: 'exhausted', creditRate: 0 },
    { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, remainPercent: null, resetAt: 0, status: '' },
  ] }).html;
  assert.equal((paid.match(/额度已耗尽/g) || []).length, 1);
  assert.doesNotMatch(paid, /剩余 0%/);
});

test('限流状态：6004 显示耗尽与官方重置倒计时，6000 只显示请求受限', () => {
  const row = (over) => Object.assign({ id: 'm', name: 'M', creditRate: 0.11 }, over);
  const both = renderQuotaRows({ now: 0, models: [
    row({ id: 'kimi', name: 'Kimi', limitResetAt: 30 * 60 * 1000, limitReason: 6000 }),
    row({ id: 'glm', name: 'GLM', limitResetAt: 5 * 60 * 1000, limitReason: 6004 }),
  ] }).html;
  assert.match(both, /请求受限/);
  assert.match(both, /额度已耗尽/);
  assert.match(both, /约 5 分钟后重置/);
  assert.doesNotMatch(both, /约 30 分钟后重置/, '6000 不显示重置倒计时');
  assert.equal((both.match(/额度已耗尽/g) || []).length, 1);

  const noOfficial = renderQuotaRows({ now: 0, models: [
    row({ remainPercent: 100, resetAt: 20 * 60 * 60 * 1000, status: 'normal' }),
    row({ id: 'n', estimateQuota: 500, estimateUsed: 50, estimatePercent: 90, estimateResetAt: 20 * 60 * 60 * 1000 }),
  ] }).html;
  assert.doesNotMatch(noOfficial, /后重置/, '没有官方限流不显示倒计时');
  const limited = renderQuotaRows({ now: 0, models: [row({ limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004, estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: 20 * 60 * 60 * 1000 })] }).html;
  assert.match(limited, /约 3 小时后重置/, '官方 6004 重置时刻优先于反推估值');
  assert.doesNotMatch(limited, /约 20 小时后重置/);
  const cleared = renderQuotaRows({ now: 4 * 60 * 60 * 1000, models: [row({ limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004 })] }).html;
  assert.doesNotMatch(cleared, /后重置/, '限流提前解除后倒计时立即清掉');
});

test('反推额度按行显示，官方百分比优先，字段缺失不出现 undefined', () => {
  const est = renderQuotaRows({ now: 0, models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 40, resetAt: 0, status: 'normal', creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 2000000 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek', creditRate: 0.11, estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: 90 * 60 * 1000 },
    { id: 'kimi', name: 'Kimi', creditRate: 1.62, estimateQuota: 300, estimateUsed: 300, estimatePercent: 0, estimateResetAt: 30 * 60 * 1000 },
  ] }).html;
  assert.equal((est.match(/剩余 40%/g) || []).length, 1);
  assert.match(est, /剩余 60%/);
  assert.match(est, /width:60%/);
  assert.doesNotMatch(est, /width:0%/);
  assert.doesNotMatch(est, /后重置/, '反推估值不显示重置倒计时');
  assert.equal((est.match(/is-exhausted/g) || []).length, 1);

  const missing = renderQuotaRows({ now: 0, models: [{ id: 'glm', name: 'GLM', creditRate: 0.69 }] }).html;
  assert.doesNotMatch(missing, /undefined/);
  assert.match(missing, /该模型额度需使用一天后达到限额后估算/);
  assert.doesNotMatch(missing, /wbs-model-quota-track/);
});

test('悬浮换算：按落库总额度乘剩余比例，缺额度或耗尽不编数字', () => {
  const credit = convertParts({ estimateQuota: 500 }, 60);
  assert.deepEqual([credit.credit, credit.token], ['剩余约 300.00 积分', '未知']);
  const full = convertParts({ estimateQuota: 500, estimateQuotaTokens: 1_000_000 }, 60);
  assert.deepEqual([full.credit, full.token], ['剩余约 300.00 积分', '约 600000 token']);
  const free = convertParts({ estimateQuota: 0, estimateQuotaTokens: 2_000_000 }, 82);
  assert.deepEqual([free.credit, free.token], ['剩余约 0.00 积分', '约 1640000 token'], '0 积分也照常换算');
  const freeExhausted = convertParts({ free: true, estimateQuota: 0, estimateQuotaTokens: 1_252_456 }, 0);
  assert.deepEqual([freeExhausted.credit, freeExhausted.token], ['剩余约 0.00 积分', '约 0 token'], '剩余 0% 时估算按 0 显示');
  assert.deepEqual([convertParts({ estimateQuota: 500 }, 0).credit, convertParts({ estimateQuota: 500 }, 0).token], ['剩余约 0.00 积分', '未知'], '缺 token 额度时仍按未知显示');
  assert.equal(convertParts({ free: true, estimateQuota: 500, estimateQuotaTokens: 1000 }, 0).token, '约 0 token');
  assert.equal(convertParts({ estimateQuota: 0 }, 82).token, '未知');
  assert.equal(convertParts({ estimateQuota: null }, 60), null);
  assert.equal(convertParts({ estimateQuota: 500, estimateQuotaTokens: 0 }, 60).token, '未知');
  assert.equal(convertParts({ estimateQuota: 500, dayTokens: 500000, today: 250 }, 60).token, '未知', '不再用当日 token 比值换算');
});

test('免费额度用完转积分额度：配对行隐藏免费角标，没积分额度给提示并保留免费重置倒计时', () => {
  const now = 0;
  const resetAt = 18 * 60 * 60 * 1000;
  const freeRow = { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg', remainPercent: 0, resetAt, status: 'exhausted', limitResetAt: resetAt, limitReason: 6004, creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 1252456, estimatePercent: 0, estimateResetAt: resetAt, freeResetAt: resetAt, creditPercent: null };
  const paidRow = { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', freePairId: 'deepseek-v4.1-flash', remainPercent: null, resetAt: 0, status: '', creditRate: 0.11, estimatePercent: null, estimateQuota: null, limitResetAt: 0, limitReason: 0, freeResetAt: resetAt, creditPercent: null, creditQuota: null, creditQuotaTokens: null };
  const { html } = renderQuotaRows({ now, models: [freeRow, paidRow] });
  const rows = html.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 2);
  assert.doesNotMatch(rows[0], /wbs-model-quota-badge/, '免费额度用尽后收掉绿色免费角标，与模型选择列表一致');
  assert.match(rows[0], /免费额度耗尽/);
  assert.match(rows[0], /使用积分换取额度/);
  assert.equal(rows[0].includes('>额度已耗尽<'), false);
  assert.match(rows[1], /该模型额度需使用一天后达到限额后估算/, '暂时没有积分额度时给出估算提示');

  const withCredit = renderQuotaRows({ now, models: [freeRow, { ...paidRow, creditPercent: 75, creditQuota: 500, creditQuotaTokens: 800000 }] });
  const paidRows = withCredit.html.split('class="wbs-model-quota-row').slice(1);
  assert.doesNotMatch(paidRows[1], /免费额度/);
  assert.match(paidRows[1], /剩余 75%/);
  assert.match(paidRows[1], /width:75%/);
  assert.doesNotMatch(paidRows[1], /该模型额度需使用一天后达到限额后估算/);

  const creditUsing = renderQuotaRows({ now: 0, models: [{
    id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 0, resetAt: 60 * 60 * 1000, status: 'creditUsing',
    limitResetAt: 60 * 60 * 1000, limitReason: 6004, creditRate: 0, creditPercent: 100, creditQuota: 300, creditQuotaTokens: 900000, freeResetAt: 60 * 60 * 1000,
  }] }).html;
  assert.doesNotMatch(creditUsing, /免费额度/);
  assert.doesNotMatch(creditUsing, /额度已耗尽/);
  assert.match(creditUsing, /剩余 100%/);
  assert.doesNotMatch(creditUsing, /后重置/, '转积分口径不显示免费额度刷新倒计时');

  const creditUsingNoEstimate = renderQuotaRows({ now: 0, models: [{
    id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg', remainPercent: 0, resetAt: 60 * 60 * 1000, status: 'exhausted',
    creditUsing: true, creditPercent: null, creditQuota: null, creditQuotaTokens: null, freeResetAt: 60 * 60 * 1000, estimateQuota: 0, estimateQuotaTokens: 1252456,
  }] }).html;
  assert.doesNotMatch(creditUsingNoEstimate, /免费额度/);
  assert.match(creditUsingNoEstimate, /该模型额度需使用一天后达到限额后估算/);
});

test('免费额度行必须有估算：无估算显示一天提示，有估算才显示百分比与悬浮换算', () => {
  const resetAt = 10 * 60 * 60 * 1000;
  const base = { id: 'hy4.1-flash', name: 'Hy4.1 flash', freeId: 'hy4.1-flash', paidId: 'hy4.1-flash-paid', remainPercent: 100, resetAt, status: 'normal', creditRate: 0 };
  const none = renderQuotaRows({ now: 0, models: [base] });
  const rowsNone = none.html;
  assert.match(rowsNone, /wbs-model-quota-badge/, '免费额度还在但无估算时仍挂绿色角标');
  assert.match(rowsNone, /该模型额度需使用一天后达到限额后估算/);
  assert.doesNotMatch(rowsNone, /剩余 100%/);
  assert.doesNotMatch(rowsNone, /wbs-model-quota-track|data-wbs-quota-credit/);
  assert.match(rowsNone, /约 10 小时后重置/, '无估算提示仍保留右上角官方重置倒计时');

  const zeroOnly = renderQuotaRows({ now: 0, models: [{ ...base, estimateQuota: 0, estimateQuotaTokens: null }] }).html;
  assert.match(zeroOnly, /该模型额度需使用一天后达到限额后估算/);
  assert.doesNotMatch(zeroOnly, /剩余 100%|data-wbs-quota-token/);

  const estimated = renderQuotaRows({ now: 0, models: [{ ...base, estimateQuota: 0, estimateQuotaTokens: 2500000 }] }).html;
  assert.match(estimated, /剩余 100%/);
  assert.match(estimated, /width:100%/);
  assert.match(estimated, /data-wbs-quota-credit="剩余约 0\.00 积分"/);
  assert.match(estimated, /data-wbs-quota-token="约 2500000 token"/);
  assert.doesNotMatch(estimated, /该模型额度需使用一天后达到限额后估算/);

  const spent = renderQuotaRows({ now: 0, models: [{ ...base, remainPercent: 35, status: 'normal', estimateQuota: 0, estimateQuotaTokens: 2500000 }] }).html;
  assert.match(spent, /剩余 35%/);
  assert.match(spent, /data-wbs-quota-token="约 875000 token"/);

  const exhaustedNoEst = renderQuotaRows({ now: 0, models: [{ ...base, remainPercent: 0, status: 'exhausted', paidId: '' }] }).html;
  assert.match(exhaustedNoEst, /额度已耗尽/);
  assert.doesNotMatch(exhaustedNoEst, /该模型额度需使用一天后达到限额后估算|剩余 0%/, '免费额度用尽直接显示耗尽，不再提示使用一天');

  const exhaustedCredit = renderQuotaRows({ now: 0, models: [{ ...base, remainPercent: 0, status: 'exhausted', creditPercent: null }] }).html;
  assert.match(exhaustedCredit, /免费额度耗尽/);
  assert.match(exhaustedCredit, /使用积分换取额度/);
  assert.doesNotMatch(exhaustedCredit, /该模型额度需使用一天后达到限额后估算|data-wbs-quota-credit/);

  const limit6004 = renderQuotaRows({ now: 0, models: [{ ...base, remainPercent: 20, limitReason: 6004, limitResetAt: 60 * 60 * 1000, paidId: '' }] }).html;
  assert.match(limit6004, /is-exhausted/);
  assert.match(limit6004, /额度已耗尽/);
  assert.match(limit6004, /约 1 小时后重置/);
  assert.doesNotMatch(limit6004, /该模型额度需使用一天后达到限额后估算|剩余 20%|width:20%/);

  const limit6000 = renderQuotaRows({ now: 0, models: [{ ...base, remainPercent: null, limitReason: 6000, limitResetAt: 30 * 60 * 1000 }] }).html;
  assert.match(limit6000, /请求受限/);
  assert.doesNotMatch(limit6000, /该模型额度需使用一天后达到限额后估算/);
});

test('悬浮额度条数据：免费与积分两份独立额度求总额与剩余，未知档不拖垮已知档', () => {
  const sandbox = loadBlocks(makeSandbox({}), ['function usageModelQuotaNum(', 'function usageQuotaTableData(', 'function usageQuotaTableUsable(']);
  const data = sandbox.usageQuotaTableData({
    free: true, hasFreeQuota: true, freeRemainPct: 80, freeTotalTokens: 2000000,
    creditTotalForTip: 500, creditTokensForTip: 1000000, creditPctForTip: 75,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(data)), {
    total: { token: 3000000, credit: 500 },
    free: { token: 2000000, credit: 0 },
    credit: { token: 1000000, credit: 500 },
    remain: { token: 2350000, credit: 375 },
    showFree: true,
    bars: {
      free: { percent: 80, remainToken: 1600000, remainCredit: 0 },
      credit: { percent: 75, remainToken: 750000, remainCredit: 375 },
    },
  });
  // 免费额度行只在免费模型且免费未结束时展示：付费行、0% 耗尽、6004 耗尽与 creditUsing 都隐藏
  assert.equal(sandbox.usageQuotaTableData({ free: false, hasFreeQuota: true, freeRemainPct: 80, freeTotalTokens: 2000000 }).showFree, false);
  assert.equal(sandbox.usageQuotaTableData({ free: true, exhausted: true, freeRemainPct: 0, freeTotalTokens: 2000000 }).showFree, false);
  assert.equal(sandbox.usageQuotaTableData({ free: true, freeRemainPct: 20, freeTotalTokens: 2000000, limitReason: 6004, limitResetAt: 1 }).showFree, false);
  assert.equal(sandbox.usageQuotaTableData({ free: true, creditUsing: true, freeRemainPct: 80 }).showFree, false);
  const partial = sandbox.usageQuotaTableData({ free: true, hasFreeQuota: true, freeRemainPct: 50, freeTotalTokens: 1000000, creditTotalForTip: null, creditTokensForTip: null, creditPctForTip: null });
  assert.equal(partial.total.token, 1000000);
  assert.equal(partial.remain.token, 500000);
  assert.equal(partial.total.credit, null); assert.equal(partial.remain.credit, null); assert.equal(partial.credit.token, null);
  assert.equal(sandbox.usageQuotaTableUsable(partial), true);
  const ended = sandbox.usageQuotaTableData({ free: true, exhausted: true, freeRemainPct: 0, freeTotalTokens: 2000000, creditTotalForTip: null, creditTokensForTip: null, creditPctForTip: null });
  assert.equal(ended.showFree, false); assert.equal(sandbox.usageQuotaTableUsable(ended), false, '免费条隐藏且积分无估值时不弹只剩短横线的浮层');
});

test('额度行把悬浮额度条 JSON 挂到行上：有估值才挂，免费耗尽隐藏免费条，空壳不挂', () => {
  const models = [
    { id: 'm-free', freeId: 'm-free', paidId: 'm', name: 'M', remainPercent: 80, estimateQuota: 0, estimateQuotaTokens: 2000000, creditQuota: 500, creditQuotaTokens: 1000000, creditPercent: 75 },
    { id: 'm-cu', freeId: 'm-cu', paidId: 'm', name: 'M', creditUsing: true, remainPercent: 0, freeRemainPercent: 0, estimateQuota: 0, estimateQuotaTokens: 2000000, creditQuota: null, creditQuotaTokens: null, creditPercent: null },
    { id: 'm-out', freeId: 'm-out', paidId: 'm-out-p', name: 'O', remainPercent: 0, estimateQuota: 0, estimateQuotaTokens: 2000000, creditQuota: 500, creditQuotaTokens: 1000000, creditPercent: 75 },
    { id: 'n', freeId: 'n', paidId: 'n-p', name: 'N', remainPercent: 100, estimateQuota: null, estimateQuotaTokens: null },
  ];
  const html = renderQuotaRows({ models }).html;
  const rows = html.split('class="wbs-model-quota-row').slice(1);
  const details = [...html.matchAll(/data-wbs-quota-detail="([^"]+)"/g)].map((m) => JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')));
  assert.equal(details.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(details[0])), {
    total: { token: 3000000, credit: 500 },
    free: { token: 2000000, credit: 0 },
    credit: { token: 1000000, credit: 500 },
    remain: { token: 2350000, credit: 375 },
    showFree: true,
    bars: {
      free: { percent: 80, remainToken: 1600000, remainCredit: 0 },
      credit: { percent: 75, remainToken: 750000, remainCredit: 375 },
    },
  });
  assert.equal(rows[1].includes('data-wbs-quota-detail'), false, 'creditUsing 无积分估值时不挂只剩短横线的空浮层');
  assert.equal(details[1].showFree, false, '免费耗尽后不显示免费行');
});

test('换算提示挂在额度行上，无原生 title，无换算时不写空属性', () => {
  const row = { id: 'm', name: 'M', free: false, percent: null, estimatePercent: 60, estimateQuota: 500, resetAt: 0, estimateResetAt: 0, exhausted: false, limitResetAt: 0, limitReason: 0 };
  const html = rowHtml(row, { credit: '剩余约 300.00 积分', token: '约 600000 token' });
  assert.match(html, /class="wbs-model-quota-row[^"]*" data-wbs-quota-credit="剩余约 300\.00 积分" data-wbs-quota-token="约 600000 token"/);
  assert.doesNotMatch(html, / title=/);
  assert.doesNotMatch(rowHtml(row, null), /data-wbs-quota-credit/);
});

test('模型页不再有额度块，额度只在 daddy 小窗里显示', () => {
  assert.doesNotMatch(injectSource, /id="wbs-model-quota"|function renderModelQuota\(\)/);
  assert.match(injectSource, /function usageModelQuotaRowHtml\(/);
});
test('额度行两行左右配对：第一行模型图标与名称和角标，第二行进度条或提示与重置倒计时', () => {
  const stub = { usageModelRowInfo: () => ({ icon: '<svg class="mock-icon"></svg>' }) };
  const linesOf = (row) => [...rowHtml(row, null, stub).matchAll(/<div class="wbs-model-quota-line[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
  const active = linesOf({ id: 'hy4.1-flash', name: 'Hy4.1 flash', free: true, percent: 1, resetAt: 3 * 60 * 60 * 1000 + 51 * 60 * 1000, status: 'low', freeRemainPct: 1, freeTotalTokens: 2450000, estimateQuota: 0, estimateQuotaTokens: 2450000 });
  assert.equal(active.length, 2, '恰好两行，不再把重置吊在卡片右上角');
  assert.match(active[0], /wbs-session-usage-model-glyph[\s\S]*mock-icon[\s\S]*wbs-model-quota-name[^>]*>Hy4\.1 flash<[\s\S]*wbs-model-quota-badge[\s\S]*剩余 1%/);
  assert.doesNotMatch(active[0], /wbs-model-quota-reset/);
  assert.match(active[1], /wbs-model-quota-track[\s\S]*约 3 小时 51 分后重置/);
  const done = linesOf({ id: 'd', name: 'D', free: true, paidId: 'd-p', percent: 0, resetAt: 3 * 60 * 60 * 1000 + 43 * 60 * 1000, status: 'exhausted', creditPercent: null, exhausted: true, estimateQuota: 0, estimateQuotaTokens: 1252456 });
  assert.equal(done.length, 2);
  assert.doesNotMatch(done[0], /wbs-model-quota-badge/, '免费额度耗尽后角标消失，与模型列表一致');
  assert.match(done[0], /wbs-model-quota-name[^>]*>D<[\s\S]*免费额度耗尽/);
  assert.match(done[1], /使用积分换取额度[\s\S]*约 3 小时 43 分后重置/);
});
