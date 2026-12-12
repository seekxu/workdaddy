'use strict';

const fs = require('fs');
const path = require('path');
const { readAutomations, writeAutomations } = require('./automation.js');

const SETTINGS_FILE = 'automation-sync.json';
const ACCOUNT_SCOPE_KEY = 'x-workdaddy-account-uids';

function cleanUid(value) {
  const uid = String(value || '').trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(uid) ? uid : '';
}

function taskAccountUids(task) {
  const raw = task && task[ACCOUNT_SCOPE_KEY];
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.map(cleanUid).filter(Boolean))];
}

function taskVisibleToAccount(task, uid) {
  const scope = taskAccountUids(task);
  // Tasks written before account-aware syncing are intentionally global.
  return !scope || !scope.length || scope.includes(cleanUid(uid));
}

function scopeTaskToAccount(task, uid) {
  const accountUid = cleanUid(uid);
  if (!accountUid) return task;
  const scope = taskAccountUids(task) || [];
  if (scope.includes(accountUid)) return task;
  return { ...task, [ACCOUNT_SCOPE_KEY]: [...scope, accountUid] };
}

function isScheduledTask(task) {
  const schedule = task && task.schedule;
  return !!schedule && typeof schedule === 'object' && !Array.isArray(schedule) &&
    typeof schedule.type === 'string' && schedule.type !== 'manual';
}

function readAutomationSyncSettings(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8'));
    return {
      enabled: value && value.enabled === true,
      // 老版本只写了 enabled；缺省按「每个账号各执行一次」保持原有行为。
      officialScope: value && value.officialScope === 'once' ? 'once' : 'per-account',
      // 上一次在面板里看过官方任务列表的时间；比它更晚登记的同步组算「新增」。
      officialAckAt: Number(value && value.officialAckAt) > 0 ? Number(value.officialAckAt) : 0,
    };
  } catch (_) {
    return { enabled: false, officialScope: 'per-account', officialAckAt: 0 };
  }
}

function readBuiltinTaskIds(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, 'automation-builtins.json'), 'utf8'));
    return new Set(Object.keys(value || {}).filter((id) => value[id] === true || value[id] && value[id].managed === true));
  } catch (_) {
    return new Set();
  }
}

