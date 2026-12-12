'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { advancePast } = require('./automation-schedule.js');

const AUTOMATION_COLUMNS = [
  'id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at',
  'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'model_id',
  'model_is_thinking', 'skills_json', 'push_to_wechat', 'push_to_wecom_bot',
  'owner_user_id', 'owner_status', 'owner_source', 'expert_id', 'expert_marketplace',
  'connector_ids_json', 'permission_mode', 'created_at', 'updated_at', 'deleted_at',
  'wecom_bot_source', 'context_window', 'reasoning_effort', 'workspace_scope',
  'wecom_bot_chat_id',
];

// Older WorkBuddy builds inserted NULL into columns that are NOT NULL in the
// current schema. Reusing the official defaults keeps those historical tasks
// copyable while preserving NULL for genuinely nullable columns.
const AUTOMATION_DEFAULTS = {
  cwds: '[]',
  rrule: '',
  model_is_thinking: 0,
  skills_json: '[]',
  push_to_wechat: 0,
  push_to_wecom_bot: 0,
  owner_status: 'legacy_unassigned',
  connector_ids_json: '[]',
};

function cleanUid(value) {
  const uid = String(value || '').trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(uid) ? uid : '';
}

function readMapping(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid mapping');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    // Never silently lose task identities and create untracked copies.
    throw new Error('官方定时任务同步记录无法读取');
  }
}

function writeMapping(file, mapping) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(mapping, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function taskKey(sourceUid, sourceId, targetUid) {
  return `${sourceUid}:${sourceId}:${targetUid}`;
}

function nodeKey(uid, id) {
  return `${uid}:${id}`;
}

// Account ownership and execution history stay local. Only task definitions
// participate in edit detection, so a scheduler tick cannot undo a rename.
const DEFINITION_COLUMNS = AUTOMATION_COLUMNS.filter((column) => ![
  'id', 'owner_user_id', 'owner_status', 'owner_source', 'created_at', 'updated_at',
  'next_run_at', 'last_run_at',
].includes(column));
const SCHEDULE_COLUMNS = ['schedule_type', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'status'];

function columnValue(row, column) {
  return row[column] == null ? (AUTOMATION_DEFAULTS[column] ?? null) : row[column];
}

function fingerprint(row) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(DEFINITION_COLUMNS.map((column) => columnValue(row, column))))
    .digest('hex');
}

function taskFreshness(row) {
  const value = row.updated_at ?? row.created_at;
  const number = Number(value);
  return Number.isFinite(number) ? number : (Date.parse(value) || 0);
}

function isLive(row) {
  return row.deleted_at == null && row.status !== 'ARCHIVED';
}

function mappingGraph(mapping) {
  const graph = new Map();
  const connect = (left, right) => {
    if (!graph.has(left)) graph.set(left, new Set());
    if (!graph.has(right)) graph.set(right, new Set());
    graph.get(left).add(right);
    graph.get(right).add(left);
  };
  Object.entries(mapping || {}).forEach(([key, value]) => {
    const parts = String(key).split(':');
    if (parts.length < 3 || !value || typeof value !== 'object') return;
    const sourceUid = parts.shift();
    const targetUid = parts.pop();
    const sourceId = parts.join(':');
    const targetId = String(value.targetAutomationId || '').trim();
    if (!cleanUid(sourceUid) || !cleanUid(targetUid) || !sourceId || !targetId) return;
    const sourceNode = nodeKey(sourceUid, sourceId);
    const targetNode = nodeKey(targetUid, targetId);
    connect(sourceNode, targetNode);
  });
  return { graph };
}

