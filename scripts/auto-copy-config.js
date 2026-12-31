'use strict';

const { createSharedPoolConfig } = require('./shared-pool-config.js');

// 共享会话池配置、工作区索引与自动复制台账。
// 由 lib.js 注入元数据读写依赖，保持 lib.js 的公开导出不变。
function createAutoCopyConfig(deps) {
const { fs, path, crypto, metaFile, readMeta, writeMeta } = deps;
const sharedPoolConfig = createSharedPoolConfig({ path, readMeta, writeMeta, ensureAutoCopyMeta });
const {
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
} = sharedPoolConfig;

// 目标账号名单：null 表示全部已登录账号，数组（含空数组）表示明确名单。
// 数组去重、去空串、只留字符串，保证读回来的值与写入时的语义一致。
function normalizeAutoCopyTargetUids(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const list = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const uid = item.trim();
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    list.push(uid);
  }
  return list;
}

// 三档只存两档：pool 由 sharedSessionPoolEnabled 表达，配置里只有 off/session。
function normalizeAutoCopyMode(value) {
  return value === 'session' ? 'session' : 'off';
}

function normalizeAutoCopyTargets(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const workspaces = {};
  const sessions = {};
  const wsSrc = src.workspaces && typeof src.workspaces === 'object' && !Array.isArray(src.workspaces) ? src.workspaces : {};
  for (const rawKey of Object.keys(wsSrc)) {
    const canonical = canonicalWorkspace(rawKey);
    if (!canonical || isUnsafeObjectKey(canonical)) continue;
    const storageKey = findWorkspaceEntryKey(workspaces, canonical) || canonical;
    // null 是显式「全部账号」的哨兵：键还在表示这一层自己定了，不再继承父级。
    // 旧格式没写过 null，只有数组，读到未知值仍按原逻辑丢弃。
    if (wsSrc[rawKey] === null) { workspaces[storageKey] = null; continue; }
    const uids = normalizeAutoCopyTargetUids(wsSrc[rawKey]);
    if (uids) workspaces[storageKey] = uids;
  }
  const sessionSrc = src.sessions && typeof src.sessions === 'object' && !Array.isArray(src.sessions) ? src.sessions : {};
  for (const lineageId of Object.keys(sessionSrc)) {
    const key = String(lineageId || '').trim();
    if (!key || isUnsafeObjectKey(key)) continue;
    if (sessionSrc[lineageId] === null) { sessions[key] = null; continue; }
    const uids = normalizeAutoCopyTargetUids(sessionSrc[lineageId]);
    if (uids) sessions[key] = uids;
  }
  return {
    default: normalizeAutoCopyTargetUids(src.default),
    workspaces,
    sessions,
  };
}

function cloneAutoCopyTargets(value) {
  return normalizeAutoCopyTargets(value);
}

// version 2 的判定只看这四个集合字段；mode/targets 是后补字段，补齐时不升 version，
// 已有规则一律保留，避免为了加字段把用户配置整个重建。
function isCurrentAutoCopyMeta(value) {
  return !!(value && value.version === 2 && value.sessions && value.sessionIndex && value.workspaces && value.copies);
}

// 「是否已有可用规则」只做判定，不改写：v2 的线图与 v1 的 uid 分桶都只看顶层有没有条目，
// 用来给缺失的 modeChosen 补默认值（有规则的老用户不可能还没做过首次选择）。
function hasAutoCopyRules(config) {
  if (!config || typeof config !== 'object') return false;
  if (config.allSessions === true) return true;
  const sessions = config.sessions && typeof config.sessions === 'object' && !Array.isArray(config.sessions) ? config.sessions : null;
  const workspaces = config.workspaces && typeof config.workspaces === 'object' && !Array.isArray(config.workspaces) ? config.workspaces : null;
  return !!(sessions && Object.keys(sessions).length) || !!(workspaces && Object.keys(workspaces).length);
}

function ensureAutoCopyMeta(meta) {
  const current = meta.autoCopy;
  if (isCurrentAutoCopyMeta(current)) {
    if (current.mode !== 'off' && current.mode !== 'session') current.mode = 'off';
    // modeChosen 记录「用户做过首次同步方式选择」，缺省时按「是否已有可用规则」补：
    // 升级前已经配过全量档或名单/工作区规则的老用户显然选过了，补成 false 会让
    // 他们一进会话页就被弹首次进入的卡片。
    if (typeof current.modeChosen !== 'boolean') current.modeChosen = hasAutoCopyRules(current);
    const targets = current.targets && typeof current.targets === 'object' && !Array.isArray(current.targets)
      ? current.targets
      : (current.targets = {});
    if (!Object.prototype.hasOwnProperty.call(targets, 'default') || (targets.default !== null && !Array.isArray(targets.default))) targets.default = null;
    if (!targets.workspaces || typeof targets.workspaces !== 'object' || Array.isArray(targets.workspaces)) targets.workspaces = {};
    if (!targets.sessions || typeof targets.sessions !== 'object' || Array.isArray(targets.sessions)) targets.sessions = {};
    return current;
  }

  // 1.0.15 stored rules under sourceUid. Convert them once to global session lineages
  // and global workspace paths so a migration/copy keeps the same shared identity.
  const legacy = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const next = { version: 2, allSessions: false, mode: 'off', modeChosen: false, targets: { default: null, workspaces: {}, sessions: {} }, sessions: {}, sessionIndex: {}, workspaces: {}, copies: {} };
  // 重建分支也要保住已写的同步设置，否则重建会把档位与目标账号清掉。
  if (legacy.mode === 'session') next.mode = 'session';
  // 旧格式没有 modeChosen：只要带 legacy 规则就视为选过，否则升级后会再弹一次卡片。
  if (legacy.modeChosen === true || hasAutoCopyRules(legacy)) next.modeChosen = true;
  if (legacy.targets) next.targets = normalizeAutoCopyTargets(legacy.targets);
  // 重建会把所有 lineageId 重新生成，旧 targets.sessions 的键（lineageId）
  // 全部失效；留着只会是一批永远解析不到的孤儿键，直接清空。
  // targets.default 与 targets.workspaces 按账号/路径取值，与 lineage 无关，保留。
  next.targets.sessions = {};
  const legacySessions = legacy.sessions && typeof legacy.sessions === 'object' ? legacy.sessions : {};
  for (const sourceUid of Object.keys(legacySessions)) {
    if (isUnsafeObjectKey(sourceUid)) continue;
    const bucket = legacySessions[sourceUid];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    for (const sessionId of Object.keys(bucket)) {
      if (isUnsafeObjectKey(sessionId)) continue;
      const legacyRule = bucket[sessionId];
      if (legacyRule === false || (legacyRule && typeof legacyRule === 'object' && legacyRule.enabled === false)) continue;
      const lineageId = crypto.randomUUID();
      next.sessions[lineageId] = { enabled: true, members: [{ uid: sourceUid, id: sessionId }], createdAt: Date.now() };
      if (!hasOwnKey(next.sessionIndex, sourceUid)) next.sessionIndex[sourceUid] = {};
      next.sessionIndex[sourceUid][sessionId] = lineageId;
    }
  }
  const legacyWorkspaces = legacy.workspaces && typeof legacy.workspaces === 'object' ? legacy.workspaces : {};
  for (const sourceUid of Object.keys(legacyWorkspaces)) {
    const bucket = legacyWorkspaces[sourceUid];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    for (const cwd of Object.keys(bucket)) {
      if (bucket[cwd] === false) continue;
      const canonical = canonicalWorkspace(cwd);
      if (canonical && !isUnsafeObjectKey(canonical)) next.workspaces[canonical] = String(bucket[cwd] || cwd);
    }
  }
  const legacyCopies = legacy.copies && typeof legacy.copies === 'object' ? legacy.copies : {};
  for (const oldKey of Object.keys(legacyCopies)) {
    try {
      const parts = JSON.parse(oldKey);
      if (!Array.isArray(parts) || parts.length !== 3) continue;
      const lineageId = next.sessionIndex[String(parts[0] || '')] && next.sessionIndex[String(parts[0] || '')][String(parts[2] || '')];
      if (lineageId) next.copies[JSON.stringify([lineageId, String(parts[1] || '')])] = legacyCopies[oldKey];
    } catch (_) {}
  }
  meta.autoCopy = next;
  return next;
}