function writeAutomationSyncSettings(dataDir, enabled, officialScope) {
  fs.mkdirSync(dataDir, { recursive: true });
  const current = readAutomationSyncSettings(dataDir);
  // 只接受两个明确取值；缺省时保留已有设置，避免旧面板保存开关把执行范围冲掉。
  const scope = officialScope === 'once' || officialScope === 'per-account'
    ? officialScope
    : current.officialScope;
  const file = path.join(dataDir, SETTINGS_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({
    enabled: enabled === true,
    officialScope: scope,
    officialAckAt: current.officialAckAt,
  }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { enabled: enabled === true, officialScope: scope, officialAckAt: current.officialAckAt };
}

// 打开官方任务列表就算看过：把「已读水位」推到当前时间，卡片上的新增标记消失。
function markOfficialAutomationsSeen(dataDir, at) {
  const current = readAutomationSyncSettings(dataDir);
  const stamp = Number(at) > 0 ? Number(at) : Date.now();
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, SETTINGS_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({
    enabled: current.enabled,
    officialScope: current.officialScope,
    officialAckAt: stamp,
  }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { enabled: current.enabled, officialScope: current.officialScope, officialAckAt: stamp };
}

function readAccountAutomations(dataDir, uid) {
  return readAutomations(dataDir).filter((task) => taskVisibleToAccount(task, uid));
}

/** 带账号范围的任务数量；账号上下文未知时用来解释「有多少任务没有调度」。 */
function countScopedTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter((task) => {
    const scope = taskAccountUids(task);
    return !!(scope && scope.length);
  }).length;
}

/**
 * 展示用列表。账号上下文未知（currentAccount() 为空）时不能把带账号范围的任务
 * 一起隐藏：任务「消失」会被误判为数据丢失，且用户看不出原因。这里回退为
 * 「全部显示 + 明确标记」，运行/编辑仍由调用方在上下文未知时拒绝，避免以错误
 * 账号执行别人的任务。
 */
function readAccountAutomationsForDisplay(dataDir, uid) {
  const tasks = readAutomations(dataDir);
  const accountUid = cleanUid(uid);
  if (!accountUid) {
    return { tasks, accountContextUnknown: true, unscoped: tasks.length, scoped: countScopedTasks(tasks) };
  }
  return {
    tasks: tasks.filter((task) => taskVisibleToAccount(task, accountUid)),
    accountContextUnknown: false,
    unscoped: 0,
    scoped: 0,
  };
}

function syncAutomationsToAccount(dataDir, sourceUid, targetUid) {
  const source = cleanUid(sourceUid);
  const target = cleanUid(targetUid);
  if (!source || !target || source === target) return { copied: 0, skipped: 0, total: 0 };
  const tasks = readAutomations(dataDir);
  const builtinIds = readBuiltinTaskIds(dataDir);
  const sourceTasks = tasks.filter((task) => taskVisibleToAccount(task, source) && isScheduledTask(task));
  let copied = 0;
  let skipped = 0;
  const next = tasks.map((task) => {
    const scope = taskAccountUids(task);
    // Legacy/global tasks already run for the target and need no mutation.
    if (!isScheduledTask(task) || builtinIds.has(String(task.id || ''))) return task;
    // Tasks created before account-aware syncing had no scope. Treat the first
    // explicit sync as the user's request to bind that legacy task to the
    // source and destination accounts; built-ins remain global.
    if (!scope || !scope.length) {
      copied++;
      return scopeTaskToAccount(scopeTaskToAccount(task, source), target);
    }
    if (!scope.includes(source)) return task;
    if (scope.includes(target)) { skipped++; return task; }
    copied++;
    return scopeTaskToAccount(task, target);
  });
  if (copied) writeAutomations(dataDir, next);
  return { copied, skipped, total: sourceTasks.length };
}

/**
 * 共享会话池模式下的归属迁移：任务只有归属，没有副本。
 * 把带账号范围的任务整体改归目标账号（同一批记录，id、状态与执行历史不变），
 * 未设置范围的历史任务保持全局，避免凭空生成第二份任务。重复调用是幂等的。
 */
function moveAutomationsToAccount(dataDir, targetUid) {
  const target = cleanUid(targetUid);
  if (!target) return { moved: 0, total: 0 };
  const tasks = readAutomations(dataDir);
  let moved = 0;
  const next = tasks.map((task) => {
    const scope = taskAccountUids(task);
    if (!scope || !scope.length) return task;
    if (scope.length === 1 && scope[0] === target) return task;
    moved++;
    return { ...task, [ACCOUNT_SCOPE_KEY]: [target] };
  });
  if (moved) writeAutomations(dataDir, next);
  return { moved, total: tasks.length };
}

/**
 * 定时调度的账号决策。当前账号已确认且在范围内时直接执行；账号上下文未知
 * （currentAccount 为空）时，按任务范围选择一个有本地备份的账号临时切号执行，
 * 而不是把带范围的任务静默跳过。没有可用备份时返回空 uid，由调用方记录阻塞原因。
 */
function selectScheduledTaskAccount(task, currentUid, accounts = []) {
  const uid = cleanUid(currentUid);
  const scope = taskAccountUids(task);
  if (!scope || !scope.length) return { uid, scoped: false, switched: false, reason: '' };
  if (uid && scope.includes(uid)) return { uid, scoped: true, switched: false, reason: '' };
  const available = (Array.isArray(accounts) ? accounts : [])
    .filter((account) => account && account.authValid !== false && cleanUid(account.uid));
  const inScope = scope
    .map((id) => available.find((account) => cleanUid(account.uid) === id))
    .filter(Boolean);
  const chosen = inScope.find((account) => account.isPrimary === true) || inScope[0];
  if (chosen) {
    return {
      uid: cleanUid(chosen.uid),
      scoped: true,
      switched: true,
      reason: uid ? 'account-not-in-scope' : 'account-context-unknown',
    };
  }
  return { uid: '', scoped: true, switched: false, reason: 'no-scoped-account-backup' };
}

module.exports = {
  ACCOUNT_SCOPE_KEY,
  cleanUid,
  taskAccountUids,
  taskVisibleToAccount,
  isScheduledTask,
  scopeTaskToAccount,
  selectScheduledTaskAccount,
  readAutomationSyncSettings,
  writeAutomationSyncSettings,
  markOfficialAutomationsSeen,
  readAccountAutomations,
  readAccountAutomationsForDisplay,
  countScopedTasks,
  syncAutomationsToAccount,
  moveAutomationsToAccount,
};
