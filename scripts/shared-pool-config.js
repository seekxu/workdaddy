'use strict';

// 共享会话池配置与工作区路径索引；由 auto-copy-config.js 注入元数据读写依赖。
function createSharedPoolConfig(deps) {
  const { path, readMeta, writeMeta, ensureAutoCopyMeta } = deps;
// ===== 共享会话池设置 =====
// 池模式下所有账号共用同一批物理会话，切换账号只转移 user_id。设置保存在
// meta.sharedSessionPool；关闭开关不改动任何会话数据，只停止后续归属转移。
function normalizeSharedSessionPool(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const deduped = value.deduped && typeof value.deduped === 'object' && !Array.isArray(value.deduped) ? value.deduped : {};
  const count = (item) => {
    const number = Number(item);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
  };
  return {
    enabled: value.enabled === true,
    enabledAt: count(value.enabledAt) || null,
    disabledAt: count(value.disabledAt) || null,
    backupDir: typeof value.backupDir === 'string' ? value.backupDir : '',
    autoCopyAllDisabled: value.autoCopyAllDisabled === true,
    deduped: {
      removed: count(deduped.removed),
      kept: count(deduped.kept),
      branches: count(deduped.branches),
      freedBytes: count(deduped.freedBytes),
      at: count(deduped.at) || null,
    },
  };
}

function readSharedSessionPool(dataDir) {
  const meta = readMeta(dataDir);
  return normalizeSharedSessionPool(meta.sharedSessionPool);
}

function writeSharedSessionPool(dataDir, patch, options = {}) {
  const meta = readMeta(dataDir);
  const current = normalizeSharedSessionPool(meta.sharedSessionPool);
  const next = normalizeSharedSessionPool(Object.assign({}, current, patch || {}));
  meta.sharedSessionPool = next;
  // 池开关与「关掉全量镜像」必须一次写盘：分两次写，崩在中间会得到
  // 共享池未开启 + 同步档位已关，既不是旧值也不是新值，用户再点一次开启
  // 就会在错误假设上重跑一遍备份与去重。
  const autoCopy = options.autoCopy;
  if (autoCopy && (autoCopy.mode !== undefined || autoCopy.allSessions !== undefined)) {
    if (autoCopy.mode !== undefined && autoCopy.mode !== 'off' && autoCopy.mode !== 'session') {
      throw new Error('无效的同步模式');
    }
    const config = ensureAutoCopyMeta(meta);
    if (autoCopy.mode !== undefined) {
      config.mode = autoCopy.mode;
      config.modeChosen = true;
    }
    if (autoCopy.allSessions !== undefined) config.allSessions = autoCopy.allSessions === true;
  }
  // 开池时把「连接」一次清干净：池模式下所有账号共用一份，逐会话名单、工作区
  // 目标、默认名单与显式断开标记都没有意义；留着会在关池后突然按旧名单复制。
  // 所有 lineage 一并回到「已连接」，池里的语义就是全部会话连到全部账号，
  // 不能留下几条 enabled:false 让图上看成「这条还没连」。与开关同一份 meta、
  // 同一次写盘，崩在中间也不会留下「池开了、连接还在」。
  if (options.resetConnections === true) {
    const config = ensureAutoCopyMeta(meta);
    config.targets.default = null;
    config.targets.workspaces = {};
    config.targets.sessions = {};
    for (const lineage of Object.values(config.sessions)) {
      if (!lineage || typeof lineage !== 'object') continue;
      delete lineage.userDisabled;
      lineage.enabled = true;
    }
  }
  writeMeta(dataDir, meta);
  return next;
}

/** 使用稳定路径键，不要求路径当前存在（空间可能已被移动或卸载）。 */
function canonicalWorkspace(cwd) {
  let value = String(cwd || '').trim();
  if (!value) return '';
  value = value.replace(/\\/g, '/');
  value = path.posix.normalize(value);
  if (value === '.') return '';
  if (value.length > 1) value = value.replace(/\/+$/, '');
  // Windows filesystem matching is case-insensitive, but this key is also
  // displayed to users and must retain WorkBuddy's original path spelling.
  return value;
}

// 匹配键统一小写：Windows 下 D:\Proj 与 d:\proj 是同一目录；写盘仍保留原拼写。
function workspaceMatchKey(cwd) {
  return canonicalWorkspace(cwd).toLowerCase();
}

// 动态对象键（会话 id/lineage/工作区键）禁止原型链保留名，避免写入时污染原型。
function isUnsafeObjectKey(value) {
  const key = String(value == null ? '' : value);
  return key === '__proto__' || key === 'prototype' || key === 'constructor';
}

function hasOwnKey(object, key) {
  return !!object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key);
}

// 在已有工作区键里按大小写不敏感查找实际存储拼写，查找/更新/删除共用同一口径。
function findWorkspaceEntryKey(workspaces, workspace) {
  if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) return '';
  const canonical = canonicalWorkspace(workspace);
  if (!canonical || isUnsafeObjectKey(canonical)) return '';
  if (hasOwnKey(workspaces, canonical)) return canonical;
  const matchKey = canonical.toLowerCase();
  for (const key of Object.keys(workspaces)) {
    if (isUnsafeObjectKey(key)) continue;
    if (canonicalWorkspace(key).toLowerCase() === matchKey) return key;
  }
  return '';
}