// Auto-copy rules are read several times per session during a sync batch.
// Memoize on the meta file fingerprint; normal writes go through writeMeta
// (tmp + rename) and actively invalidate this cache. External meta replacements
// (for example shared-pool restore) must call invalidateAutoCopyConfigCache too,
// because coarse filesystems can preserve both mtime and size.
// Callers (including auto-copy planning) must reuse readAutoCopyConfig instead
// of re-reading meta.json; the single mtime/size cache already covers them all.
const autoCopyConfigCache = new Map();
// Cheap process-level counters for diagnosing how often planning reparses
// meta.json. Returns a copy so callers cannot mutate the counters.
const autoCopyConfigStats = { calls: 0, misses: 0 };
function getAutoCopyConfigStats() {
  return { ...autoCopyConfigStats };
}
// 每次写盘后清掉本目录的缓存，不再只靠 mtime+size 指纹。
function invalidateAutoCopyConfigCache(dataDir) {
  autoCopyConfigCache.delete(dataDir);
}
function readAutoCopyConfig(dataDir) {
  autoCopyConfigStats.calls++;
  let fingerprint = null;
  try { const stat = fs.statSync(metaFile(dataDir)); fingerprint = stat.mtimeMs + ':' + stat.size; } catch (_) {}
  const cached = autoCopyConfigCache.get(dataDir);
  if (cached && cached.fingerprint === fingerprint) return cached.value;
  autoCopyConfigStats.misses++;
  const meta = readMeta(dataDir);
  // 后补字段（mode/targets/modeChosen）缺失时同样要回写：否则每次读都要在内存里补一遍，
  // 而且缓存指纹不变会一直返回没有补齐的旧值。非法 mode 也会在
  // ensureAutoCopyMeta 里被规范成 off，因此同样算「不干净」，必须回写修正磁盘脏值。
  const wasCurrent = !!(isCurrentAutoCopyMeta(meta.autoCopy) &&
    meta.autoCopy.mode !== undefined && meta.autoCopy.targets !== undefined &&
    meta.autoCopy.modeChosen !== undefined &&
    (meta.autoCopy.mode === 'off' || meta.autoCopy.mode === 'session'));
  const autoCopy = ensureAutoCopyMeta(meta);
  if (!wasCurrent) {
    writeMeta(dataDir, meta, { verified: true });
    try { const stat = fs.statSync(metaFile(dataDir)); fingerprint = stat.mtimeMs + ':' + stat.size; } catch (_) { fingerprint = null; }
  }
  const value = {
    // 同步会话档就是「全量」：选它等于所有已有会话和新会话都同步，逐行只在这之上
    // 断开（userDisabled）或换账号。旧版本曾把这两个字段写成「档位已切、全量未跟」，
    // 那样面板会显示已连接 0 而档位停在同步会话，这里按档位把它读正。
    allSessions: autoCopy.allSessions === true || normalizeAutoCopyMode(autoCopy.mode) === 'session',
    mode: normalizeAutoCopyMode(autoCopy.mode),
    modeChosen: autoCopy.modeChosen === true,
    targets: cloneAutoCopyTargets(autoCopy.targets),
    sessions: autoCopy.sessions,
    sessionIndex: autoCopy.sessionIndex,
    workspaces: autoCopy.workspaces,
    copies: autoCopy.copies,
    // normalizeAutoCopyLineages 据此判断重复项是否变化，命中缓存时无需再读盘。
    duplicates: Array.isArray(autoCopy.duplicates) ? autoCopy.duplicates : [],
  };
  autoCopyConfigCache.set(dataDir, { fingerprint, value });
  return value;
}

function autoCopyRuleKey(lineageId, targetUid) {
  return JSON.stringify([String(lineageId || ''), String(targetUid || '')]);
}

// autoCopy 配置的唯一读改写入口：一次 readMeta、一次 writeMeta。
// 分成两次调用会留下「成员已加、映射未写」的持久态，崩溃后要等下一次同步计划
// 重算才自愈，面板在这期间把这条会话显示成未同步。
// mutator 必须是同步的：writeMeta 没有比较后写入，中间任何 await 之后写盘都会
// 用旧视图覆盖别人刚写进去的内容。
function mutateAutoCopyConfig(dataDir, mutate) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const outcome = mutate(config) || {};
  if (outcome.changed !== false) writeMeta(dataDir, meta, { verified: true });
  return outcome.value;
}

// 复制成功后「挂成员 + 写映射」必须一次落盘。找不到 lineage 时仍然写映射：
// 与原来两个独立调用串联时的行为一致，映射缺失会让面板一直显示未同步。
function setAutoCopySessionMemberAndMapping(dataDir, lineageId, uid, sessionId, mapping, options = {}) {
  return mutateAutoCopyConfig(dataDir, (config) => {
    const memberAdded = applyLineageMember(config, lineageId, uid, sessionId, options);
    const key = autoCopyRuleKey(lineageId, uid);
    config.copies[key] = Object.assign({}, mapping, { updatedAt: Date.now() });
    return { value: { memberAdded, mapping: config.copies[key] } };
  });
}

function getAutoCopyRules(dataDir, uid) {
  const config = readAutoCopyConfig(dataDir);
  const sourceUid = String(uid || '').trim();
  const sourceIndex = hasOwnKey(config.sessionIndex, sourceUid) && !isUnsafeObjectKey(sourceUid)
    ? config.sessionIndex[sourceUid]
    : null;
  const index = sourceIndex && typeof sourceIndex === 'object' && !Array.isArray(sourceIndex) ? sourceIndex : {};
  const sessionIds = [];
  const lineages = {};
  const allLineages = {};
  const branchSessionIds = [];
  const disabledSessionIds = [];
  for (const sessionId of Object.keys(index)) {
    if (isUnsafeObjectKey(sessionId)) continue;
    const lineageId = hasOwnKey(index, sessionId) ? index[sessionId] : '';
    const lineage = lineageId && hasOwnKey(config.sessions, lineageId) ? config.sessions[lineageId] : null;
    if (lineage) {
      allLineages[sessionId] = lineageId;
      if ((Array.isArray(lineage.members) ? lineage.members : []).some(member => member && member.uid === sourceUid && member.id === sessionId && member.branchCopy === true)) branchSessionIds.push(sessionId);
    }
    if (lineage && lineage.enabled !== false) {
      sessionIds.push(sessionId);
      lineages[sessionId] = lineageId;
    }
    // enabled:false 只是「这条 lineage 不是用户显式开启的」哨兵（手动复制建档、
    // 全量档下隐式建档都这么写），不代表用户关掉了同步。禁用名单只收显式关闭。
    if (lineage && lineage.userDisabled === true) {
      disabledSessionIds.push(sessionId);
    }
  }
  return {
    allSessions: config.allSessions === true,
    mode: config.mode,
    targets: cloneAutoCopyTargets(config.targets),
    disabledSessionIds,
    sessionIds,
    lineages,
    allLineages,
    branchSessionIds,
    workspaces: Object.keys(config.workspaces),
  };
}

// Hide redundant legacy copies in lists, but keep explicit branch copies
// visible beside the original. Sync plans still inspect every physical row.
function dedupeAutoCopySessionRows(rows, lineagesByUid, branchesByUid = {}) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  return rows.filter((row) => {
    const uid = String(row && row.user_id || '').trim();
    const id = String(row && row.id || '').trim();
    const lineageId = lineagesByUid && lineagesByUid[uid] && lineagesByUid[uid][id];
    if (!lineageId || branchesByUid[uid]?.has(id)) return true;
    const key = uid + '::' + String(lineageId);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function setAutoCopyAllSessions(dataDir, enabled) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  config.allSessions = enabled === true;
  writeMeta(dataDir, meta);
  return { allSessions: config.allSessions };
}

// 关闭同步档＝断联所有连接：档位只决定「要不要同步」，连着谁记在 list/lineage 里。
// 只把 mode 改成 off 会把旧名单留在盘上，下次开同步时它们悄悄生效（看起来像自己连上
// 了）。这里一次清干净：目标账号名单、工作区规则、逐会话的「已连接」，全部断开。
// lineage 本身必须保留（members 与 sessionIndex 是副本去重的身份），只把 enabled 打回
// 「非用户显式开启」的哨兵值、去掉 userDisabled：留着显式关闭的话，重新开「同步会话」
// 这些会话会被当成用户关过而不连。
function disconnectAllAutoCopyConnections(config) {
  let changed = false;
  const targets = config.targets && typeof config.targets === 'object' && !Array.isArray(config.targets)
    ? config.targets
    : (config.targets = {});
  if (targets.default !== null && targets.default !== undefined) { targets.default = null; changed = true; }
  if (targets.workspaces && Object.keys(targets.workspaces).length) { targets.workspaces = {}; changed = true; }
  if (targets.sessions && Object.keys(targets.sessions).length) { targets.sessions = {}; changed = true; }
  const lineages = config.sessions && typeof config.sessions === 'object' && !Array.isArray(config.sessions)
    ? config.sessions
    : {};
  for (const lineageId of Object.keys(lineages)) {
    const lineage = lineages[lineageId];
    if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage)) continue;
    if (lineage.enabled !== false) { lineage.enabled = false; changed = true; }
    // 显式关闭标记（true）与「显式开启过」的 false 都去掉：断联后 lineage 回到
    // 未表态状态，下次开同步不会被当成用户关过。
    if (Object.prototype.hasOwnProperty.call(lineage, 'userDisabled')) { delete lineage.userDisabled; changed = true; }
  }
  if (config.workspaces && typeof config.workspaces === 'object' && !Array.isArray(config.workspaces)
    && Object.keys(config.workspaces).length) {
    config.workspaces = {};
    changed = true;
  }
  return changed;
}

