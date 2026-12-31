'use strict';

function normalizeAutomationModelId(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('model 必须是 1–120 字符的模型 ID');
  }
  return value.trim();
}

// Runs in WorkBuddy's renderer through CDP. The option's own onSelect is the
// complete WorkBuddy path; its DOM onClick wrapper and sessionStore setter are not.
async function selectAutomationModel({ model, conversationId, accountUid }) {
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; });
  if (!trigger) throw new Error('当前输入框没有模型选择器');

  let controller = null;
  let storageKey = null;
  let previousRaw = null;
  if (conversationId) {
    const documentRoot = document.querySelector('.cr-document[data-root-id]');
    if (!documentRoot || documentRoot.getAttribute('data-root-id') !== conversationId) throw new Error('目标会话已变化');
    controller = (window.__wbsWorkBuddyCompat?.findConversationControllers?.(document) || [])
      .find((item) => String(item.conversationId) === conversationId);
    if (!controller || controller.sessionStore.getState().isBusy) throw new Error('目标会话未挂载或正在运行');
  } else {
    const tab = document.querySelector('button.conversation-list-tab-button.active');
    if (!tab || !/^(新建任务|New Task)$/i.test((tab.getAttribute('aria-label') || tab.textContent || '').trim())) {
      throw new Error('新建任务页面已变化');
    }
    storageKey = 'cb-newtask:model:' + accountUid;
    previousRaw = window.localStorage.getItem(storageKey);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const openMenu = async () => {
    if (!document.querySelector('.cr-model-selector__popover')) trigger.click();
    for (let attempt = 0; attempt < 40; attempt++) {
      if (document.querySelectorAll('.cr-model-selector__item').length) return;
      await sleep(50);
    }
    throw new Error('模型菜单未能打开');
  };
  const options = () => Array.from(document.querySelectorAll('.cr-model-selector__item')).map((element) => {
    const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber$'));
    let fiber = fiberKey && element[fiberKey];
    for (let depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.option?.id && typeof props.onSelect === 'function') return { option: props.option, props };
    }
    return null;
  }).filter(Boolean);
  const selectedModel = () => {
    if (controller) {
      return controller.sessionStore.getState().model === model &&
        controller.config?.getConversation?.()?.configManager?.model === model;
    }
    try { return JSON.parse(window.localStorage.getItem(storageKey) || '{}').id === model; }
    catch (_) { return false; }
  };
  let previousModel = null;
  let changed = false;
  try {
    await openMenu();
    const available = options();
    previousModel = available.find((item) => item.props.isSelected)?.option.id || null;
    // Prefer the exact ID: official and custom models may share a name. Older
    // callers may omit the custom-local prefix; resolve that only as a fallback.
    const target = available.find((item) => item.option.id === model) ||
      (!model.startsWith('custom-local:') && available.find((item) => item.option.id === 'custom-local:' + model));
    if (!target) throw new Error('未知模型 ID 请从 WorkBuddy 模型列表选择有效 ID');
    if (target.option.disabled) throw new Error('指定模型当前不可用');
    if (!previousModel) throw new Error('无法确认当前模型');
    model = target.option.id;
    changed = previousModel !== model;
    if (changed) target.props.onSelect();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (selectedModel() && (!target.option.name || (trigger.innerText || trigger.textContent || '').includes(target.option.name))) {
        return { model, displayName: target.option.name || '', previousModel, changed, storageKey, previousRaw,
          selectedRaw: storageKey ? window.localStorage.getItem(storageKey) : null };
      }
      await sleep(80);
    }
    throw new Error('模型切换未确认');
  } catch (error) {
    if (changed && previousModel) {
      try {
        await openMenu();
        const original = options().find((item) => item.option.id === previousModel);
        if (!original) throw new Error('原模型选项已消失');
        original.props.onSelect();
        if (storageKey) {
          if (previousRaw === null) window.localStorage.removeItem(storageKey);
          else window.localStorage.setItem(storageKey, previousRaw);
        }
      } catch (restoreError) {
        throw new Error(error.message + ' 恢复原模型失败 ' + restoreError.message);
      }
    }
    throw error;
  } finally {
    if (document.querySelector('.cr-model-selector__popover')) trigger.click();
  }
}