// 官方 WorkBuddy 的「空间」（spaces 表）是会话分组的唯一来源：name 是侧边栏
// 显示名，create_folder_path / space_folders 只是实际目录，不能拿来当分组标题。
// 这里把空间表整理成「按 id 取元数据 + 按目录反查 id」的索引，供会话列表使用；
// 旧版本或 CodeDaddy 没有 spaces 表时返回空索引，调用方退回按 cwd 分组。
// 目录键用 canonicalWorkspace 归一（D:\x 与 D:/x 是同一个空间），Windows 大小写
// 不敏感，所以查找键统一小写；name 保留原始拼写用于显示。
function spacePathKey(value) {
  return canonicalWorkspace(value).toLowerCase();
}

function emptySpaceIndex() {
  return { supported: false, byId: Object.create(null), byPath: new Map() };
}

function buildSpaceIndex(spaces, folders) {
  const byId = Object.create(null);
  const byPath = new Map();
  // 空间没有会话时也要能显示（用户要求「空分组也列出」），所以要保留一个可读的
  // 实际目录用于悬停提示。优先级：空间自身目录 → 关联目录(space_folders) → 官方
  // 管理目录，最后这个只是兜底，不能当主标题。
  const createPathById = Object.create(null);
  const folderCountById = Object.create(null);
  // 同一台机器上多个账号的工作目录可能完全相同（共享项目），同名目录在不同账号
  // 下可能是不同的空间。路径映射按 uid 分域，另保留一份无 uid 的全局映射给没有
  // user_id 的历史行兜底。
  const addPath = (value, id, uid) => {
    const key = spacePathKey(value);
    if (!key) return;
    const scoped = uid + '::' + key;
    if (!byPath.has(scoped)) byPath.set(scoped, id);
    if (!byPath.has('::' + key)) byPath.set('::' + key, id);
  };
  (Array.isArray(spaces) ? spaces : []).forEach((space) => {
    const id = String((space && space.id) || '').trim();
    if (!id) return;
    const uid = String((space && space.user_id) || '').trim();
    byId[id] = {
      id,
      uid,
      name: String((space && space.name) || '').trim(),
      order: Number(space && space.sort_order) || 0,
      pinned: Number(space && space.pinned) === 1,
      path: String((space && space.primary_folder_path) || '').trim(),
      sourceKind: String((space && space.source_kind) || '').trim(),
      folderCount: 0,
    };
    createPathById[id] = String((space && space.create_folder_path) || '').trim();
    addPath(space && space.primary_folder_path, id, uid);
    addPath(space && space.create_folder_path, id, uid);
  });
  (Array.isArray(folders) ? folders : []).forEach((folder) => {
    const id = String((folder && folder.space_id) || '').trim();
    if (!byId[id]) return;
    folderCountById[id] = (folderCountById[id] || 0) + 1;
    const folderPath = String((folder && folder.path) || '').trim();
    if (!byId[id].path && folderPath) byId[id].path = folderPath;
    addPath(folder && folder.path, id, byId[id].uid);
  });
  Object.keys(byId).forEach((id) => {
    if (!byId[id].path) byId[id].path = createPathById[id] || '';
    byId[id].folderCount = folderCountById[id] || 0;
  });
  return { supported: true, byId, byPath };
}

// WorkBuddy 侧边栏的显示口径：deleted_at/status 之外还会隐藏「没有关联目录、
// 也没有会话的 seed 空壳空间」。WorkDaddy 若原样列出这些空间，就会出现客户端
// 已经看不到、这边还留着一堆空分组的问题。
function isHiddenEmptySeedSpace(space) {
  if (!space) return false;
  const sourceKind = String(space.sourceKind || space.source_kind || '').trim();
  if (sourceKind !== 'seed') return false;
  if (Number(space.folderCount || 0) > 0) return false;
  if (Number(space.sessionCount || 0) > 0) return false;
  return !space.pinned;
}

// 优先用官方会话行上的 space_id；老会话没有这个字段时按 cwd 反查空间目录。
// 反查必须严格按账号分域：本账号没有登记这个目录时不能借用别的账号的空间，
// 否则 B 账号的会话会显示成 A 账号的空间名（多账号共用项目目录时必然踩到）。
// 只有完全没有 user_id 的历史行才允许走全局兜底。
function resolveSessionSpace(row, index) {
  if (!row || !index) return null;
  const direct = String(row.space_id || '').trim();
  // 官方 space_id 是权威归属：即使目录与账号映射不一致也以它为准。
  if (direct && index.byId[direct]) return index.byId[direct];
  if (!index.byPath) return null;
  const key = spacePathKey(row.cwd);
  if (!key) return null;
  const uid = String(row.user_id || '').trim();
  if (uid) {
    const scoped = index.byPath.get(uid + '::' + key);
    const hit = scoped && index.byId[scoped];
    // 映射里可能残留别的账号的空间 id（历史数据 / 迁移），命中后仍要核对归属。
    return hit && (!hit.uid || hit.uid === uid) ? hit : null;
  }
  const fallback = index.byPath.get('::' + key);
  return fallback && index.byId[fallback] ? index.byId[fallback] : null;
}
  return {
    normalizeSharedSessionPool,
    readSharedSessionPool,
    writeSharedSessionPool,
    canonicalWorkspace,
    workspaceMatchKey,
    isUnsafeObjectKey,
    hasOwnKey,
    findWorkspaceEntryKey,
    spacePathKey,
    emptySpaceIndex,
    buildSpaceIndex,
    isHiddenEmptySeedSpace,
    resolveSessionSpace,
  };
}

module.exports = { createSharedPoolConfig };