// mode 与 allSessions 是同一次设置的两个字段，必须一次读改写：分开调
// setAutoCopyMode / setAutoCopyAllSessions 会写两次 meta，两次之间留下
// 「档位已切、全量开关未跟」的中途态，并发读会看到不一致的组合。
function setAutoCopySettings(dataDir, { mode, allSessions, modeChosen, disconnectAll } = {}) {
  if (mode !== undefined && mode !== 'off' && mode !== 'session') throw new Error('无效的同步模式');
  if (allSessions !== undefined && typeof allSessions !== 'boolean') throw new Error('无效的全量同步开关');
  if (modeChosen !== undefined && typeof modeChosen !== 'boolean') throw new Error('无效的首次选择标记');
  const meta = readMeta(dataDir);
  // 先记下盘上的原值（含字段缺失/脏值）：三个字段都没变就不写盘，
  // 否则每次设置都抖一次 mtime，readAutoCopyConfig 的指纹缓存与文件监听白跑。
  const raw = meta.autoCopy && typeof meta.autoCopy === 'object' && !Array.isArray(meta.autoCopy) ? meta.autoCopy : {};
  const prevMode = raw.mode === 'off' || raw.mode === 'session' ? raw.mode : null;
  const prevAllSessions = typeof raw.allSessions === 'boolean' ? raw.allSessions : null;
  const prevModeChosen = typeof raw.modeChosen === 'boolean' ? raw.modeChosen : null;
  const config = ensureAutoCopyMeta(meta);
  if (mode !== undefined) config.mode = mode;
  if (allSessions !== undefined) config.allSessions = allSessions === true;
  // 用户既然点了某一档，就算做过首次选择；只有显式传 modeChosen:false 才不置。
  if (modeChosen !== undefined) config.modeChosen = modeChosen === true;
  else if (mode !== undefined) config.modeChosen = true;
  // 关闭档带 disconnectAll 时连同连接一起断：断开改的是名单/lineage，不体现在
  // mode/allSessions 上，所以它自己也要能触发写盘，否则清完不落盘等于没清。
  const disconnected = disconnectAll === true && config.mode === 'off'
    ? disconnectAllAutoCopyConnections(config)
    : false;
  const changed = disconnected
    || config.mode !== prevMode
    || (config.allSessions === true) !== prevAllSessions
    || (config.modeChosen === true) !== prevModeChosen;
  if (changed) writeMeta(dataDir, meta);
  return { mode: config.mode, allSessions: config.allSessions, modeChosen: config.modeChosen === true };
}

// 判定顺序：显式关闭（userDisabled）优先于全量档，全量档优先于名单/工作区。
// 这样 enabled:false 的哨兵 lineage 在全量档下仍然默认同步。
function isAutoCopySessionSelected(rules, session) {
  if (!session) return false;
  const sessionId = String(session.id || '');
  const disabledSessionIds = rules && Array.isArray(rules.disabledSessionIds) ? rules.disabledSessionIds : [];
  if (sessionId && disabledSessionIds.some((id) => String(id) === sessionId)) return false;
  if (rules && rules.allSessions === true) return true;
  const workspace = workspaceMatchKey(session.cwd);
  const sessionIds = rules && Array.isArray(rules.sessionIds) ? rules.sessionIds : [];
  const workspaces = rules && Array.isArray(rules.workspaces) ? rules.workspaces : [];
  return sessionIds.some((id) => String(id) === sessionId)
    || workspaces.some((cwd) => workspaceMatchKey(cwd) === workspace);
}

// 三档里的 off/session 两档写在这里；pool 由 sharedSessionPoolEnabled 表达，
// 不落配置，因为开池是破坏性合并，有独立实现。
function setAutoCopyMode(dataDir, mode) {
  if (mode !== 'off' && mode !== 'session') throw new Error('无效的同步模式');
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  config.mode = mode;
  writeMeta(dataDir, meta);
  return { mode: config.mode };
}

// 目标账号名单只有一个写入口：按 default / workspace / session 三种范围写入。
// uids: null = 该范围明确不限账号（workspace/session 括号写 null 哨兵，压过父级名单，
// 不能再靠删键表达——删键会回落继承工作区或默认名单，把「全部账号」变成「随父级」）；
// 空数组 = 明确不同步任何账号；clear: true = 取消该范围的限定、回退继承父级。
function setAutoCopyTargets(dataDir, { scope, key, uids, clear } = {}) {
  if (scope !== 'default' && scope !== 'workspace' && scope !== 'session') throw new Error('无效的目标账号范围');
  const remove = clear === true;
  if (!remove && uids !== null && !Array.isArray(uids)) throw new Error('目标账号名单无效');
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const targets = config.targets;
  if (scope === 'default') {
    targets.default = remove || uids === null ? null : normalizeAutoCopyTargetUids(uids);
    writeMeta(dataDir, meta);
    return cloneAutoCopyTargets(targets);
  }
  if (scope === 'workspace') {
    const workspace = canonicalWorkspace(key);
    if (!workspace) throw new Error('缺少工作区路径');
    if (isUnsafeObjectKey(workspace)) throw new Error('无效的工作区路径');
    const existingKey = findWorkspaceEntryKey(targets.workspaces, workspace);
    const storageKey = existingKey || workspace;
    if (remove) delete targets.workspaces[storageKey];
    else targets.workspaces[storageKey] = uids === null ? null : normalizeAutoCopyTargetUids(uids);
    writeMeta(dataDir, meta);
    return cloneAutoCopyTargets(targets);
  }
  const lineageId = String(key || '').trim();
  if (!lineageId) throw new Error('缺少会话同步规则标识');
  if (isUnsafeObjectKey(lineageId)) throw new Error('无效的会话同步规则标识');
  // 只在已有 lineage 上写名单，避免留下永远不会被解析到的孤儿键。
  if (!hasOwnKey(config.sessions, lineageId) || !config.sessions[lineageId]) throw new Error('会话同步规则不存在');
  if (remove) delete targets.sessions[lineageId];
  else targets.sessions[lineageId] = uids === null ? null : normalizeAutoCopyTargetUids(uids);
  writeMeta(dataDir, meta);
  return cloneAutoCopyTargets(targets);
}

// 解析优先级：会话 lineage 命中优先，其次工作区，最后 default。
// 返回 null 表示不限账号，返回数组表示只允许名单内的目标账号。
// 命中一层但值是 null 哨兵＝这一层明确全部账号，直接停止，不能再往下继承。
function resolveAutoCopyTargets(config, { lineageId, workspace } = {}) {
  const targets = config && config.targets && typeof config.targets === 'object' ? config.targets : null;
  if (!targets) return null;
  const lineage = String(lineageId || '');
  if (lineage && !isUnsafeObjectKey(lineage) && hasOwnKey(targets.sessions, lineage)) {
    const own = targets.sessions[lineage];
    if (own === null) return null;
    if (Array.isArray(own)) return own.slice();
  }
  const workspaceKey = workspaceMatchKey(workspace);
  if (workspaceKey && !isUnsafeObjectKey(workspaceKey) && targets.workspaces && typeof targets.workspaces === 'object' && !Array.isArray(targets.workspaces)) {
    const matchedKey = findWorkspaceEntryKey(targets.workspaces, workspace);
    if (matchedKey) {
      const own = targets.workspaces[matchedKey];
      if (own === null) return null;
      if (Array.isArray(own)) return own.slice();
    }
  }
  return Array.isArray(targets.default) ? targets.default.slice() : null;
}

function autoCopyTargetAllows(config, targetUid, ctx) {
  // 允许直接传配置对象，也允许只传 targets 子对象，两条路径都收敛到同一个解析器。
  const targets = config && config.targets && typeof config.targets === 'object' ? config.targets : config;
  const allowed = resolveAutoCopyTargets({ targets }, ctx);
  if (!allowed) return true;
  return allowed.includes(String(targetUid || '').trim());
}