function verifyAutomationModel({ model, conversationId, accountUid, displayName }) {
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => element.getBoundingClientRect().width > 0);
  if (!trigger || displayName && !(trigger.innerText || trigger.textContent || '').includes(displayName)) return false;
  if (conversationId) {
    const root = document.querySelector('.cr-document[data-root-id]');
    if (!root || root.getAttribute('data-root-id') !== conversationId) return false;
    const controller = (window.__wbsWorkBuddyCompat?.findConversationControllers?.(document) || [])
      .find((item) => String(item.conversationId) === conversationId);
    return !!controller && controller.sessionStore.getState().model === model &&
      controller.config?.getConversation?.()?.configManager?.model === model;
  }
  const tab = document.querySelector('button.conversation-list-tab-button.active');
  if (!tab || !/^(新建任务|New Task)$/i.test((tab.getAttribute('aria-label') || tab.textContent || '').trim())) return false;
  try { return JSON.parse(window.localStorage.getItem('cb-newtask:model:' + accountUid) || '{}').id === model; }
  catch (_) { return false; }
}

function restoreNewTaskModelPreference(selection) {
  try {
    const current = window.localStorage.getItem(selection.storageKey);
    let currentId = '';
    try { currentId = JSON.parse(current || '{}').id || ''; } catch (_) {}
    if (currentId !== selection.model && currentId !== selection.previousModel) return { restored: false, changed: true };
    if (selection.previousRaw === null) window.localStorage.removeItem(selection.storageKey);
    else window.localStorage.setItem(selection.storageKey, selection.previousRaw);
    return { restored: window.localStorage.getItem(selection.storageKey) === selection.previousRaw };
  } catch (_) { return { restored: false }; }
}

// 例行发送的兜底模型：官方模型目录读取失败或没有可用倍率时才使用。
const DEFAULT_ROUTINE_MODEL = 'deepseek-v4.1-flash';

function routineModelKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function routineFreeQuotaExhausted(record, now) {
  if (!record || typeof record !== 'object') return false;
  const resetAt = Number(record.resetAt) || 0;
  // 已过解封时间的限流记录不再代表当前额度耗尽。
  if (resetAt > 0 && resetAt <= now) return false;
  const status = String(record.status || '').trim().toLowerCase();
  if (status === 'exhausted' || status === 'creditusing' || status === 'pending_auth') return true;
  const remain = Number(record.remainPercent);
  return Number.isFinite(remain) && remain <= 0;
}

/**
 * 按官方模型目录选出发送模型：
 * 1. 有免费额度行时优先用免费行；官方进度显示已耗尽且未到解封时间时跳过；
 * 2. 没有可用免费额度时，在带数值积分倍率的模型里选倍率最低的（优先非免费行）；
 * 3. 目录缺失或没有可用模型时退回默认模型。
 * catalog 与 progress 均来自 daemon 的官方模型目录/进度接口，这里只做纯选择。
 */
function pickRoutineModel(catalog, options = {}) {
  const lines = Array.isArray(catalog && catalog.lines) ? catalog.lines : [];
  const models = Array.isArray(catalog && catalog.models) ? catalog.models : [];
  const progress = Array.isArray(options.progress) ? options.progress : [];
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const freeLines = [];
  for (const line of lines) {
    const freeId = String(line && line.freeId || '').trim();
    if (!freeId) continue;
    const key = routineModelKey(freeId);
    if (freeLines.some((item) => item.key === key)) continue;
    freeLines.push({ line, freeId, key });
  }
  for (const item of freeLines) {
    const record = progress.find((entry) => entry && Array.isArray(entry.models) &&
      entry.models.some((name) => routineModelKey(name) === item.key));
    if (record && routineFreeQuotaExhausted(record, now)) continue;
    const model = models.find((entry) => entry && routineModelKey(entry.id) === item.key);
    const name = String(item.line.displayName || (model && model.name) || item.freeId).trim() || item.freeId;
    return { id: item.freeId, name, source: 'free' };
  }
  const freeKeys = new Set(freeLines.map((item) => item.key));
  const rated = [];
  for (const model of models) {
    const id = String(model && model.id || '').trim();
    if (!id) continue;
    const raw = model.creditRate;
    if (raw === null || raw === undefined || raw === '') continue;
    const rate = Number(raw);
    if (!Number.isFinite(rate) || rate < 0) continue;
    rated.push({
      id,
      name: String(model.name || id).trim() || id,
      creditRate: rate,
      freeRow: freeKeys.has(routineModelKey(id)),
    });
  }
  const paid = rated.filter((item) => !item.freeRow);
  const pool = paid.length ? paid : rated;
  if (pool.length) {
    pool.sort((a, b) => a.creditRate - b.creditRate || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const chosen = pool[0];
    return { id: chosen.id, name: chosen.name, creditRate: chosen.creditRate, source: 'lowest' };
  }
  return { id: DEFAULT_ROUTINE_MODEL, name: DEFAULT_ROUTINE_MODEL, source: 'fallback' };
}

module.exports = {
  normalizeAutomationModelId,
  selectAutomationModel,
  verifyAutomationModel,
  restoreNewTaskModelPreference,
  DEFAULT_ROUTINE_MODEL,
  pickRoutineModel,
};