function componentNodes(graph, start) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const node = queue.shift();
    for (const next of graph.get(node) || []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

function insertStatement(source, targetUid, id, override) {
  const columns = AUTOMATION_COLUMNS;
  const overrideNext = override && Object.prototype.hasOwnProperty.call(override, 'next_run_at');
  const values = columns.map((column) => {
    if (column === 'id') return id;
    if (column === 'owner_user_id') return targetUid;
    if (column === 'next_run_at' && overrideNext) return override.next_run_at;
    const value = source[column];
    if (value === undefined || value === null) {
      return Object.prototype.hasOwnProperty.call(AUTOMATION_DEFAULTS, column)
        ? AUTOMATION_DEFAULTS[column] : null;
    }
    return value;
  });
  const placeholders = columns.map(() => '?').join(', ');
  return {
    sql: `INSERT INTO automations (${columns.join(', ')}) VALUES (${placeholders})`,
    params: values,
  };
}

function freshnessOrder(preferredUid) {
  return (a, b) => taskFreshness(b) - taskFreshness(a) ||
    Number(b.owner_user_id === preferredUid) - Number(a.owner_user_id === preferredUid) ||
    nodeKey(a.owner_user_id, a.id).localeCompare(nodeKey(b.owner_user_id, b.id));
}

// 把行按 mapping 的连通分量聚成同步组，再把「不同账号下定义完全一致」的
// 组一对一合并。reconcile 与任务列表必须共用这份逻辑，否则面板上的一行
// 可能和真正会一起被对齐的那几份副本不是同一组。
function buildGroups(rows, mapping, retired) {
  const { graph } = mappingGraph(mapping);
  const byNode = new Map(rows.map(row => [nodeKey(row.owner_user_id, row.id), row]));
  const visited = new Set();
  const groups = [];
  for (const [node] of byNode) {
    if (visited.has(node) || retired[node]) continue;
    const nodes = componentNodes(graph, node);
    nodes.forEach(n => visited.add(n));
    const members = [...nodes].filter(n => byNode.has(n) && !retired[n]).map(n => byNode.get(n));
    if (members.length) groups.push(members);
  }

  // Adopt identical pre-existing copies one-to-one across different owners.
  // Never collapse intentionally separate tasks in the same account, nor
  // once tasks whose scheduled dates differ.
  for (let i = 0; i < groups.length; i++) {
    const ownersInGroup = new Set(groups[i].map(r => r.owner_user_id));
    const hashes = new Set(groups[i].filter(isLive).map(fingerprint));
    for (let j = i + 1; j < groups.length; j++) {
      if (!groups[j].length || groups[j].some(r => ownersInGroup.has(r.owner_user_id))) continue;
      if (!groups[j].some(r => isLive(r) && hashes.has(fingerprint(r)))) continue;
      groups[j].forEach(r => { ownersInGroup.add(r.owner_user_id); if (isLive(r)) hashes.add(fingerprint(r)); });
      groups[i].push(...groups[j]);
      groups[j] = [];
    }
  }
  return groups.filter(group => group.length);
}

// 同步组身份：副本 id 会随重建变化，任务改名又会改变定义指纹，只有「成员 id
// 集合」既稳定又不随改名丢失。注册表与 __syncState 平级存放，mappingGraph 会
// 忽略这种没有 uid:id:uid 结构的键。
function groupRegistry(mapping) {
  if (!mapping.__groups || typeof mapping.__groups !== 'object' || Array.isArray(mapping.__groups)) {
    mapping.__groups = {};
  }
  return mapping.__groups;
}

function entryIds(entry) {
  return entry && Array.isArray(entry.ids)
    ? entry.ids.filter(id => typeof id === 'string' && id)
    : [];
}

function ensureGroupEntry(registry, members, idFactory) {
  const ids = members.map(row => nodeKey(row.owner_user_id, row.id));
  const hits = Object.keys(registry).filter((groupId) => {
    const stored = entryIds(registry[groupId]);
    return ids.some(id => stored.includes(id));
  });
  const groupId = hits[0] || idFactory();
  const entry = registry[groupId] || { ids: [], scope: '', firstSeenAt: Date.now() };
  const merged = [...entryIds(entry)];
  ids.forEach((id) => { if (!merged.includes(id)) merged.push(id); });
  entry.ids = merged;
  if (typeof entry.scope !== 'string') entry.scope = '';
  if (typeof entry.firstSeenAt !== 'number' || !Number.isFinite(entry.firstSeenAt)) entry.firstSeenAt = Date.now();
  registry[groupId] = entry;
  for (const extra of hits.slice(1)) {
    const other = registry[extra];
    if (!entry.scope && other && typeof other.scope === 'string') entry.scope = other.scope;
    if (other && typeof other.firstSeenAt === 'number' && other.firstSeenAt < entry.firstSeenAt) {
      entry.firstSeenAt = other.firstSeenAt;
    }
    if (other) {
      entryIds(other).forEach((id) => { if (!entry.ids.includes(id)) entry.ids.push(id); });
    }
    delete registry[extra];
  }
  return { groupId, entry };
}

// 分组级覆盖优先，缺省回落到面板上的全局默认值。
function resolveGroupScope(entry, fallback) {
  const value = entry && typeof entry.scope === 'string' ? entry.scope : '';
  return value === 'once' || value === 'per-account' ? value : fallback;
}

// 一组任务在「任一账号执行过就跳过」下的执行水位。只有两种情况需要动数据：
// 组里已经有更靠后的槽位，或某个成员正在执行但 next 还停在旧槽位。
// 水位落在过去时一律不动，保留调度器原有的补跑语义。
function planAlignment(members, context) {
  const live = members.filter(isLive);
  if (!live.length) return null;
  const scheduleType = String(live[0].schedule_type || 'recurring').trim().toLowerCase();
  if (scheduleType === 'once') {
    // 一次性任务只要有一个活跃副本已经执行过（next 被清空），其余副本也不该再
    // 触发。执行失败后被暂停的副本不算执行过，留给目标账号重试一次。
    const consumed = live.some(row => row.next_run_at == null
      && String(row.status || '').toUpperCase() === 'ACTIVE');
    return consumed ? { nextRunAt: null } : null;
  }
  const values = live
    .map(row => row.next_run_at)
    .filter(value => typeof value === 'number' && Number.isFinite(value));
  if (!values.length) return null;
  const now = context.now;
  let watermark = Math.max(...values);
  if (context.runningIds && context.runningIds.size) {
    for (const row of live) {
      if (!context.runningIds.has(row.id)) continue;
      if (typeof row.next_run_at !== 'number' || row.next_run_at > now) continue;
      const ahead = advancePast(row, row.next_run_at, now);
      if (typeof ahead === 'number' && ahead > watermark) watermark = ahead;
    }
  }
  if (watermark <= now) return null;
  return { nextRunAt: watermark };
}

function createOfficialAutomationSync(options = {}) {
  const db = options.db;
  const mappingFile = options.mappingFile || path.join(String(options.dataDir || ''), 'official-automation-sync.json');
  const idFactory = options.idFactory || (() => crypto.randomUUID());
  const readNow = typeof options.now === 'function' ? options.now : () => Date.now();
  const readScope = typeof options.getScope === 'function'
    ? options.getScope
    : () => (options.scope === 'once' ? 'once' : 'per-account');
  if (!db || typeof db.all !== 'function') throw new TypeError('缺少官方定时任务数据库');

  async function readRunningIds() {
    try {
      const rows = await db.all('SELECT automation_id FROM automation_runtime_state WHERE running = 1');
      return new Set(rows.map(row => String(row.automation_id || '')));
    } catch (_) {
      // 旧版数据库没有运行时状态表，视为没有任务正在执行。
      return new Set();
    }
  }

  async function reconcile(sourceValue, targetValue) {
    const sourceUid = cleanUid(sourceValue);
    const targetUid = cleanUid(targetValue);
    const result = { copied: 0, updated: 0, removed: 0, skipped: 0, aligned: 0, total: 0 };
    if (!sourceUid || !targetUid) return result;

    // Reconcile the union for all saved accounts, including a third account's
    // unique tasks, before the destination renderer reads its task list.
    const savedUids = options.getAccountUids ? await options.getAccountUids() : [];
    const owners = [...new Set([sourceUid, targetUid, ...savedUids.map(cleanUid)].filter(Boolean))];
    const rows = await db.all(`SELECT ${AUTOMATION_COLUMNS.join(', ')} FROM automations
      WHERE owner_user_id IN (${owners.map(() => '?').join(', ')})`, owners);
    const mapping = readMapping(mappingFile);
    const state = mapping.__syncState || {};
    const snapshots = state.snapshots || {};
    const retired = { ...(state.retired || {}) };
    const nextSnapshots = { ...snapshots };
    const registry = groupRegistry(mapping);
    const fallbackScope = readScope() === 'once' ? 'once' : 'per-account';
    // 任何一组选了「任一账号执行过就跳过」就需要读运行中状态，否则连查都不查。
    const shared = fallbackScope === 'once' ||
      Object.keys(registry).some(groupId => resolveGroupScope(registry[groupId], '') === 'once');
    const runningIds = shared ? await readRunningIds() : new Set();
    const now = Number(readNow());
    const groups = buildGroups(rows, mapping, retired);
    const order = freshnessOrder(sourceUid);

    const statements = [];
    const usedIds = new Set(rows.map(r => r.id));
    for (const members of groups) {
      if (!members.length) continue;
      const { entry } = ensureGroupEntry(registry, members, idFactory);
      const groupScope = resolveGroupScope(entry, fallbackScope);
      const plan = groupScope === 'once' ? planAlignment(members, { now, runningIds }) : null;
      // A genuine definition edit beats an unchanged copy whose updated_at
      // merely advanced during execution. On first migration use latest edit.
      const changed = members.filter(row => {
        const previous = snapshots[nodeKey(row.owner_user_id, row.id)];
        return previous && previous !== fingerprint(row);
      });
      const canonical = [...(changed.length ? changed : members)].sort(order)[0];
      const live = isLive(canonical);
      if (live) result.total++;
      // 共享执行语义下，整组共用同一执行水位；默认模式不做任何 next_run_at 写入。
      const survivors = [];
      for (const owner of owners) {
        const candidates = members.filter(row => row.owner_user_id === owner).sort(order);
        let row = candidates[0];
        if (!row && !live) continue; // Do not manufacture deleted history.
        if (!row) {
          const id = String(idFactory());
          if (!/^[0-9a-f-]{8,128}$/i.test(id) || usedIds.has(id)) throw new Error('官方定时任务 ID 无效');
          usedIds.add(id);
          statements.push(insertStatement(canonical, owner, id, plan ? { next_run_at: plan.nextRunAt } : undefined));
          row = { ...canonical, id, owner_user_id: owner };
          result.copied++;
        } else if (fingerprint(row) !== fingerprint(canonical)) {
          const columns = [...DEFINITION_COLUMNS, 'updated_at'];
          // Renames do not overwrite the target's run history. A changed
          // schedule does need its new next occurrence, as in the official edit.
          if (SCHEDULE_COLUMNS.some(c => columnValue(row, c) !== columnValue(canonical, c))) columns.push('next_run_at');
          statements.push({
            sql: `UPDATE automations SET ${columns.map(c => `${c} = ?`).join(', ')} WHERE id = ? AND owner_user_id = ?`,
            params: [...columns.map(c => columnValue(canonical, c)), row.id, owner],
          });
          result.updated++;
        } else if (live) result.skipped++;
        survivors.push(row);
        nextSnapshots[nodeKey(owner, row.id)] = fingerprint(canonical);
        for (const duplicate of candidates.slice(1)) {
          retired[nodeKey(owner, duplicate.id)] = true;
        }
      }
      // 把落后于水位的副本推齐。只写 next_run_at，不碰 updated_at：编辑基线
      // 与指纹都不含这一列，写时间戳只会让同步误判成一次定义编辑。
      // 条件里带旧值，宿主同一时刻若已推进该行就放弃这次写入。
      if (plan) {
        for (const row of members.filter(isLive)) {
          if (plan.nextRunAt === null) {
            if (row.next_run_at == null) continue;
            statements.push({
              sql: 'UPDATE automations SET next_run_at = NULL WHERE id = ? AND owner_user_id = ? AND next_run_at = ?',
              params: [row.id, row.owner_user_id, row.next_run_at],
            });
            result.aligned++;
            continue;
          }
          if (typeof row.next_run_at !== 'number' || row.next_run_at >= plan.nextRunAt) continue;
          statements.push({
            sql: 'UPDATE automations SET next_run_at = ? WHERE id = ? AND owner_user_id = ? AND next_run_at = ?',
            params: [plan.nextRunAt, row.id, row.owner_user_id, row.next_run_at],
          });
          result.aligned++;
        }
      }
      // Keep historical edges, including missing old IDs, so old A→B→H
      // mappings still identify reverse copies after upgrading or restarting.
      for (const row of survivors) {
        if (row.id === canonical.id) continue;
        mapping[taskKey(canonical.owner_user_id, canonical.id, row.owner_user_id)] = {
          targetAutomationId: row.id,
          sourceUpdatedAt: canonical.updated_at == null ? null : String(canonical.updated_at),
        };
      }
    }

    for (const row of rows) {
      if (!retired[nodeKey(row.owner_user_id, row.id)] || !isLive(row)) continue;
      statements.push({
        sql: 'UPDATE automations SET deleted_at = ? WHERE id = ? AND owner_user_id = ?',
        params: [Date.now(), row.id, row.owner_user_id],
      });
      result.removed++;
    }
    // Persist identities before SQL so a crash or failed mapping write cannot
    // leave an inserted task without a lineage. Only advance edit baselines
    // after the transaction commits. Retired rows are retried after failures.
    mapping.__syncState = { ...state, snapshots, retired };
    writeMapping(mappingFile, mapping);
    if (statements.length) await db.transaction(statements);
    mapping.__syncState = { ...state, snapshots: nextSnapshots, retired };
    writeMapping(mappingFile, mapping);
    return result;
  }

  // Manual/automation switches can both reach this service; serialize them so
  // they cannot generate two IDs from the same pre-sync snapshot.
  let pending = Promise.resolve();
  function enqueue(work) {
    const run = pending.then(work);
    pending = run.catch(() => {});
    return run;
  }
  function syncOfficialAutomations(sourceUid, targetUid) {
    return enqueue(() => reconcile(sourceUid, targetUid));
  }
  // 启动与设置变更后的全组核对：以当前账号为源补齐缺失副本，并把执行水位对齐。
  // 只在「任一账号执行过就跳过」下由调用方触发，默认模式不会走到这里。
  syncOfficialAutomations.align = uid => enqueue(() => reconcile(uid, uid));
  async function readOwnedRows(extraUids) {
    const savedUids = options.getAccountUids ? await options.getAccountUids() : [];
    const owners = [...new Set([...extraUids, ...savedUids].map(cleanUid).filter(Boolean))];
    if (!owners.length) return { owners, rows: [] };
    const rows = await db.all(`SELECT ${AUTOMATION_COLUMNS.join(', ')} FROM automations
      WHERE owner_user_id IN (${owners.map(() => '?').join(', ')})`, owners);
    return { owners, rows };
  }

  // 面板上的任务列表按「同步组」列，不按副本列：三个账号的同一任务是 3 行库
  // 记录，用户只该看到 1 行。
  async function collectGroups(extraUid) {
    const { owners, rows } = await readOwnedRows([extraUid]);
    const mapping = readMapping(mappingFile);
    const state = mapping.__syncState || {};
    const registry = groupRegistry(mapping);
    const groups = buildGroups(rows, mapping, state.retired || {});
    const fallbackScope = readScope() === 'once' ? 'once' : 'per-account';
    const runningIds = await readRunningIds();
    const before = JSON.stringify(registry);
    const list = [];
    for (const members of groups) {
      const { groupId, entry } = ensureGroupEntry(registry, members, idFactory);
      const live = members.filter(isLive);
      if (!live.length) continue;
      const scope = resolveGroupScope(entry, fallbackScope);
      const canonical = [...live].sort(freshnessOrder(''))[0];
      const perOwner = owners
        .map((owner) => live.filter(row => row.owner_user_id === owner).sort(freshnessOrder(''))[0])
        .filter(Boolean);
      const nextValues = live
        .map(row => row.next_run_at)
        .filter(value => typeof value === 'number' && Number.isFinite(value));
      list.push({
        id: groupId,
        name: String(canonical.name || ''),
        scheduleType: String(canonical.schedule_type || 'recurring'),
        rrule: String(canonical.rrule || ''),
        scheduledAt: canonical.scheduled_at == null ? null : canonical.scheduled_at,
        validUntil: canonical.valid_until == null ? null : canonical.valid_until,
        status: String(canonical.status || ''),
        scope,
        scopeOverride: typeof entry.scope === 'string' ? entry.scope : '',
        // 分组注册时间：面板用它判断哪些任务是「同步开启之后新建的」，
        // 只在卡片上打一个未读标记，不打断用户。
        firstSeenAt: typeof entry.firstSeenAt === 'number' ? entry.firstSeenAt : null,
        // 共享执行语义下全组只有一个槽位，取最大值才是真正会跑的那次；
        // 每账号各跑一次时取最小值，代表最近一次会发生的执行。
        nextRunAt: nextValues.length
          ? (scope === 'once' ? Math.max(...nextValues) : Math.min(...nextValues))
          : null,
        running: perOwner.some(row => runningIds.has(String(row.id || ''))),
        accounts: perOwner.map(row => ({
          uid: String(row.owner_user_id || ''),
          id: String(row.id || ''),
          status: String(row.status || ''),
          nextRunAt: typeof row.next_run_at === 'number' ? row.next_run_at : null,
          lastRunAt: typeof row.last_run_at === 'number' ? row.last_run_at : null,
          running: runningIds.has(String(row.id || '')),
        })),
      });
    }
    if (JSON.stringify(registry) !== before) writeMapping(mappingFile, mapping);
    list.sort((a, b) => a.name.localeCompare(b.name));
    return { groups: list, owners, scope: fallbackScope };
  }

  // 逐任务与批量设置共用一条写入路径：先把分组注册齐，再一次性落盘，
  // 只有真的有分组切到共享执行才补一次对齐，避免批量设置触发十几次重算。
  async function setGroupsScope(entries, extraUid) {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) throw new Error('缺少定时任务分组');
    const mapping = readMapping(mappingFile);
    const registry = groupRegistry(mapping);
    // 先把当前数据里的分组注册齐，面板刚打开就改名也不会找不到组。
    const { rows } = await readOwnedRows([extraUid]);
    const groups = buildGroups(rows, mapping, (mapping.__syncState && mapping.__syncState.retired) || {});
    for (const members of groups) ensureGroupEntry(registry, members, idFactory);
    let updated = 0;
    let needsAlign = false;
    for (const item of list) {
      const groupId = String(item && item.groupId || '').trim();
      if (!groupId) continue;
      if (!registry[groupId]) throw new Error('找不到这个定时任务');
      const next = item.scope === 'once' || item.scope === 'per-account' ? item.scope : '';
      if (next) registry[groupId].scope = next;
      else delete registry[groupId].scope;
      if (next === 'once') needsAlign = true;
      updated++;
    }
    writeMapping(mappingFile, mapping);
    const uid = cleanUid(extraUid);
    // 改成「任一账号执行过就跳过」立刻对齐，用户不用等下一次切号才生效。
    if (needsAlign && uid) await reconcile(uid, uid);
    return { updated };
  }

  async function setGroupScope(groupValue, scopeValue, extraUid) {
    const groupId = String(groupValue || '').trim();
    if (!groupId) throw new Error('缺少定时任务分组');
    await setGroupsScope([{ groupId, scope: scopeValue }], extraUid);
    const next = scopeValue === 'once' || scopeValue === 'per-account' ? scopeValue : '';
    return { groupId, scope: next };
  }

  // 删除必须按同步组一起删：只删当前账号的副本，下一次同步会把别的账号里
  // 仍然活着的副本当成定义变更新建回来，任务当场复活。
  async function removeGroup(groupValue, extraUid) {
    const groupId = String(groupValue || '').trim();
    if (!groupId) throw new Error('缺少定时任务分组');
    const { rows } = await readOwnedRows([extraUid]);
    const mapping = readMapping(mappingFile);
    const registry = groupRegistry(mapping);
    const groups = buildGroups(rows, mapping, (mapping.__syncState && mapping.__syncState.retired) || {});
    let members = null;
    for (const group of groups) {
      const assigned = ensureGroupEntry(registry, group, idFactory).groupId;
      if (assigned === groupId) { members = group; break; }
    }
    if (!members) throw new Error('找不到这个定时任务');
    const live = members.filter(isLive);
    writeMapping(mappingFile, mapping);
    if (!live.length) return { groupId, deleted: 0 };
    const stamp = Number(readNow());
    await db.transaction(live.map(row => ({
      sql: 'UPDATE automations SET deleted_at = ?, updated_at = ? WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL',
      params: [stamp, stamp, row.id, row.owner_user_id],
    })));
    return { groupId, deleted: live.length };
  }

  // 启动与切号对齐的开关判定：全局默认或任一分组选了共享执行才需要跑。
  syncOfficialAutomations.hasSharedGroup = () => {
    try {
      const registry = readMapping(mappingFile).__groups || {};
      return Object.keys(registry).some(groupId => registry[groupId] && registry[groupId].scope === 'once');
    } catch (_) {
      return false;
    }
  };
  syncOfficialAutomations.list = uid => enqueue(() => collectGroups(uid));
  syncOfficialAutomations.setGroupScope = (groupId, scope, uid) => enqueue(() => setGroupScope(groupId, scope, uid));
  syncOfficialAutomations.setGroupsScope = (entries, uid) => enqueue(() => setGroupsScope(entries, uid));
  syncOfficialAutomations.removeGroup = (groupId, uid) => enqueue(() => removeGroup(groupId, uid));
  return syncOfficialAutomations;
}

module.exports = { AUTOMATION_COLUMNS, cleanUid, createOfficialAutomationSync };