function setAutoCopyRule(dataDir, { uid, kind, key, enabled }) {
  const sourceUid = String(uid || '').trim();
  if (kind !== 'session' && kind !== 'workspace') throw new Error('无效的自动复制规则类型');
  const value = kind === 'workspace' ? canonicalWorkspace(key) : String(key || '').trim();
  if (!value) throw new Error('缺少自动复制规则标识');
  if (isUnsafeObjectKey(value)) throw new Error('无效的自动复制规则标识');
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  if (kind === 'workspace') {
    const existingKey = findWorkspaceEntryKey(config.workspaces, value);
    const storageKey = existingKey || value;
    if (enabled) config.workspaces[storageKey] = String(key || '').trim();
    else delete config.workspaces[storageKey];
    writeMeta(dataDir, meta);
    return getAutoCopyRules(dataDir, sourceUid);
  }
  if (!sourceUid) throw new Error('缺少源账号 uid');
  if (isUnsafeObjectKey(sourceUid)) throw new Error('无效的源账号 uid');
  if (!hasOwnKey(config.sessionIndex, sourceUid) || !config.sessionIndex[sourceUid]
    || typeof config.sessionIndex[sourceUid] !== 'object' || Array.isArray(config.sessionIndex[sourceUid])) {
    config.sessionIndex[sourceUid] = {};
  }
  const sourceIndex = config.sessionIndex[sourceUid];
  const lineageId = hasOwnKey(sourceIndex, value) ? sourceIndex[value] : '';
  if (enabled) {
    const existing = lineageId && hasOwnKey(config.sessions, lineageId) ? config.sessions[lineageId] : null;
    const lineage = existing || { enabled: true, userDisabled: false, members: [], createdAt: Date.now() };
    // 开启时两个标记一起恢复：enabled 的旧语义（是否显式开启）保持不变。
    lineage.enabled = true;
    lineage.userDisabled = false;
    // 索引指向的 lineage 已被清理时，旧 id 就是悬空指针：必须换成新建的 id，
    // 否则新 lineage 既没挂进 config.sessions，也无法被后续关闭/清理找到。
    if (!existing) {
      const createdId = crypto.randomUUID();
      config.sessions[createdId] = lineage;
      sourceIndex[value] = createdId;
    }
    addLineageMember(lineage, sourceUid, value);
  } else {
    // 全量档下从未建过 lineage 的会话也要能显式关闭：只写 userDisabled 不够，
    // 没有 lineage 时旧逻辑直接跳过，接口回 ok 但禁用名单不变，界面像断开失败。
    // 新建时 enabled 留 false 哨兵（非用户显式开启），关闭只由 userDisabled 表达。
    let targetLineageId = lineageId && hasOwnKey(config.sessions, lineageId) ? lineageId : '';
    let lineage = targetLineageId ? config.sessions[targetLineageId] : null;
    if (!lineage) {
      targetLineageId = crypto.randomUUID();
      lineage = { enabled: false, userDisabled: true, members: [], createdAt: Date.now() };
      config.sessions[targetLineageId] = lineage;
      sourceIndex[value] = targetLineageId;
    }
    // 用户关闭只记在 userDisabled 上，不动 enabled：否则会与「非显式开启」
    // 的哨兵值混在一起，全量档下新建的 lineage 会被误判成用户关闭。
    lineage.userDisabled = true;
    addLineageMember(lineage, sourceUid, value);
  }
  writeMeta(dataDir, meta);
  return getAutoCopyRules(dataDir, sourceUid);
}

function addLineageMember(lineage, uid, id) {
  if (!Array.isArray(lineage.members)) lineage.members = [];
  if (!lineage.members.some((member) => member && member.uid === uid && member.id === id)) {
    lineage.members.push({ uid, id });
  }
}

function getAutoCopySession(dataDir, uid, sessionId) {
  const config = readAutoCopyConfig(dataDir);
  const sourceUid = String(uid || '').trim();
  const sessionKey = String(sessionId || '').trim();
  const sourceIndex = sourceUid && !isUnsafeObjectKey(sourceUid) && hasOwnKey(config.sessionIndex, sourceUid)
    ? config.sessionIndex[sourceUid]
    : null;
  const lineageId = sourceIndex && sessionKey && !isUnsafeObjectKey(sessionKey) && hasOwnKey(sourceIndex, sessionKey)
    ? sourceIndex[sessionKey]
    : '';
  const lineage = lineageId && hasOwnKey(config.sessions, lineageId) ? config.sessions[lineageId] : null;
  return { lineageId: lineageId || null, enabled: !!(lineage && lineage.enabled !== false) };
}

// Return all persisted session ids for one account in a lineage.  A lineage
// should have at most one live session per uid, but keeping the full list lets
// the copier repair stale mappings without creating another row.
function getAutoCopySessionMembers(dataDir, lineageId, uid) {
  const config = readAutoCopyConfig(dataDir);
  const lineageKey = String(lineageId || '');
  const lineage = lineageKey && !isUnsafeObjectKey(lineageKey) && hasOwnKey(config.sessions, lineageKey)
    ? config.sessions[lineageKey]
    : null;
  if (!lineage || !Array.isArray(lineage.members)) return [];
  const targetUid = uid === undefined || uid === null ? null : String(uid);
  const seen = new Set();
  const result = [];
  for (const member of lineage.members) {
    if (!member || (targetUid !== null && String(member.uid || '') !== targetUid)) continue;
    const id = String(member.id || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

// Return the de-duplicated account/session pairs for a lineage.  The copier
// needs the uid as well as the id so it can refresh every live account member,
// not only the account that happened to be active during the switch.
function getAutoCopySessionMemberRecords(dataDir, lineageId) {
  const config = readAutoCopyConfig(dataDir);
  const lineageKey = String(lineageId || '');
  const lineage = lineageKey && !isUnsafeObjectKey(lineageKey) && hasOwnKey(config.sessions, lineageKey)
    ? config.sessions[lineageKey]
    : null;
  if (!lineage || !Array.isArray(lineage.members)) return [];
  const seen = new Set();
  const result = [];
  for (const member of lineage.members) {
    const uid = String(member && member.uid || '').trim();
    const id = String(member && member.id || '').trim();
    if (!uid || !id) continue;
    const key = JSON.stringify([uid, id]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ uid, id });
  }
  return result;
}

// Pick the freshest member snapshot.  Message files are authoritative; the
// database timestamp is only a deterministic fallback for legacy/missing
// files.  Ties are resolved by member order so repeated switches stay stable.
function selectLatestAutoCopyMember(members) {
  if (!Array.isArray(members) || !members.length) return null;
  let best = null;
  members.forEach((member, index) => {
    if (!member || !member.id) return;
    const contentMtime = Number(member.contentMtime || 0);
    const updatedAt = Number(member.updatedAt || 0);
    if (!best || contentMtime > best.contentMtime ||
        (contentMtime === best.contentMtime && updatedAt > best.updatedAt)) {
      best = Object.assign({ memberIndex: index }, member, { contentMtime, updatedAt });
    }
  });
  return best ? members[best.memberIndex] : null;
}

function ensureAutoCopySessions(dataDir, uid, sessionIds, options) {
  const meta = readMeta(dataDir);
  const previousConfig = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previousConfig;
  const sourceUid = String(uid || '').trim();
  const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean)));
  if (!sourceUid || !ids.length) throw new Error('缺少共享会话标识');
  if (!config.sessionIndex[sourceUid]) {
    config.sessionIndex[sourceUid] = {};
    changed = true;
  }
  const lineages = {};
  ids.forEach((id) => {
    let lineageId = config.sessionIndex[sourceUid][id];
    if (!lineageId || !config.sessions[lineageId]) {
      lineageId = crypto.randomUUID();
      config.sessions[lineageId] = { enabled: !(options && options.enabled === false), members: [], createdAt: Date.now() };
      config.sessionIndex[sourceUid][id] = lineageId;
      changed = true;
    }
    const lineage = config.sessions[lineageId];
    const hasMember = Array.isArray(lineage.members)
      && lineage.members.some((member) => member && member.uid === sourceUid && member.id === id);
    addLineageMember(lineage, sourceUid, id);
    if (!hasMember) changed = true;
    lineages[id] = lineageId;
  });
  if (changed) writeMeta(dataDir, meta);
  return lineages;
}

function ensureAutoCopySession(dataDir, uid, sessionId, options) {
  const id = String(sessionId || '').trim();
  if (!id) throw new Error('缺少共享会话标识');
  return ensureAutoCopySessions(dataDir, uid, [id], options)[id];
}

// Audit duplicate physical sessions without changing their lineage. Splitting
// them here makes the next copy treat the detached row as a new logical
// session, which can create another duplicate on every account switch.
function collectAutoCopyDuplicates(config) {
  const duplicates = [];
  for (const lineageId of Object.keys(config.sessions)) {
    const lineage = config.sessions[lineageId];
    if (!lineage || !Array.isArray(lineage.members)) continue;
    const seenUids = new Set();
    for (const member of lineage.members) {
      const uid = String(member && member.uid || '').trim();
      const id = String(member && member.id || '').trim();
      if (!uid || !id) continue;
      if (!seenUids.has(uid)) { seenUids.add(uid); continue; }
      duplicates.push({ lineageId, uid, id });
    }
  }
  return duplicates;
}

function normalizeAutoCopyLineages(dataDir) {
  // 计划生成时每次都会调用：命中 readAutoCopyConfig 缓存就直接判断重复项，
  // 无变化时不再额外解析或写盘；有变化才走既有的读改写与缓存失效。
  const config = readAutoCopyConfig(dataDir);
  const duplicates = collectAutoCopyDuplicates(config);
  const previous = Array.isArray(config.duplicates) ? config.duplicates : [];
  const unchanged = previous.length === duplicates.length && previous.every((item, index) => item
    && String(item.lineageId) === duplicates[index].lineageId
    && String(item.uid) === duplicates[index].uid
    && String(item.id) === duplicates[index].id);
  if (unchanged) return false;
  const meta = readMeta(dataDir);
  ensureAutoCopyMeta(meta).duplicates = duplicates;
  writeMeta(dataDir, meta, { verified: true });
  return true;
}

