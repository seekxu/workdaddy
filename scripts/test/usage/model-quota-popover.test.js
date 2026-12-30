'use strict';
// 小窗模型额度：当前模型单行、重置倒计时、宿主兜底、额度灯与悬浮浮层行为。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function functionBlock(marker) {
  const start = injectSource.indexOf(marker);
  assert.ok(start > 0, `缺少 ${marker}`);
  let depth = 0;
  for (let i = injectSource.indexOf('{', start); i < injectSource.length; i++) {
    if (injectSource[i] === '{') depth += 1;
    else if (injectSource[i] === '}' && --depth === 0) return injectSource.slice(start, i + 1);
  }
  throw new Error(`花括号不配对: ${marker}`);
}
function makeNodes() {
  const body = { innerHTML: '' };
  const headReset = { textContent: '', hidden: true };
  const section = { hidden: true, querySelector: (selector) => (selector === '.wbs-session-usage-quota-body' ? body : selector === '.wbs-session-usage-quota-reset' ? headReset : null) };
  const popover = { querySelector: (selector) => (selector === '.wbs-session-usage-quota' ? section : null) };
  return { popover, section, body, headReset };
}
function renderPopoverQuota(state) {
  const nodes = makeNodes();
  const rowInfoCalls = [];
  const sandbox = {
    CAPS: state.caps || {},
    isFinite, Number, String, Math, Object, Array, Date, WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => value, fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const number = Number(value); return isFinite(number) && number >= 0 ? number : 0; }, formatUsageTokens: (value) => String(Math.round(value || 0)), esc: String, escAttr: String,
    usageModelRowInfo: (item) => { rowInfoCalls.push(item); return { icon: '<svg class="mock-model-icon"></svg>' }; },
    api: () => ({ then() { return this; }, catch() { return this; } }), usageProviderBridge: () => sandbox.__bridge, __bridge: state.bridge || null,
    wbsUsagePlacement: (key) => (state.placement && state.placement[key]) || 'pop',
    conversationUsage: { popover: nodes.popover, modelOfficial: state.official || null, configuring: !!state.configuring, quotaHasRows: true },
  };
  vm.createContext(sandbox);
  const helpersStart = injectSource.indexOf('function usageModelFreeQuota(');
  const helpersEnd = injectSource.indexOf('function usageOfficialContext(');
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart);
  vm.runInContext(injectSource.slice(helpersStart, helpersEnd), sandbox);
  for (const marker of ['function usageModelQuotaNum(', 'function usageModelQuotaRows(', 'function usageQuotaTableData(', 'function usageQuotaTableUsable(', 'function usageQuotaHasEstimate(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(',
    'function usageModelQuotaModelHtml(', 'function usageModelQuotaRowHtml(', 'function usagePopoverQuotaKey(', 'function usagePopoverQuotaRows(', 'function renderUsagePopoverQuota(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: state.models || [], account: state.account || null, pending: false };
  sandbox.renderUsagePopoverQuota();
  return Object.assign(nodes, { sandbox, rowInfoCalls });
}
function quotaLights(models) {
  const sandbox = { isFinite, Number, String, Math, Object, Array, Date, WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => value, api: () => ({ then() { return this; }, catch() { return this; } }) };
  vm.createContext(sandbox);
  for (const marker of ['function usageModelQuotaNum(', 'function usageModelQuotaRows(', 'function usagePopoverQuotaKey(', 'function usageModelQuotaLightFor(', 'function usageModelQuotaLightLabel(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: models || [], account: null, pending: false };
  return { kind: (id) => sandbox.usageModelQuotaLightFor(id), label: (id) => sandbox.usageModelQuotaLightLabel(sandbox.usageModelQuotaLightFor(id)) };
}
const now = Date.now();
test('小窗只显示当前模型一行，无数据时给出提示且不展示账户积分', () => {
  const models = [
    { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, todayCredits: 12 },
    { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 74, resetAt: now + 3 * 60 * 60 * 1000, status: 'normal', creditRate: 0 },
    { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, limitResetAt: now + 30 * 60 * 1000, limitReason: 6000 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, estimateQuota: 500, estimateUsed: 300, estimatePercent: 40 },
  ];
  const { body, rowInfoCalls } = renderPopoverQuota({ official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' }, models, account: { credits: 1234.5, todayCredits: 88.8 } });
  const rows = body.innerHTML.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^ is-current"/);
  assert.match(rows[0], /wbs-session-usage-model-glyph[\s\S]*mock-model-icon[\s\S]*wbs-model-quota-name[^>]*>Hy4 flash</, '额度行显示与模型选择一致的图标和模型名');
  assert.deepEqual([rowInfoCalls[0].modelId, rowInfoCalls[0].modelName], ['hy4flash-free', 'Hy4 flash'], '图标与模型选择同源 usageModelRowInfo');
  assert.match(rows[0], /该模型额度需使用一天后达到限额后估算/, '免费行没有估算时显示一天提示');
  assert.equal(rows[0].includes('剩余 74%'), false);
  for (const hidden of ['Kimi-K3', 'DeepSeek-V4.1-Flash', '积分']) assert.equal(body.innerHTML.includes(hidden), false, `非当前模型或积分不应进入小窗: ${hidden}`);

  const empty = renderPopoverQuota({
    official: { modelId: 'kimi-k3-1', modelName: 'Kimi-K3' },
    models: [{ id: 'a', name: 'Model A', estimatePercent: 80, estimateQuota: 100 }, { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62 }],
  });
  const only = empty.body.innerHTML;
  assert.equal(only.split('class="wbs-model-quota-row').slice(1).length, 1);
  assert.match(only, /wbs-model-quota-name[^>]*>Kimi-K3</, '当前模型名显示在额度行');
  assert.match(only, /该模型额度需使用一天后达到限额后估算/);
  assert.equal(only.includes('Model A'), false);
});
test('免费额度用完转积分：选中付费配对模型无积分额度时给估算提示并保留免费重置倒计时', () => {
  const resetAt = now + 18 * 60 * 60 * 1000;
  const freeRow = { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg', remainPercent: 0, resetAt, status: 'exhausted', limitResetAt: resetAt, limitReason: 6004, creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 1252456, estimatePercent: 0, estimateResetAt: resetAt, freeResetAt: resetAt, creditPercent: null };
  const paidRow = { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', freePairId: 'deepseek-v4.1-flash', remainPercent: null, resetAt: 0, status: '', creditRate: 0.11, estimatePercent: null, estimateQuota: null, limitResetAt: 0, limitReason: 0, freeResetAt: resetAt, creditPercent: null, creditQuota: null, creditQuotaTokens: null };
  const models = [freeRow, paidRow];
  const paid = renderPopoverQuota({ official: { modelId: 'deepseek-v4.1-flash-sg', modelName: 'DeepSeek-V4.1-Flash' }, models });
  assert.equal(paid.body.innerHTML.includes('免费额度'), false, '花积分时不显示免费额度角标');
  assert.equal(paid.body.innerHTML.includes('剩余 100%'), false, '没有积分额度时不假装满额');
  assert.match(paid.body.innerHTML, /该模型额度需使用一天后达到限额后估算/, '暂时没有积分额度时给出估算提示');
  assert.doesNotMatch(paid.body.innerHTML, /后重置/, '花积分后不显示免费额度刷新倒计时');
  assert.equal(paid.headReset.hidden, true, '不再单独吊在卡片右上角');

  const free = renderPopoverQuota({ official: { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' }, models });
  assert.equal(free.body.innerHTML.includes('wbs-model-quota-badge'), false, '免费额度耗尽后绿色角标同步消失，与模型列表一致');
  assert.match(free.body.innerHTML, /免费额度耗尽/);
  assert.match(free.body.innerHTML, /使用积分换取额度/);
  assert.equal(free.body.innerHTML.includes('>额度已耗尽<'), false, '免费额度耗尽但还能花积分时不显示整体额度已耗尽');
  assert.match(free.body.innerHTML, /data-wbs-quota-credit="剩余约 0\.00 积分"/, '免费额度耗尽时剩余估算按 0 显示');
  assert.match(free.body.innerHTML, /data-wbs-quota-token="约 0 token"/);
  assert.match(free.body.innerHTML, /约 18 小时后重置/);
  assert.equal(free.headReset.hidden, true);

  const lights = quotaLights(models);
  assert.equal(lights.kind('deepseek-v4.1-flash'), 'out', '免费额度耗尽仍是免费口径的耗尽灯');
  assert.equal(lights.kind('deepseek-v4.1-flash-sg'), 'off', '暂时没有积分额度时不亮灯');

  const withEstimate = [freeRow, { ...paidRow, creditPercent: 75, creditQuota: 500, creditQuotaTokens: 800000 }];
  const paidEst = renderPopoverQuota({ official: { modelId: 'deepseek-v4.1-flash-sg', modelName: 'DeepSeek-V4.1-Flash' }, models: withEstimate });
  assert.equal(paidEst.body.innerHTML.includes('免费额度'), false);
  assert.match(paidEst.body.innerHTML, /剩余 75%/);
  assert.match(paidEst.body.innerHTML, /width:75%/);
  assert.match(paidEst.body.innerHTML, /data-wbs-quota-credit="剩余约 375\.00 积分"/);
  assert.match(paidEst.body.innerHTML, /data-wbs-quota-token="约 600000 token"/);
  assert.equal(quotaLights(withEstimate).kind('deepseek-v4.1-flash-sg'), 'ok');
});
test('免费额度耗尽提示花积分 积分额度也耗尽才显示额度已耗尽', () => {
  const resetAt = now + 60 * 60 * 1000;
  const models = [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg', remainPercent: 0, resetAt, status: 'exhausted', limitResetAt: resetAt, limitReason: 6004, creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 1252456, estimatePercent: 0, estimateResetAt: resetAt, freeResetAt: resetAt, creditPercent: 0 },
    { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', freePairId: 'deepseek-v4.1-flash', remainPercent: null, resetAt: 0, status: '', creditRate: 0.11, estimatePercent: null, estimateQuota: null, limitResetAt: resetAt, limitReason: 6004, freeResetAt: resetAt, creditPercent: 0 },
  ];
  const paid = renderPopoverQuota({ official: { modelId: 'deepseek-v4.1-flash-sg', modelName: 'DeepSeek-V4.1-Flash' }, models });
  assert.match(paid.body.innerHTML, /额度已耗尽/, '积分额度也耗尽才显示整体额度已耗尽');
  assert.equal(paid.body.innerHTML.includes('免费额度耗尽'), false);
  assert.match(paid.body.innerHTML, /约 60 分钟后重置/);
  assert.equal(paid.headReset.hidden, true);

  const free = renderPopoverQuota({ official: { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' }, models });
  assert.match(free.body.innerHTML, /额度已耗尽/, '积分额度也耗尽时免费行不再提示还能花积分');
  assert.equal(free.body.innerHTML.includes('使用积分换取额度'), false);

  const pureFree = renderPopoverQuota({
    official: { modelId: 'free-only', modelName: 'Free Only' },
    models: [{ id: 'free-only', name: 'Free Only', freeId: 'free-only', remainPercent: 0, resetAt, status: 'exhausted', limitResetAt: resetAt, limitReason: 6004, creditRate: 0 }],
  });
  assert.match(pureFree.body.innerHTML, /额度已耗尽/, '没有付费配对模型的免费行用完就是额度已耗尽');
  assert.equal(pureFree.body.innerHTML.includes('使用积分换取额度'), false);
});
test('四产品共用同一套额度行与悬浮换算 不按产品分叉', () => {
  const { PROFILES } = require('../../profiles.js');
  const start = injectSource.indexOf('function usageModelQuotaRows()');
  const end = injectSource.indexOf('function renderUsagePopoverQuota(', start);
  assert.ok(start > 0 && end > start, '额度行与悬浮换算源码段必须可定位');
  const shared = injectSource.slice(start, end).replace(/\/\/[^\n]*/g, '');
  for (const token of ['CAPS', 'PROFILE', 'nativeComposer', 'codebuddy', 'workbuddy']) {
    assert.equal(shared.toLowerCase().includes(token.toLowerCase()), false, `额度行与悬浮逻辑不能按产品分叉: ${token}`);
  }
  const resetAt = now + 60 * 60 * 1000;
  const models = [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg', remainPercent: 0, resetAt, status: 'exhausted', limitResetAt: resetAt, limitReason: 6004, creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 1252456, estimatePercent: 0, estimateResetAt: resetAt, freeResetAt: resetAt, creditPercent: 75 },
    { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', freePairId: 'deepseek-v4.1-flash', remainPercent: null, resetAt: 0, status: '', creditRate: 0.11, estimatePercent: null, estimateQuota: null, limitResetAt: 0, limitReason: 0, freeResetAt: resetAt, creditPercent: 75, creditQuota: 500, creditQuotaTokens: 800000 },
  ];
  const outputs = [];
  for (const id of Object.keys(PROFILES)) {
    const caps = PROFILES[id].capabilities;
    const free = renderPopoverQuota({ caps, official: { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' }, models });
    const paid = renderPopoverQuota({ caps, official: { modelId: 'deepseek-v4.1-flash-sg', modelName: 'DeepSeek-V4.1-Flash' }, models });
    assert.match(free.body.innerHTML, /data-wbs-quota-credit="剩余约 0\.00 积分"/, `${id} 免费额度可悬浮查看且耗尽为 0`);
    assert.match(free.body.innerHTML, /data-wbs-quota-token="约 0 token"/);
    assert.match(free.body.innerHTML, /免费额度耗尽/);
    assert.match(free.body.innerHTML, /使用积分换取额度/);
    assert.match(paid.body.innerHTML, /剩余 75%/, `${id} 花积分行使用独立积分额度`);
    assert.match(paid.body.innerHTML, /data-wbs-quota-credit="剩余约 375\.00 积分"/, `${id} 积分额度可悬浮查看`);
    assert.equal(paid.body.innerHTML.includes('免费额度'), false, `${id} 花积分不显示免费额度角标`);
    outputs.push(free.body.innerHTML + '|' + paid.body.innerHTML);
  }
  const noEstModels = [{ id: 'hy4.1-flash', name: 'Hy4.1 flash', freeId: 'hy4.1-flash', paidId: 'hy4.1-flash-paid', remainPercent: 100, resetAt, status: 'normal', creditRate: 0, estimateQuota: null, estimateQuotaTokens: null }];
  const estModels = [{ ...noEstModels[0], estimateQuota: 0, estimateQuotaTokens: 2000000 }];
  for (const id of Object.keys(PROFILES)) {
    const caps = PROFILES[id].capabilities;
    const noEst = renderPopoverQuota({ caps, official: { modelId: 'hy4.1-flash', modelName: 'Hy4.1 flash' }, models: noEstModels });
    const withEst = renderPopoverQuota({ caps, official: { modelId: 'hy4.1-flash', modelName: 'Hy4.1 flash' }, models: estModels });
    assert.match(noEst.body.innerHTML, /该模型额度需使用一天后达到限额后估算/, id + ' 免费行无估算显示一天提示');
    assert.equal(noEst.body.innerHTML.includes('剩余 100%'), false, id + ' 免费行无估算不裸显百分比');
    assert.match(noEst.body.innerHTML, /约 60 分钟后重置/, id + ' 免费行无估算仍显示官方重置倒计时');
    assert.match(withEst.body.innerHTML, /剩余 100%/, id + ' 免费行有估算正常显示百分比');
    assert.match(withEst.body.innerHTML, /data-wbs-quota-token="约 2000000 token"/, id + ' 免费行有估算可悬浮看 token');
    assert.equal(withEst.body.innerHTML.includes('该模型额度需使用一天后达到限额后估算'), false);
    outputs.push(noEst.body.innerHTML + '|' + withEst.body.innerHTML);
  }
  assert.equal(new Set(outputs).size, 2, '四产品两组场景各自完全一致');
  const clone = renderPopoverQuota({ official: { modelId: 'paid-x', modelName: 'X' }, models: [{ id: 'free-x', name: 'X', freeId: 'free-x', paidId: 'paid-x', remainPercent: 0, resetAt, status: 'exhausted', limitResetAt: resetAt, limitReason: 6004, creditRate: 0, estimateQuota: 0, estimateQuotaTokens: 1252456, estimatePercent: 0, estimateResetAt: resetAt, creditPercent: 75, creditQuota: 500, creditQuotaTokens: 800000 }] });
  assert.deepEqual([clone.sandbox.usagePopoverQuotaRows({ modelId: 'paid-x' }, now)[0].limitReason, clone.body.innerHTML.includes('额度已耗尽')], [0, false], '免费行克隆的积分行不继承 6004 限流');
  assert.match(clone.body.innerHTML, /剩余 75%/, '克隆积分行展示积分额度进度'); });
test('重置倒计时只在 6004 或免费官方刷新时刻生效，6000 与过期时刻不显示', () => {
  const busy = renderPopoverQuota({
    official: { modelId: 'kimi-k3-1', modelName: 'Kimi-K3' },
    models: [{ id: 'kimi-k3-1', name: 'Kimi-K3', limitResetAt: now + 30 * 60 * 1000, limitReason: 6000 }],
  });
  assert.match(busy.body.innerHTML, /请求受限/);
  assert.equal(busy.headReset.hidden, true);
  assert.equal(busy.headReset.textContent, '');
  assert.equal(busy.body.innerHTML.includes('约 30 分钟后重置'), false);

  const paid = renderPopoverQuota({
    official: { modelId: 'glm-5.4', modelName: 'GLM-5.4' },
    models: [{ id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, estimatePercent: 60, estimateResetAt: now + 20 * 60 * 60 * 1000, limitResetAt: now + 45 * 60 * 1000, limitReason: 6004 }],
  });
  assert.equal(paid.headReset.hidden, true);
  assert.match(paid.body.innerHTML, /约 45 分钟后重置/);

  const free = renderPopoverQuota({
    official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' },
    models: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 36, resetAt: now + 90 * 60 * 1000, status: 'low', estimateResetAt: now + 20 * 60 * 60 * 1000, estimateQuota: 0, estimateQuotaTokens: 1000000 }],
  });
  assert.equal(free.headReset.hidden, true);
  assert.match(free.body.innerHTML, /约 1 小时 30 分后重置/);
  assert.equal(free.body.innerHTML.includes('约 20 小时后重置'), false);
  assert.match(free.body.innerHTML, /剩余 36%/);

  const cleared = renderPopoverQuota({ official: { modelId: 'glm-5.4', modelName: 'GLM-5.4' }, models: [{ id: 'glm-5.4', name: 'GLM-5.4', limitResetAt: now - 60 * 1000, limitReason: 6004 }] });
  assert.equal(cleared.headReset.hidden, true);
  assert.doesNotMatch(cleared.body.innerHTML, /后重置/);
  const expired = renderPopoverQuota({ official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' }, models: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 100, resetAt: now - 60 * 1000, status: 'normal' }] });
  assert.equal(expired.headReset.hidden, true);
  assert.doesNotMatch(expired.body.innerHTML, /后重置/);
});
test('整张表读不到时按宿主 freeQuota 顶一行，都没有就整块收起', () => {
  const fallback = renderPopoverQuota({ models: [], bridge: { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'low', remainPercent: 19, resetAt: now + 90 * 60 * 1000 } }] } } });
  assert.equal(fallback.section.hidden, false);
  assert.match(fallback.body.innerHTML, /该模型额度需使用一天后达到限额后估算/, '宿主 freeQuota 兜底没有估算数据时也显示一天提示');
  assert.equal(fallback.body.innerHTML.includes('剩余 19%'), false);
  assert.match(fallback.body.innerHTML, /约 1 小时 30 分后重置/);
  assert.equal(fallback.headReset.hidden, true);
  assert.equal(fallback.sandbox.conversationUsage.quotaHasRows, true);
  const empty = renderPopoverQuota({ models: [], bridge: null });
  assert.deepEqual([empty.section.hidden, empty.body.innerHTML, empty.headReset.hidden, empty.headReset.textContent, empty.sandbox.conversationUsage.quotaHasRows], [true, '', true, '', false]);
});
test('显隐关掉后整块收起，设置模式里保留置灰形态', () => {
  const models = [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 60, resetAt: 0, status: 'normal' }];
  const official = { modelId: 'hy4flash-free', modelName: 'Hy4 flash' };
  const off = renderPopoverQuota({ models, official, placement: { quota: 'off' } });
  assert.equal(off.section.hidden, true);
  assert.notEqual(off.body.innerHTML, '');
  assert.equal(renderPopoverQuota({ models, official, placement: { quota: 'off' }, configuring: true }).section.hidden, false);
  assert.equal(renderPopoverQuota({ models, official }).section.hidden, false);
});
test('模型下拉额度灯按剩余百分比分五档', () => {
  const lights = quotaLights([
    { id: 'ok-model', remainPercent: 80 }, { id: 'half-model', remainPercent: 50 }, { id: 'warn-model', remainPercent: 10 },
    { id: 'low-model', remainPercent: 9 }, { id: 'out-model', remainPercent: 0 }, { id: 'none-model' },
    { id: 'cap-model', limitResetAt: now + 60 * 1000, limitReason: 6004 }, { id: 'busy-model', limitResetAt: now + 60 * 1000, limitReason: 6000 },
  ]);
  const ids = ['ok-model', 'half-model', 'warn-model', 'low-model', 'out-model', 'none-model', 'cap-model', 'busy-model', 'missing-model'];
  assert.deepEqual(ids.map(lights.kind), ['ok', 'warn', 'warn', 'low', 'out', 'off', 'out', 'off', 'off']);
  assert.deepEqual(['ok-model', 'half-model', 'low-model', 'out-model', 'none-model'].map(lights.label), ['额度充足', '额度偏低', '额度紧张', '额度已耗尽', '额度未估算']);
});
function quotaTipSandbox() {
  const mounted = [];
  const sandbox = {
    esc: String, wbsTranslateString: (value) => value, WBS_LANGUAGE: 'zh',
    fmtCredits: (value) => Number(value).toFixed(2), formatUsageTokens: (value) => String(Math.round(value || 0)), CREDIT_ICON: '<svg class="credit-star"></svg>',
    el: (tag, cls) => ({ tagName: String(tag).toUpperCase(), className: cls, id: '', hidden: true, innerHTML: '', style: {}, attrs: {}, isConnected: true,
      setAttribute(name, value) { this.attrs[name] = value; }, getBoundingClientRect: () => ({ left: 0, top: 0, right: 306, bottom: 100, width: 306, height: 100 }) }),
    mountPersistentOverlay: (node) => { mounted.push(node); }, document: { querySelector: () => null }, window: { innerWidth: 1440, innerHeight: 900 }, conversationUsage: {},
  };
  vm.createContext(sandbox);
  for (const marker of ['function placeFloatNearRect(', 'function usageQuotaTipNode(', 'function usageQuotaTipBarsHtml(', 'function usageQuotaTipHtml(', 'function positionUsageQuotaTip(', 'function hideUsageQuotaTip(', 'function usageQuotaRowAtPointer(', 'function syncUsageQuotaTip(', 'function showUsageQuotaTip(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  return { sandbox, mounted };
}
function quotaTipRow(attrs) {
  return {
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    getBoundingClientRect: () => ({ left: 900, top: 400, right: 1040, bottom: 430, width: 140, height: 30 }),
  };
}
function quotaTipPosition(popRect, rowRect, tipRect, view) {
  const sandbox = { conversationUsage: { popover: { getBoundingClientRect: () => popRect } }, Math, Number, window: view };
  vm.createContext(sandbox);
  vm.runInContext(functionBlock('function placeFloatNearRect(') + '\n' + functionBlock('function positionUsageQuotaTip('), sandbox);
  const tip = { getBoundingClientRect: () => tipRect, style: {} };
  sandbox.positionUsageQuotaTip(tip, { getBoundingClientRect: () => rowRect });
  return tip.style;
}
const TIP_DETAIL = {
  total: { token: 3000000, credit: 500 }, free: { token: 2000000, credit: 0 },
  credit: { token: 1000000, credit: 500 }, remain: { token: 2350000, credit: 375 }, showFree: true,
  bars: {
    free: { percent: 80, remainToken: 1600000, remainCredit: 0 },
    credit: { percent: 75, remainToken: 750000, remainCredit: 375 },
  },
};
test('额度悬浮浮层用免费与积分两条额度条展示剩余 token 与积分并配独有积分图标', () => {
  const { sandbox, mounted } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-detail': JSON.stringify(TIP_DETAIL) });
  sandbox.showUsageQuotaTip(row);
  const tip = sandbox.conversationUsage.quotaTip;
  assert.equal(tip.className, 'wbs-status-popover wbs-daily-popover is-credit is-passive');
  assert.equal(mounted.length, 1);
  assert.equal(tip.hidden, false);
  const html = tip.innerHTML;
  assert.match(html, /^<div class="wbs-quota-tip-bars">/);
  assert.equal((html.match(/<div class="wbs-quota-tip-bar(?: is-exhausted)?" data-bar="/g) || []).length, 2);
  for (const label of ['免费额度', '积分额度']) assert.ok(html.includes('<span>' + label + '</span>'), '缺少额度条 ' + label);
  for (const val of ['80%', '75%', 'width:80%', 'width:75%', '1600000', '750000', '0.00', '375.00']) assert.ok(html.includes(val), '缺少数值 ' + val);
  assert.equal((html.match(/class="credit-star"/g) || []).length, 2, '两条额度条的积分值各带一个独有积分图标');
  assert.equal(/<i class="credit">|wbs-daily-manual|is-remain|background:/.test(html), false, '不铺选中白色背景也不用旧圆点图标');
  sandbox.showUsageQuotaTip(row);
  assert.equal(tip.innerHTML, html);
  sandbox.hideUsageQuotaTip();
  assert.equal(tip.hidden, true);
  assert.equal(sandbox.conversationUsage.quotaTipRow, null);
});

test('没有额度条数据或数据损坏时不弹空壳，缺项显示短横线，非免费或免费结束去掉免费额度条', () => {
  const { sandbox, mounted } = quotaTipSandbox();
  sandbox.showUsageQuotaTip(quotaTipRow({ 'data-wbs-quota-credit': '剩余约 300.00 积分' }));
  assert.equal(sandbox.conversationUsage.quotaTip, undefined);
  assert.equal(mounted.length, 0);
  sandbox.showUsageQuotaTip(quotaTipRow({ 'data-wbs-quota-detail': '{broken' }));
  assert.equal(mounted.length, 0);
  const partial = Object.assign({}, TIP_DETAIL, {
    bars: {
      free: { percent: 50, remainToken: null, remainCredit: 0 },
      credit: { percent: 75, remainToken: null, remainCredit: 300 },
    },
  });
  sandbox.showUsageQuotaTip(quotaTipRow({ 'data-wbs-quota-detail': JSON.stringify(partial) }));
  const html = sandbox.conversationUsage.quotaTip.innerHTML;
  assert.equal((html.match(/class="wbs-quota-tip-value is-unknown">-<\/span>/g) || []).length, 2, '缺失的 token 显示短横线');
  assert.equal(html.includes('未知'), false);
  assert.ok(html.includes('<b>300.00</b>') && html.includes('class="credit-star"'));
  sandbox.showUsageQuotaTip(quotaTipRow({ 'data-wbs-quota-detail': JSON.stringify(Object.assign({}, partial, { showFree: false })) }));
  const noFree = sandbox.conversationUsage.quotaTip.innerHTML;
  assert.equal(noFree.includes('免费额度'), false, '非免费模型或免费结束后不展示免费额度条');
  assert.equal((noFree.match(/data-bar="/g) || []).length, 1);
  assert.equal((noFree.match(/class="credit-star"/g) || []).length, 1);
});

test('额度浮层贴小窗外侧显示，两侧放不下时夹回视口', () => {
  const view = { innerWidth: 1440, innerHeight: 900 };
  const tip = { width: 306, height: 100 };
  const left = quotaTipPosition({ left: 1120, top: 120, right: 1360, bottom: 700 }, { left: 1140, top: 400, right: 1340, bottom: 430 }, tip, view);
  assert.equal(left.left, (1120 - 10 - 306) + 'px');
  assert.equal(left.top, '400px');
  assert.ok(parseInt(left.left, 10) + tip.width <= 1120);
  const right = quotaTipPosition({ left: 40, top: 120, right: 280, bottom: 700 }, { left: 60, top: 400, right: 260, bottom: 430 }, tip, view);
  assert.equal(right.left, (280 + 10) + 'px');
  const wide = { width: 1200, height: 100 };
  const clamped = quotaTipPosition({ left: 120, top: 120, right: 1320, bottom: 700 }, { left: 140, top: 400, right: 1340, bottom: 430 }, wide, view);
  assert.ok(parseInt(clamped.left, 10) >= 8 && parseInt(clamped.left, 10) + wide.width <= 1440 - 8);
});

test('指针离开额度行后浮层立刻收起，判定以命中测试为准', () => {
  const { sandbox } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-detail': JSON.stringify(TIP_DETAIL) });
  sandbox.conversationUsage.quotaPointer = { x: 10, y: 10 };
  sandbox.document.elementFromPoint = () => ({ closest: (selector) => (selector === '.wbs-model-quota-row' ? row : null) });
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, false);
  sandbox.document.elementFromPoint = () => ({ closest: () => null });
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true);
  assert.equal(sandbox.conversationUsage.quotaTipRow, null);
  sandbox.conversationUsage.quotaPointer = null;
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true);
});

test('进入设置模式时额度浮层收起且悬浮不再弹出', () => {
  assert.match(injectSource, /if \(on\) \{\s*closeUsageModelMenu\(\);\s*hideUsageContextGrid\(\);[\s\S]{0,160}conversationUsage\.quotaPointer = null;\s*hideUsageQuotaTip\(\);\s*\}/);
  const { sandbox } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-detail': JSON.stringify(TIP_DETAIL) });
  sandbox.conversationUsage.configuring = true;
  sandbox.showUsageQuotaTip(row);
  assert.equal(sandbox.conversationUsage.quotaTip, undefined);
  assert.ok(!sandbox.conversationUsage.quotaTipRow);
  sandbox.conversationUsage.configuring = false;
  sandbox.showUsageQuotaTip(row);
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, false);
  sandbox.conversationUsage.configuring = true;
  sandbox.hideUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true);
});

test('额度模块在排序、显隐、重绘与悬浮事件链路上已接线', () => {
  assert.match(injectSource, /var quotaSection = el\('div', 'wbs-session-usage-quota'\)/);
  assert.match(injectSource, /readUsageOrder\(USAGE_MODULE_ORDER_KEY, \['controls', 'context', 'model', 'quota'\]\)/);
  assert.match(injectSource, /renderUsageModelSelector\(popover, metrics\.official\);[\s\S]{0,80}renderUsagePopoverQuota\(metrics\.official\);/);
  assert.match(injectSource, /quota\.hidden = \(quotaOff \|\| conversationUsage\.quotaHasRows === false\) && !configuring;/);
  assert.match(injectSource, /listen\(quotaSection, 'mouseover', function \(event\) \{[\s\S]{0,200}closest\('\.wbs-model-quota-row'\)[\s\S]{0,80}showUsageQuotaTip\(row\)/);
  assert.match(injectSource, /var hit = document\.elementFromPoint\(point\.x, point\.y\);/);
  assert.match(injectSource, /closeUsageModelMenu\(\);\s*\n\s*hideUsageQuotaTip\(\);/);
  assert.doesNotMatch(injectSource, /wbs-model-quota-row[\s\S]{0,80}addEventListener\('click'/);
  assert.match(injectSource, /\.wbs-model-quota-hint\{flex-wrap:wrap[^}]*\}',[\s\S]{0,200}\.wbs-model-quota-hint>span:first-child\{[^}]*white-space:nowrap[^}]*text-overflow:ellipsis/);
  assert.match(injectSource, /\.wbs-session-usage-quota\.is-compact \.wbs-model-quota-hint\{display:none\}/);
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-quota \.wbs-model-quota-reset\{display:none\}/);
});