function mergeAutoCopyLineages(dataDir, fromLineageId, intoLineageId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const from = String(fromLineageId || '').trim();
  const into = String(intoLineageId || '').trim();
  if (!from || !into || from === into) return { ok: false, reason: 'invalid' };
  const fromLineage = config.sessions[from];
  const intoLineage = config.sessions[into];
  if (!fromLineage || !intoLineage) return { ok: false, reason: 'missing' };
  if (fromLineage.excludedUids || intoLineage.excludedUids) {
    intoLineage.excludedUids = Array.from(new Set([...(intoLineage.excludedUids || []), ...(fromLineage.excludedUids || [])]));
  }

  const knownMembers = new Set((intoLineage.members || []).map((member) =>
    JSON.stringify([String(member && member.uid || ''), String(member && member.id || '')])));
  let movedMembers = 0;
  for (const member of fromLineage.members || []) {
    const uid = String(member && member.uid || '').trim();
    const id = String(member && member.id || '').trim();
    const key = JSON.stringify([uid, id]);
    if (!uid || !id || knownMembers.has(key)) continue;
    intoLineage.members = intoLineage.members || [];
    intoLineage.members.push({ uid, id });
    knownMembers.add(key);
    movedMembers++;
  }
  for (const uid of Object.keys(config.sessionIndex)) {
    const index = config.sessionIndex[uid];
    for (const sessionId of Object.keys(index || {})) {
      if (index[sessionId] === from) index[sessionId] = into;
    }
  }
  for (const key of Object.keys(config.copies || {})) {
    let lineageKey;
    let targetUid;
    try { [lineageKey, targetUid] = JSON.parse(key); } catch (_) { continue; }
    if (lineageKey !== from) continue;
    const destinationKey = autoCopyRuleKey(into, targetUid);
    if (!config.copies[destinationKey]) config.copies[destinationKey] = config.copies[key];
    delete config.copies[key];
  }
  delete config.sessions[from];
  config.duplicates = collectAutoCopyDuplicates(config);
  writeMeta(dataDir, meta);
  return { ok: true, movedMembers };
}

// 把一条会话挂到 lineage 上（含 sessionIndex 迁移与 branchCopy 标记）。
// 只改传进来的 config 对象，不读盘不写盘：调用方要么走 mutateAutoCopyConfig，
// 要么自己 readMeta/writeMeta。原来这段逻辑内联在 addAutoCopySessionMember 里，
// 复制成功时需要和映射一起落盘，只能抽出来复用。
function applyLineageMember(config, lineageId, uid, sessionId, options = {}) {
  const lineage = config.sessions[String(lineageId || '')];
  if (!lineage) return false;
  const sourceUid = String(uid || '').trim();
  const id = String(sessionId || '').trim();
  if (!sourceUid || !id) return false;
  if (!config.sessionIndex[sourceUid]) config.sessionIndex[sourceUid] = {};
  const previousLineageId = config.sessionIndex[sourceUid][id];
  if (previousLineageId && previousLineageId !== String(lineageId) && config.sessions[previousLineageId]) {
    config.sessions[previousLineageId].members = (config.sessions[previousLineageId].members || [])
      .filter((member) => !(member && member.uid === sourceUid && member.id === id));
  }
  config.sessionIndex[sourceUid][id] = String(lineageId);
  addLineageMember(lineage, sourceUid, id);
  if (options.branchCopy === true) lineage.members.find(member => member.uid === sourceUid && member.id === id).branchCopy = true;
  return true;
}

function addAutoCopySessionMember(dataDir, lineageId, uid, sessionId, options = {}) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const applied = applyLineageMember(config, lineageId, uid, sessionId, options);
  // 原来在找不到 lineage 时直接返回，不写盘；保持「没有生效就不落盘」。
  if (applied) writeMeta(dataDir, meta);
  return applied;
}

// Remove only one member from a lineage.  Unlike removeAutoCopySession this
// intentionally leaves the lineage and other account members intact.
function removeAutoCopySessionMember(dataDir, lineageId, uid, sessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const id = String(lineageId || '').trim();
  const sourceUid = String(uid || '').trim();
  const sessionIdValue = String(sessionId || '').trim();
  const lineage = config.sessions[id];
  if (!lineage || !sourceUid || !sessionIdValue) return false;
  const before = Array.isArray(lineage.members) ? lineage.members.length : 0;
  lineage.members = (lineage.members || []).filter((member) => !(member && String(member.uid || '') === sourceUid && String(member.id || '') === sessionIdValue));
  if (config.sessionIndex[sourceUid] && config.sessionIndex[sourceUid][sessionIdValue] === id) {
    delete config.sessionIndex[sourceUid][sessionIdValue];
    if (!Object.keys(config.sessionIndex[sourceUid]).length) delete config.sessionIndex[sourceUid];
  }
  const mappingKey = autoCopyRuleKey(id, sourceUid);
  if (config.copies[mappingKey] && String(config.copies[mappingKey].targetId || '') === sessionIdValue) delete config.copies[mappingKey];
  if (before === lineage.members.length) return false;
  writeMeta(dataDir, meta);
  return true;
}

function moveAutoCopySession(dataDir, fromUid, toUid, sessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const from = String(fromUid || '').trim();
  const to = String(toUid || '').trim();
  const id = String(sessionId || '').trim();
  if (!from || !to || !id || from === to) return false;
  const lineageId = config.sessionIndex[from] && config.sessionIndex[from][id];
  if (!lineageId || !config.sessions[lineageId]) return false;
  if (config.sessionIndex[from]) delete config.sessionIndex[from][id];
  if (!config.sessionIndex[to]) config.sessionIndex[to] = {};
  config.sessionIndex[to][id] = lineageId;
  const lineage = config.sessions[lineageId];
  lineage.members = (lineage.members || []).filter((member) => !(member && member.uid === from && member.id === id));
  addLineageMember(lineage, to, id);
  writeMeta(dataDir, meta);
  return true;
}

// 共享池去重后批量摘除 lineage 成员（删除副本或让分支副本独立），一次写盘。
function removeAutoCopyLineageMembers(dataDir, items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return 0;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;
  let removed = 0;
  const touchedLineages = new Set();
  for (const item of list) {
    const lineageId = String(item && item.lineageId || '').trim();
    const uid = String(item && item.uid || '').trim();
    const id = String(item && item.id || '').trim();
    const lineage = lineageId ? config.sessions[lineageId] : null;
    if (!lineage || !uid || !id) continue;
    const before = Array.isArray(lineage.members) ? lineage.members.length : 0;
    lineage.members = (lineage.members || []).filter((member) => !(member && String(member.uid || '') === uid && String(member.id || '') === id));
    if (config.sessionIndex[uid] && config.sessionIndex[uid][id] === lineageId) delete config.sessionIndex[uid][id];
    if (config.sessionIndex[uid] && !Object.keys(config.sessionIndex[uid]).length) delete config.sessionIndex[uid];
    const mappingKey = autoCopyRuleKey(lineageId, uid);
    if (config.copies[mappingKey] && String(config.copies[mappingKey].targetId || '') === id) delete config.copies[mappingKey];
    if (before !== lineage.members.length) { changed = true; removed++; }
    touchedLineages.add(lineageId);
  }
  for (const lineageId of touchedLineages) {
    const lineage = config.sessions[lineageId];
    if (lineage && (!Array.isArray(lineage.members) || !lineage.members.length)) {
      delete config.sessions[lineageId];
      // lineage 一旦删除，按 lineageId 存的账号名单就成了永远解析不到的孤儿键。
      if (config.targets && config.targets.sessions) delete config.targets.sessions[lineageId];
      for (const key of Object.keys(config.copies || {})) {
        try {
          const parts = JSON.parse(key);
          if (Array.isArray(parts) && parts[0] === lineageId) delete config.copies[key];
        } catch (_) {}
      }
      changed = true;
    }
  }
  if (changed) {
    config.duplicates = collectAutoCopyDuplicates(config);
    writeMeta(dataDir, meta);
  }
  return removed;
}

// 会话被硬删（面板清理、官方清理或外部工具）后，autoCopy 里会留下指向已不存在
// 会话的成员、索引与复制账本条目。它们不会自己消失，只会在「重复副本管理」里
// 长期显示成失效项。本函数按会话表的实际存在集做一次收敛：
//   1. 摘掉不存在的成员；同一组还有存活成员时写墓碑，恢复入口仍能按 lineage 定位；
//   2. 成员全部失效的组连同 targets/copies 一起删除（这种组已没有可恢复的会话，
//      保留墓碑只会让失效项永远留在面板里）；
//   3. 删掉指向已不存在组的 sessionIndex 项；仍属存活组的索引是恢复线索，保留；
//   4. 目标会话已不存在的 copies 账本条目删除，没有目标 id 的旧条目不动；
//   5. 重算 duplicates。
// 只传会话表里仍存在的 id（软删行也算存在），绝不按标题或内容推断。
function pruneAutoCopyStaleEntries(dataDir, existingIds, options = {}) {
  const dryRun = !!(options && options.dryRun === true);
  const existing = existingIds instanceof Set
    ? existingIds
    : new Set((Array.isArray(existingIds) ? existingIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean));
  const result = { changed: false, removedMembers: 0, removedLineages: 0, removedCopies: 0, removedIndexes: 0 };
  const plan = dryRun ? { lineages: [], members: [], indexes: [], copies: [] } : null;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;

  for (const [lineageId, lineage] of Object.entries(config.sessions)) {
    if (!lineage || !Array.isArray(lineage.members)) continue;
    const kept = [];
    const dropped = [];
    const hadTombstones = Array.isArray(lineage.deletedMembers) && lineage.deletedMembers.length > 0;
    for (const member of lineage.members) {
      const uid = String(member && member.uid || '').trim();
      const id = String(member && member.id || '').trim();
      // 没 id 的成员面板上看不到，不能被悄悄删掉，保持原样等人工处理。
      if (!id) { kept.push(member); continue; }
      if (existing.has(id)) { kept.push(member); continue; }
      dropped.push({ uid, id });
      result.removedMembers++;
      if (plan) plan.members.push({ lineageId, uid, id });
      changed = true;
    }
    if (!dropped.length) continue;
    lineage.members = kept;
    // 组里还有成员，或这个组本来就靠墓碑恢复，或仍带删除排除（purge-deleted 走
    // preserveMembers 不写墓碑，排除名单让空组保留），都必须补墓碑：否则空组留下
    // 却失去恢复线索，releaseSessionDeletionLineage 无法按 lineage 解除排除。
    // 完全裸的空组随组删除，免得墓碑反过来把该清理的历史组留在文件里。
    const keptByExcluded = Array.isArray(lineage.excludedUids) && lineage.excludedUids.length > 0;
    if (kept.length || hadTombstones || keptByExcluded) {
      for (const member of dropped) rememberDeletedLineageMember(lineage, member.uid, member.id);
    }
  }

  for (const lineageId of Object.keys(config.sessions)) {
    const lineage = config.sessions[lineageId];
    if (lineage && Array.isArray(lineage.members) && lineage.members.length) continue;
    // 空组也可能带着「这些账号已删除，别再复制回来」的排除名单与恢复墓碑。
    // 把它们随空组删掉，下次切号就会把刚删的会话重新复制回来，也会让恢复
    // 入口失去线索，所以只有完全裸的空组才删除。
    const guarded = !!lineage && (
      (Array.isArray(lineage.excludedUids) && lineage.excludedUids.length)
      || (Array.isArray(lineage.deletedMembers) && lineage.deletedMembers.length)
    );
    if (guarded) continue;
    if (plan) plan.lineages.push(lineageId);
    delete config.sessions[lineageId];
    if (config.targets && config.targets.sessions) delete config.targets.sessions[lineageId];
    result.removedLineages++;
    changed = true;
  }

  for (const uid of Object.keys(config.sessionIndex)) {
    const index = config.sessionIndex[uid] || {};
    for (const id of Object.keys(index)) {
      const lineageId = String(index[id] || '');
      if (config.sessions[lineageId]) continue;
      if (plan) plan.indexes.push({ uid, id, lineageId });
      delete index[id];
      result.removedIndexes++;
      changed = true;
    }
    if (!Object.keys(index).length) {
      delete config.sessionIndex[uid];
      changed = true;
    }
  }

  for (const key of Object.keys(config.copies)) {
    const mapping = config.copies[key];
    const targetId = String(mapping && mapping.targetId || '').trim();
    if (!targetId) continue;
    let lineageId = '';
    let targetUid = '';
    let parsedKey = false;
    try {
      const parts = JSON.parse(key);
      if (Array.isArray(parts) && parts.length === 2) {
        lineageId = String(parts[0] || '');
        targetUid = String(parts[1] || '');
        parsedKey = true;
      }
    } catch (_) { /* 非法旧键不参与判断，和面板的可视范围保持一致。 */ }
    // 解析不出组名的旧键无法对应到面板上任何一条可见记录，保留原样。
    if (!parsedKey) continue;
    const stale = !existing.has(targetId) || !config.sessions[lineageId];
    if (!stale) continue;
    if (plan) plan.copies.push({ lineageId, targetUid, targetId });
    delete config.copies[key];
    result.removedCopies++;
    changed = true;
  }

  const duplicates = collectAutoCopyDuplicates(config);
  const previousDuplicates = Array.isArray(config.duplicates) ? config.duplicates : [];
  const duplicatesUnchanged = previousDuplicates.length === duplicates.length && previousDuplicates.every((item, index) => item
    && String(item.lineageId) === duplicates[index].lineageId
    && String(item.uid) === duplicates[index].uid
    && String(item.id) === duplicates[index].id);
  if (!duplicatesUnchanged) {
    config.duplicates = duplicates;
    changed = true;
  }
  if (changed && !dryRun) writeMeta(dataDir, meta);
  result.changed = changed;
  if (plan) result.plan = plan;
  return result;
}

// 共享池切换账号后，把会话在自动同步元数据中的归属一起迁到目标账号，
// 避免旧 uid 的 lineage 索引在关闭池模式后再次把会话复制出去。
function adoptAutoCopySessions(dataDir, targetUid, sessionIds) {
  const memberKey = (uid, id) => String(uid || '').trim() + '\u0000' + String(id || '').trim();
  const target = String(targetUid || '').trim();
  const ids = Array.isArray(sessionIds) ? new Set(sessionIds.map((id) => String(id || '').trim()).filter(Boolean)) : null;
  if (!target) return 0;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;
  let moved = 0;
  for (const uid of Object.keys(config.sessionIndex || {})) {
    if (uid === target) continue;
    const index = config.sessionIndex[uid];
    for (const id of Object.keys(index || {})) {
      if (ids && !ids.has(id)) continue;
      const lineageId = index[id];
      const lineage = config.sessions[lineageId];
      if (!lineage) { delete index[id]; changed = true; continue; }
      delete index[id];
      if (!config.sessionIndex[target]) config.sessionIndex[target] = {};
      config.sessionIndex[target][id] = lineageId;
      // 同一物理会话 id 只保留一个成员；目标账号原有的同 id 成员先移除。
      lineage.members = (lineage.members || []).filter((member) =>
        !(member && String(member.id || '') === id && String(member.uid || '') === target));
      let found = false;
      for (const member of lineage.members) {
        if (member && String(member.id || '') === id) { member.uid = target; found = true; }
      }
      const seen = new Set();
      lineage.members = lineage.members.filter((member) => {
        if (!member) return false;
        const key = memberKey(member.uid, member.id);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!found) addLineageMember(lineage, target, id);
      // 目标账号现在持有原会话本身，不再是“复制到目标”的映射。
      delete config.copies[autoCopyRuleKey(lineageId, target)];
      moved++;
      changed = true;
    }
    if (!Object.keys(index).length) delete config.sessionIndex[uid];
  }
  if (changed) {
    config.duplicates = collectAutoCopyDuplicates(config);
    writeMeta(dataDir, meta);
  }
  return moved;
}

function removeAutoCopySession(dataDir, uid, sessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const sourceUid = String(uid || '').trim();
  const id = String(sessionId || '').trim();
  const lineageId = config.sessionIndex[sourceUid] && config.sessionIndex[sourceUid][id];
  if (!lineageId) return false;
  delete config.sessionIndex[sourceUid][id];
  const lineage = config.sessions[lineageId];
  if (lineage) {
    lineage.members = (lineage.members || []).filter((member) => !(member && member.uid === sourceUid && member.id === id));
    if (!lineage.members.length) {
      delete config.sessions[lineageId];
      if (config.targets && config.targets.sessions) delete config.targets.sessions[lineageId];
      for (const key of Object.keys(config.copies)) {
        try {
          const parts = JSON.parse(key);
          if (Array.isArray(parts) && parts[0] === lineageId) delete config.copies[key];
        } catch (_) {
          // Ignore malformed legacy mapping keys; they cannot match a valid lineage.
        }
      }
    }
  }
  writeMeta(dataDir, meta);
  return true;
}

// 会话行被真正删掉之后，成员表与 sessionIndex 都要摘除（留着会让复制计划误以为
// 目标账号还持有活副本），但 lineage 本身必须留下一条墓碑：记录「这个物理会话
// 属于我，只是已被删除」。恢复入口（回收站/备份/恢复接口）只能靠这条墓碑按
// lineage 解除排除；没有它，删除就是不可逆的锁死，恢复只是假成功。
// 墓碑只增不减会让 meta.json 随删除历史缓慢膨胀，这里设一个远高于真实设备
// 会话规模的上限，超出时丢弃最旧记录；被丢弃的旧会话已不可能再被恢复。
const MAX_DELETED_LINEAGE_MEMBERS = 500;
function rememberDeletedLineageMember(lineage, uid, id) {
  if (!lineage || !uid || !id) return false;
  const tombstones = Array.isArray(lineage.deletedMembers) ? lineage.deletedMembers : [];
  const known = tombstones.some((member) => member
    && String(member.uid || '').trim() === uid && String(member.id || '').trim() === id);
  if (known) return false;
  const next = tombstones.concat([{ uid, id, at: Date.now() }]);
  lineage.deletedMembers = next.length > MAX_DELETED_LINEAGE_MEMBERS
    ? next.slice(next.length - MAX_DELETED_LINEAGE_MEMBERS)
    : next;
  return true;
}

// 删除即同步（1.1.47 起）：会话在任一账号被删除，就在所有账号一起消失，所以
// 每次删除都要给涉及账号写「已删除」排除，既挡住下一次全量同步把副本复制回来，
// 也让 lineage 的成员信息留在元数据里供恢复时使用。真正的副本删除由调用方
// （daemon 的 deleteSessionCopies / 官方删除核对）按 lineage 执行，本函数只负责
// 记录与索引维护；preserveMembers 供「删除后仍要能重试/恢复」的路径使用。
function recordSessionDeletion(dataDir, rows, options = {}) {
  const families = rows.map(row => {
    const lineageIds = new Set();
    collectLineageMembersForDelete(dataDir, [row.id], lineageIds);
    return { row, lineageIds };
  });
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  for (const { row, lineageIds } of families) {
    const uid = String(row.user_id || '').trim();
    const id = String(row.id || '').trim();
    if (!id) continue;
    // excludeLineageMembers：显式清理路径要保证同 lineage 的所有账号都写入排除，
    // 即使本次只查到其中一个账号的行；其它调用方保持原语义（只排除本行账号）。
    if (uid || options.excludeLineageMembers) {
      for (const lineageId of lineageIds) {
        const lineage = config.sessions[lineageId];
        if (!lineage) continue;
        const excluded = new Set(Array.isArray(lineage.excludedUids) ? lineage.excludedUids : []);
        if (uid) excluded.add(uid);
        if (options.excludeLineageMembers) {
          for (const member of (Array.isArray(lineage.members) ? lineage.members : [])) {
            const memberUid = String(member && member.uid || '').trim();
            if (memberUid) excluded.add(memberUid);
          }
        }
        lineage.excludedUids = Array.from(excluded);
      }
    }
    if (!uid || options.preserveMembers) continue;
    const deletedLineages = new Set(lineageIds);
    for (const [lineageId, lineage] of Object.entries(config.sessions)) {
      const members = Array.isArray(lineage.members) ? lineage.members : [];
      if (!members.some(member => member && member.uid === uid && member.id === id)) continue;
      lineage.members = members.filter(member => !(member && member.uid === uid && member.id === id));
      deletedLineages.add(lineageId);
    }
    if (config.sessionIndex[uid] && config.sessionIndex[uid][id]) {
      deletedLineages.add(config.sessionIndex[uid][id]);
      delete config.sessionIndex[uid][id];
    }
    // 成员与索引摘掉之后再补墓碑，恢复时才能顺着墓碑找回原 lineage。
    for (const lineageId of deletedLineages) rememberDeletedLineageMember(config.sessions[lineageId], uid, id);
    for (const [key, mapping] of Object.entries(config.copies)) {
      if (mapping && String(mapping.targetId || '') === id) delete config.copies[key];
    }
  }
  if (!options.preserveMembers) config.duplicates = collectAutoCopyDuplicates(config);
  writeMeta(dataDir, meta);
  return rows.length;
}

function isAutoCopyTargetExcluded(dataDir, lineageId, uid) {
  const lineage = readAutoCopyConfig(dataDir).sessions[String(lineageId || '')];
  return !!(lineage && Array.isArray(lineage.excludedUids) && lineage.excludedUids.includes(String(uid || '').trim()));
}

// 会话在本账号恢复（官方客户端撤销删除，或 WorkDaddy 恢复接口）后，必须解除
// 「该账号已删除」的排除标记，否则一次删除会永久挡住这个账号的后续同步。
// 与 recordSessionDeletion 一样按来源关系（lineage）定位，不按标题推断。
// 删除已经按 lineage 级联到所有账号，所以恢复也按 lineage 解除：会话重新出现
// 就该在所有账号重新同步，而不是只在恢复它的那个账号存活。
function clearAutoCopyDeletionExclusions(dataDir, rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 0;
  const meta = readMeta(dataDir);
  const previous = meta.autoCopy;
  const config = ensureAutoCopyMeta(meta);
  let changed = config !== previous;
  let cleared = 0;
  for (const row of list) {
    const uid = String(row && row.user_id || '').trim();
    const id = String(row && row.id || '').trim();
    if (!uid || !id) continue;
    const lineageIds = new Set();
    collectLineageMembersForDelete(dataDir, [id], lineageIds);
    for (const lineageId of lineageIds) {
      const lineage = config.sessions[lineageId];
      if (!lineage || !Array.isArray(lineage.excludedUids)) continue;
      const remaining = options.lineageWide
        ? []
        : lineage.excludedUids.filter((value) => String(value || '').trim() !== uid);
      if (remaining.length === lineage.excludedUids.length) continue;
      lineage.excludedUids = remaining;
      cleared++;
      changed = true;
    }
  }
  if (changed) writeMeta(dataDir, meta);
  return cleared;
}

// 恢复入口（/api/sessions/restore、回收站还原、备份还原）专用：给定被恢复会话的
// uid + id，找回它原本所属的 lineage，按 lineage 解除全部删除排除，并把这条会话
// 重新挂回成员表与 sessionIndex，让下一次同步能为其它账号重新生成副本。
// 面板删除已经把成员与索引摘掉，这里只能顺着删除时写下的墓碑（deletedMembers）
// 定位；与删除一样只按来源关系判断，绝不根据标题或工作目录推断归属。
// 幂等：已解除过时不再写盘，返回值保持稳定；没有任何对应 lineage 时返回
// { released: false, lineageId: null, members: [] }。
function releaseSessionDeletionLineage(dataDir, uid, sessionId) {
  const empty = { released: false, lineageId: null, members: [] };
  const sourceUid = String(uid || '').trim();
  const id = String(sessionId || '').trim();
  if (!id) return empty;
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const indexed = sourceUid && config.sessionIndex[sourceUid] ? config.sessionIndex[sourceUid][id] : null;
  let lineageId = indexed && config.sessions[indexed] ? String(indexed) : '';
  if (!lineageId) {
    for (const [candidateId, lineage] of Object.entries(config.sessions)) {
      if (!lineage || !Array.isArray(lineage.deletedMembers)) continue;
      const hit = lineage.deletedMembers.some((member) => member && String(member.id || '').trim() === id
        && (!sourceUid || String(member.uid || '').trim() === sourceUid));
      if (hit) { lineageId = candidateId; break; }
    }
  }
  if (!lineageId) return empty;
  const lineage = config.sessions[lineageId];
  let changed = false;
  if (Array.isArray(lineage.excludedUids) && lineage.excludedUids.length) {
    lineage.excludedUids = [];
    changed = true;
  }
  if (lineage.deletedMembers !== undefined) {
    delete lineage.deletedMembers;
    changed = true;
  }
  if (lineage.enabled !== true) {
    lineage.enabled = true;
    changed = true;
  }
  if (sourceUid) {
    if (!config.sessionIndex[sourceUid]) config.sessionIndex[sourceUid] = {};
    if (config.sessionIndex[sourceUid][id] !== lineageId) {
      config.sessionIndex[sourceUid][id] = lineageId;
      changed = true;
    }
    const hasMember = (Array.isArray(lineage.members) ? lineage.members : [])
      .some((member) => member && member.uid === sourceUid && member.id === id);
    if (!hasMember) {
      addLineageMember(lineage, sourceUid, id);
      config.duplicates = collectAutoCopyDuplicates(config);
      changed = true;
    }
  }
  if (changed) writeMeta(dataDir, meta);
  const members = [];
  const seen = new Set();
  for (const member of (Array.isArray(lineage.members) ? lineage.members : [])) {
    const memberUid = String(member && member.uid || '').trim();
    const memberId = String(member && member.id || '').trim();
    if (!memberUid || !memberId) continue;
    const key = memberUid + '::' + memberId;
    if (seen.has(key)) continue;
    seen.add(key);
    members.push({ uid: memberUid, id: memberId });
  }
  return { released: true, lineageId, members };
}

// 删除的唯一范围：按 lineage 扩展到全部已关联物理副本（删除即同步）。
// 无 lineage 的会话映射回自身，独立会话删除不会波及别的账号。
// 返回 [{ uid, id, lineageId }]；uid 可能为空（脏索引），id 必有值。
// Copy guards consult provenance repeatedly. Rebuild its graph only after the
// meta-file fingerprint changes, rather than scanning every account per guard.
const lineageDeleteIndexes = new WeakMap();
function collectLineageMembersForDelete(dataDir, sessionIds, relatedLineageIds) {
  const config = readAutoCopyConfig(dataDir);
  const ids = new Set(
    (Array.isArray(sessionIds) ? sessionIds : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
  );
  if (!ids.size) return [];
  // 成员表、反向索引及历史复制映射共同证明同源关系。只查成员表会漏掉
  // 旧版复制记录，以及 normalizeAutoCopyLineages 拆出的重复物理会话。
  // 不使用标题、工作目录或消息相似度推断，避免删除独立会话。
  let indexes = lineageDeleteIndexes.get(config);
  if (!indexes) {
    const membersByLineage = new Map();
    const lineagesBySession = new Map();
    const lineagesByOrigin = new Map();
    const addLink = (lineageId, memberUid, memberId) => {
      if (!config.sessions[lineageId]) return;
      const uid = String(memberUid || '').trim();
      const id = String(memberId || '').trim();
      if (!id) return;
      if (!membersByLineage.has(lineageId)) membersByLineage.set(lineageId, new Map());
      membersByLineage.get(lineageId).set(id, { uid, id, lineageId });
      if (!lineagesBySession.has(id)) lineagesBySession.set(id, new Set());
      lineagesBySession.get(id).add(lineageId);
    };
    for (const [lineageId, lineage] of Object.entries(config.sessions)) {
      if (!lineage) continue;
      const origin = String(lineage.originLineageId || lineageId);
      if (!lineagesByOrigin.has(origin)) lineagesByOrigin.set(origin, []);
      lineagesByOrigin.get(origin).push(lineageId);
      for (const member of (Array.isArray(lineage.members) ? lineage.members : [])) {
        addLink(lineageId, member && member.uid, member && member.id);
      }
    }
    for (const [uid, index] of Object.entries(config.sessionIndex)) {
      for (const [id, lineageId] of Object.entries(index || {})) addLink(String(lineageId || ''), uid, id);
    }
    for (const [key, mapping] of Object.entries(config.copies)) {
      try {
        const parts = JSON.parse(key);
        if (Array.isArray(parts) && parts.length === 2) {
          addLink(String(parts[0] || ''), parts[1], mapping && mapping.targetId);
        }
      } catch (_) { /* Malformed legacy keys cannot establish a copy relationship. */ }
    }
    indexes = { membersByLineage, lineagesBySession, lineagesByOrigin };
    lineageDeleteIndexes.set(config, indexes);
  }
  const { membersByLineage, lineagesBySession, lineagesByOrigin } = indexes;
  const members = [];
  const seenIds = new Set();
  const seenLineages = new Set();
  for (const id of ids) {
    const pending = Array.from(lineagesBySession.get(id) || []);
    if (!pending.length && !seenIds.has(id)) {
      seenIds.add(id);
      members.push({ uid: '', id, lineageId: '' });
    }
    for (let i = 0; i < pending.length; i++) {
      const lineageId = pending[i];
      if (seenLineages.has(lineageId)) continue;
      seenLineages.add(lineageId);
      if (relatedLineageIds) relatedLineageIds.add(lineageId);
      const lineage = config.sessions[lineageId];
      const origin = String(lineage.originLineageId || lineageId);
      for (const related of lineagesByOrigin.get(origin) || []) {
        if (!seenLineages.has(related)) pending.push(related);
      }
      for (const member of (membersByLineage.get(lineageId) || new Map()).values()) {
        if (!seenIds.has(member.id)) {
          seenIds.add(member.id);
          members.push(member);
        }
        for (const related of lineagesBySession.get(member.id) || []) {
          if (!seenLineages.has(related)) pending.push(related);
        }
      }
    }
  }
  return members;
}

function removeAutoCopyAccount(dataDir, uid) {
  const sourceUid = String(uid || '').trim();
  if (!sourceUid) return 0;
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const index = config.sessionIndex[sourceUid] || {};
  const entries = Object.keys(index).map((sessionId) => ({ sessionId, lineageId: index[sessionId] }));
  let removed = 0;
  for (const entry of entries) {
    delete index[entry.sessionId];
    const lineage = config.sessions[entry.lineageId];
    if (!lineage) continue;
    lineage.members = (lineage.members || []).filter((member) => !(member && member.uid === sourceUid && member.id === entry.sessionId));
    if (!lineage.members.length) {
      delete config.sessions[entry.lineageId];
      if (config.targets && config.targets.sessions) delete config.targets.sessions[entry.lineageId];
      for (const key of Object.keys(config.copies)) {
        try {
          const parts = JSON.parse(key);
          if (Array.isArray(parts) && parts[0] === entry.lineageId) delete config.copies[key];
        } catch (_) {}
      }
    }
    removed++;
  }
  if (entries.length) {
    delete config.sessionIndex[sourceUid];
    writeMeta(dataDir, meta);
  }
  return removed;
}

function resolveMappingLineage(config, lineageOrUid, maybeSessionId) {
  if (maybeSessionId === undefined) return String(lineageOrUid || '');
  const sourceUid = String(lineageOrUid || '').trim();
  const sessionId = String(maybeSessionId || '').trim();
  return config.sessionIndex[sourceUid] && config.sessionIndex[sourceUid][sessionId]
    ? config.sessionIndex[sourceUid][sessionId]
    : '';
}

// The optional legacy sessionId argument keeps 1.0.15 local callers compatible
// while all persisted keys use lineageId + targetUid.
function getAutoCopyMapping(dataDir, lineageOrUid, targetUid, maybeSessionId) {
  const config = readAutoCopyConfig(dataDir);
  const lineageId = resolveMappingLineage(config, lineageOrUid, maybeSessionId);
  return config.copies[autoCopyRuleKey(lineageId, targetUid)] || null;
}

// Load the mappings for one target account from the memoized auto-copy config
// in one pass. Automatic switching can have hundreds of selected sessions;
// callers should not reparse the same metadata JSON once per session.
function getAutoCopyMappings(dataDir, lineageIds, targetUid) {
  const config = readAutoCopyConfig(dataDir);
  const result = new Map();
  for (const lineageId of new Set(Array.isArray(lineageIds) ? lineageIds : [])) {
    const mapping = config.copies[autoCopyRuleKey(lineageId, targetUid)];
    if (mapping) result.set(String(lineageId || ''), mapping);
  }
  return result;
}

function autoCopyTargetRowRevision(row) {
  return JSON.stringify([
    String(row && row.id || ''), String(row && row.user_id || ''),
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0),
    String(row && row.status || ''), String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

function autoCopyTargetStateRevision(row) {
  return JSON.stringify([
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0),
    String(row && row.status || ''), String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

// Older daemons persisted the source row's timestamps as the target baseline.
// Repair those cheap row-level baselines in one metadata write; file snapshots
// remain the authority for mappings that are actually marked dirty.
function migrateAutoCopyTargetRevisions(dataDir, rowsByKey) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const changed = [];
  for (const [key, mapping] of Object.entries(config.copies || {})) {
    if (!mapping || typeof mapping !== 'object' || !mapping.targetId) continue;
    let parts;
    try { parts = JSON.parse(key); } catch (_) { continue; }
    if (!Array.isArray(parts) || parts.length !== 2) continue;
    const rowKey = JSON.stringify([String(mapping.targetId), String(parts[1] || '')]);
    const row = rowsByKey && typeof rowsByKey.get === 'function' ? rowsByKey.get(rowKey) : null;
    if (!row) continue;
    const targetRevision = autoCopyTargetRowRevision(row);
    const targetStateRevision = autoCopyTargetStateRevision(row);
    if (mapping.targetRevision === targetRevision && mapping.targetStateRevision === targetStateRevision) continue;
    mapping.targetRevision = targetRevision;
    mapping.targetStateRevision = targetStateRevision;
    changed.push(key);
  }
  if (changed.length) writeMeta(dataDir, meta);
  return changed.length;
}

function setAutoCopyMapping(dataDir, lineageOrUid, targetUid, mappingOrSessionId, maybeMapping) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const legacyCall = arguments.length >= 5;
  const lineageId = resolveMappingLineage(config, lineageOrUid, legacyCall ? mappingOrSessionId : undefined);
  const mapping = legacyCall ? maybeMapping : mappingOrSessionId;
  const key = autoCopyRuleKey(lineageId, targetUid);
  config.copies[key] = Object.assign({}, mapping, { updatedAt: Date.now() });
  writeMeta(dataDir, meta);
  return config.copies[key];
}

function deleteAutoCopyMapping(dataDir, lineageOrUid, targetUid, maybeSessionId) {
  const meta = readMeta(dataDir);
  const config = ensureAutoCopyMeta(meta);
  const lineageId = resolveMappingLineage(config, lineageOrUid, maybeSessionId);
  delete config.copies[autoCopyRuleKey(lineageId, targetUid)];
  writeMeta(dataDir, meta);
}
return {
  readSharedSessionPool,
  writeSharedSessionPool,
  canonicalWorkspace,
  spacePathKey,
  emptySpaceIndex,
  buildSpaceIndex,
  isHiddenEmptySeedSpace,
  resolveSessionSpace,
  ensureAutoCopyMeta,
  getAutoCopyConfigStats,
  invalidateAutoCopyConfigCache,
  readAutoCopyConfig,
  mutateAutoCopyConfig,
  setAutoCopySessionMemberAndMapping,
  getAutoCopyRules,
  dedupeAutoCopySessionRows,
  setAutoCopyAllSessions,
  setAutoCopySettings,
  isAutoCopySessionSelected,
  setAutoCopyMode,
  setAutoCopyTargets,
  resolveAutoCopyTargets,
  autoCopyTargetAllows,
  setAutoCopyRule,
  getAutoCopySession,
  getAutoCopySessionMembers,
  getAutoCopySessionMemberRecords,
  selectLatestAutoCopyMember,
  ensureAutoCopySessions,
  ensureAutoCopySession,
  normalizeAutoCopyLineages,
  mergeAutoCopyLineages,
  addAutoCopySessionMember,
  removeAutoCopySessionMember,
  moveAutoCopySession,
  removeAutoCopyLineageMembers,
  pruneAutoCopyStaleEntries,
  adoptAutoCopySessions,
  removeAutoCopySession,
  recordSessionDeletion,
  isAutoCopyTargetExcluded,
  clearAutoCopyDeletionExclusions,
  releaseSessionDeletionLineage,
  collectLineageMembersForDelete,
  removeAutoCopyAccount,
  getAutoCopyMapping,
  getAutoCopyMappings,
  migrateAutoCopyTargetRevisions,
  setAutoCopyMapping,
  deleteAutoCopyMapping,
};
}

module.exports = { createAutoCopyConfig };
