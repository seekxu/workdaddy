'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { renameWithRetry } = require('./atomic-file-write.js');
const { advancePast, normalizeSchedule } = require('./automation-schedule.js');

// 官方任务定义列的同步白名单，按产品实际 schema 裁剪后使用。
// CodeDaddy 的 model_effort / model_context_length 属于任务定义，必须参与复制、
// 更新与指纹；last_conversation_id_map 是执行态/本地会话索引，显式排除。
const AUTOMATION_COLUMNS = [
  'id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at',
  'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'model_id',
  'model_is_thinking', 'model_effort', 'model_context_length', 'skills_json',
  'push_to_wechat', 'push_to_wecom_bot',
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

// 宿主调度器自己会按秒级轮询处理到期任务，几十秒的偏差不算「错过」。只有执行
// 槽位过去超过这个宽限期、任务也确认没在跑，才在面板上标「已错过」。
const MISSED_GRACE_MS = 2 * 60 * 1000;
// 只回看最近 31 天：更久没跑的任务多半不是「刚错过一次」，标出来只会扰民。
const MISSED_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;
const WEEKDAY_ORDER = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

// 从 RRULE 推「最近一个已经过去的执行槽位」。
// 只展开能无歧义计算的写法：FREQ=DAILY/WEEKLY/MONTHLY/YEARLY + BYHOUR/BYMINUTE
// （必要时 BYDAY / BYMONTHDAY / BYMONTH）。带 INTERVAL / COUNT / UNTIL / BYSETPOS
// 或缺少必填项时返回 null——宁可少标一次「已错过」，也不能把「每两天跑一次」
// 误判成今天漏跑。
function lastScheduledSlot(rrule, nowMs) {
  const text = String(rrule || '').toUpperCase();
  const now = Number(nowMs);
  if (!text || !Number.isFinite(now)) return null;
  if (/INTERVAL|COUNT|UNTIL|BYSETPOS|BYYEARDAY|BYWEEKNO/.test(text)) return null;
  const parts = {};
  for (const chunk of text.split(';')) {
    const index = chunk.indexOf('=');
    if (index <= 0) continue;
    parts[chunk.slice(0, index).trim()] = chunk.slice(index + 1).trim();
  }
  const number = (value, fallback) => {
    const parsed = Number(String(value == null ? '' : value).trim());
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const hour = parts.BYHOUR == null ? 0 : number(parts.BYHOUR, -1);
  const minute = parts.BYMINUTE == null ? 0 : number(parts.BYMINUTE, -1);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const byDay = parts.BYDAY
    ? parts.BYDAY.split(',').map(value => WEEKDAY_ORDER.indexOf(value.trim().slice(-2))).filter(index => index >= 0)
    : [];
  if (parts.BYDAY && !byDay.length) return null;
  const monthDays = parts.BYMONTHDAY
    ? parts.BYMONTHDAY.split(',').map(value => number(value, -1)).filter(value => value >= 1 && value <= 31)
    : [];
  if (parts.BYMONTHDAY && !monthDays.length) return null;
  const months = parts.BYMONTH
    ? parts.BYMONTH.split(',').map(value => number(value, -1)).filter(value => value >= 1 && value <= 12)
    : [];
  if (parts.BYMONTH && !months.length) return null;
  const at = (year, monthIndex, day) => {
    const candidate = new Date(year, monthIndex, day, hour, minute, 0, 0);
    // 2 月 31 日这类不存在的日期会被 Date 进位到下个月，必须挡掉。
    if (candidate.getFullYear() !== year || candidate.getMonth() !== monthIndex || candidate.getDate() !== day) return null;
    return candidate.getTime();
  };
  const latest = (candidates) => {
    let best = null;
    for (const candidate of candidates) {
      if (candidate == null || candidate > now) continue;
      if (best == null || candidate > best) best = candidate;
    }
    return best;
  };
  const freq = String(parts.FREQ || '');
  if (freq === 'DAILY') {
    const today = new Date(now);
    const candidates = [];
    for (let offset = 0; offset <= 2; offset++) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
      if (byDay.length && !byDay.includes(day.getDay())) continue;
      candidates.push(at(day.getFullYear(), day.getMonth(), day.getDate()));
    }
    return latest(candidates);
  }
  if (freq === 'WEEKLY') {
    // 没有 BYDAY 就不知道每周哪一天，不能猜。
    if (!byDay.length) return null;
    const today = new Date(now);
    const candidates = [];
    for (let offset = 0; offset <= 14; offset++) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
      if (!byDay.includes(day.getDay())) continue;
      candidates.push(at(day.getFullYear(), day.getMonth(), day.getDate()));
    }
    return latest(candidates);
  }
  if (freq === 'MONTHLY') {
    if (!monthDays.length) return null;
    const today = new Date(now);
    const candidates = [];
    for (let offset = 0; offset <= 3; offset++) {
      const month = new Date(today.getFullYear(), today.getMonth() - offset, 1);
      for (const day of monthDays) candidates.push(at(month.getFullYear(), month.getMonth(), day));
    }
    return latest(candidates);
  }
  if (freq === 'YEARLY') {
    if (!monthDays.length || !months.length) return null;
    const today = new Date(now);
    const candidates = [];
    for (let offset = 0; offset <= 2; offset++) {
      const year = today.getFullYear() - offset;
      for (const month of months) for (const day of monthDays) candidates.push(at(year, month - 1, day));
    }
    return latest(candidates);
  }
  return null;
}

function stampText(value) {
  if (value == null) return '无';
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '无';
  const date = new Date(number);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function timestampMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const raw = String(value).trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

// 只有落在任务定义更新时间之后、且处于 valid_from/valid_until 有效期内的槽位，
// 才算「按当前规则本该跑却没跑」。改了 RRULE 或有效期后不能把旧规则的槽位
// 或有效期外的槽位算成错过。
function missedSlotFor(row, nowMs) {
  const slot = lastScheduledSlot(row && row.rrule, nowMs);
  if (slot == null) return null;
  const changedAt = Math.max(timestampMs(row && row.updated_at), timestampMs(row && row.created_at));
  if (changedAt > 0 && slot <= changedAt) return null;
  const schedule = normalizeSchedule(row);
  if (schedule.validFrom !== undefined && slot < schedule.validFrom) return null;
  if (schedule.validUntil !== undefined && slot > schedule.validUntil) return null;
  return slot;
}

// 列表与补跑共用同一套槽位/错过判定，避免补跑去重看的是另一个槽位。
function groupRunState(live, canonical, scope, runtimeState, now) {
  const nextValues = live
    .map(row => row.next_run_at)
    .filter(value => typeof value === 'number' && Number.isFinite(value));
  // 共享执行语义下全组只有一个槽位，取最大值才是真正会跑的那次；
  // 每账号各跑一次时取最小值，代表最近一次会发生的执行。
  const nextRunAt = nextValues.length
    ? (scope === 'once' ? Math.max(...nextValues) : Math.min(...nextValues))
    : null;
  const running = live.some(row => (runtimeState.get(String(row.id || '')) || {}).running === true);
  // 最近一次真实运行时间取「运行时状态」和副本上 last_run_at 的较大值：
  // 宿主有时只更新其中一处。
  let lastRunAt = 0;
  for (const row of live) {
    lastRunAt = Math.max(lastRunAt, Number(row.last_run_at) || 0, (runtimeState.get(String(row.id || '')) || {}).lastRunAt || 0);
  }
  // 两个错过判据：
  //  a) 槽位停在过去（客户端退出期间到点，宿主没补跑）；
  //  b) 槽位已被宿主推到未来，但按 RRULE 最近一次该跑的时间没有运行记录
  //     （整点空跳：时间跳了、台帐没有）。
  const stalledSlot = nextRunAt != null && nextRunAt <= now - MISSED_GRACE_MS ? nextRunAt : null;
  const scheduledSlot = missedSlotFor(canonical, now);
  const skippedSlot = scheduledSlot != null
    && now - scheduledSlot >= MISSED_GRACE_MS
    && now - scheduledSlot <= MISSED_LOOKBACK_MS
    && lastRunAt > 0
    && lastRunAt < scheduledSlot
    ? scheduledSlot
    : null;
  const missedAt = running ? null : (stalledSlot != null ? stalledSlot : skippedSlot);
  return { nextRunAt, running, lastRunAt, missedAt };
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
  renameWithRetry(tmp, file);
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

// 两个产品的 automations 表并非同一份 schema：WorkBuddy 用 owner_user_id / deleted_at，
// CodeBuddy 用 user_id 且没有软删列。按库内实际列裁剪，逻辑列名仍统一叫
// owner_user_id，上层分组与指纹逻辑不用感知产品差异。
function createSchemaLoader(db) {
  let cached = null;
  return function loadSchema() {
    if (!cached) {
      cached = (async () => {
        const info = await db.all('PRAGMA table_info(automations)');
        const existing = info.map(row => String(row.name || '')).filter(Boolean);
        if (!existing.length) throw new Error('当前产品没有官方定时任务表');
        const ownerColumn = existing.includes('owner_user_id')
          ? 'owner_user_id'
          : (existing.includes('user_id') ? 'user_id' : '');
        if (!ownerColumn) throw new Error('官方定时任务表缺少账号归属列');
        return {
          columns: AUTOMATION_COLUMNS.filter(column => column === 'owner_user_id' || existing.includes(column)),
          ownerColumn,
          softDelete: existing.includes('deleted_at'),
          columnName: column => (column === 'owner_user_id' ? ownerColumn : column),
        };
      })();
      // 客户端尚未建表时不要把失败缓存成永久不可用：下一次请求重新探测。
      cached.catch(() => { cached = null; });
    }
    return cached;
  };
}

function selectAutomations(schema, owners) {
  const projection = schema.columns.map((column) => {
    if (column !== 'owner_user_id' || schema.ownerColumn === 'owner_user_id') return column;
    return `${schema.ownerColumn} AS owner_user_id`;
  });
  return {
    sql: `SELECT ${projection.join(', ')} FROM automations WHERE ${schema.ownerColumn} IN (${owners.map(() => '?').join(', ')})`,
    params: owners,
  };
}

function insertStatement(schema, source, targetUid, id, override) {
  const columns = schema.columns;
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
    sql: `INSERT INTO automations (${columns.map(schema.columnName).join(', ')}) VALUES (${placeholders})`,
    params: values,
  };
}

// 没有 deleted_at 的表只能物理删除；两种写法都带账号条件，避免跨账号误删。
function retireStatement(schema, row, stamp) {
  if (!schema.softDelete) {
    return {
      sql: `DELETE FROM automations WHERE id = ? AND ${schema.ownerColumn} = ?`,
      params: [row.id, row.owner_user_id],
    };
  }
  return {
    sql: `UPDATE automations SET deleted_at = ? WHERE id = ? AND ${schema.ownerColumn} = ?`,
    params: [stamp, row.id, row.owner_user_id],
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
  // 对齐写 next_run_at 是「看不见的写入」：用户只看到任务没在整点跑。把每次写入的
  // 任务、账号和旧/新槽位落到 daemon 日志，事后能查到是谁推的、推到了几点。
  const log = typeof options.log === 'function' ? options.log : () => {};
  if (!db || typeof db.all !== 'function') throw new TypeError('缺少官方定时任务数据库');
  const loadSchema = createSchemaLoader(db);

  // 运行中状态与最近一次运行时间：判断「宿主把 next_run_at 推到下一天但没跑」
  // 只能靠这张表里的 last_run_at 与 RRULE 推导出的槽位对比。
  async function readRuntimeState() {
    const state = new Map();
    let rows = null;
    try {
      rows = await db.all('SELECT automation_id, running, last_run_at FROM automation_runtime_state');
    } catch (_) {
      // 旧库的表可能还没有 last_run_at 列：回退只读运行中状态，不能整表丢弃。
      try {
        rows = await db.all('SELECT automation_id, running FROM automation_runtime_state');
      } catch (_) {
        // 旧版数据库没有运行时状态表：视为没有任务在跑，也没有最近运行时间。
        return state;
      }
    }
    for (const row of rows) {
      const id = String(row.automation_id || '');
      if (!id) continue;
      state.set(id, {
        running: Number(row.running) === 1,
        lastRunAt: Number(row.last_run_at) > 0 ? Number(row.last_run_at) : 0,
      });
    }
    return state;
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
    const schema = await loadSchema();
    const selected = selectAutomations(schema, owners);
    const rows = await db.all(selected.sql, selected.params);
    const mapping = readMapping(mappingFile);
    const state = mapping.__syncState || {};
    const snapshots = state.snapshots || {};
    const retired = { ...(state.retired || {}) };
    const nextSnapshots = { ...snapshots };
    const registry = groupRegistry(mapping);
    const fallbackScope = readScope() === 'once' ? 'once' : 'per-account';
    const shared = fallbackScope === 'once' ||
      Object.keys(registry).some(groupId => resolveGroupScope(registry[groupId], '') === 'once');
    // 任何一组选了「任一账号执行过就跳过」就需要读运行中状态，但 last_run_at 回填
    // 与漏跑判定在默认模式下也要用，所以运行时状态始终读一次（单表查询，开销很小）。
    const runtimeState = await readRuntimeState();
    const runningIds = shared
      ? new Set([...runtimeState.entries()].filter(([, value]) => value.running).map(([id]) => id))
      : new Set();
    const now = Number(readNow());
    const groups = buildGroups(rows, mapping, retired);
    const order = freshnessOrder(sourceUid);

    const statements = [];
    const usedIds = new Set(rows.map(r => r.id));
    // 记录这次对齐实际改了哪些副本（任务、账号、旧值、新值），提交后统一写日志。
    const alignedChanges = [];
    // last_run_at 回填与漏跑台账同样在事务提交后才写日志。
    const lastRunBackfills = [];
    const skipNotices = [];
    const missedNotices = { ...(state.missedNotices || {}) };
    let missedNoticesChanged = false;
    for (const members of groups) {
      if (!members.length) continue;
      const { groupId, entry } = ensureGroupEntry(registry, members, idFactory);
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
      // 官方任务的 automations.last_run_at 常年为空（宿主只更新运行时状态表），
      // 面板与外部工具都会误以为「从未运行」。这里用运行时状态回填：只增不减，
      // 带旧值条件，宿主同一时刻自己写了就放弃本次。
      const liveMembers = members.filter(isLive);
      let groupLastRunAt = 0;
      for (const memberRow of liveMembers) {
        const runtimeRow = runtimeState.get(String(memberRow.id || '')) || {};
        const stored = Number(memberRow.last_run_at) || 0;
        groupLastRunAt = Math.max(groupLastRunAt, stored, runtimeRow.lastRunAt || 0);
        if (!schema.columns.includes('last_run_at')) continue;
        const actual = Math.max(stored, runtimeRow.lastRunAt || 0);
        if (actual <= stored) continue;
        statements.push({
          sql: `UPDATE automations SET last_run_at = ? WHERE id = ? AND ${schema.ownerColumn} = ? AND (last_run_at IS NULL OR last_run_at < ?)`,
          params: [actual, memberRow.id, memberRow.owner_user_id, actual],
        });
        lastRunBackfills.push({
          name: String(canonical.name || ''),
          uid: String(memberRow.owner_user_id || ''),
          from: stored,
          to: actual,
        });
      }
      // 槽位被跳过时留一条台账：宿主不写 automation_runs，我们至少在自己的日志里
      // 记下「哪一次该跑没跑」。同一任务同一槽位只记一次，避免每轮核对重复刷。
      const groupRunning = liveMembers.some(memberRow => (runtimeState.get(String(memberRow.id || '')) || {}).running === true);
      const slot = missedSlotFor(canonical, now);
      if (!groupRunning && slot != null
        && now - slot >= MISSED_GRACE_MS && now - slot <= MISSED_LOOKBACK_MS
        && groupLastRunAt > 0 && groupLastRunAt < slot
        && missedNotices[groupId] !== slot) {
        missedNotices[groupId] = slot;
        missedNoticesChanged = true;
        skipNotices.push({ name: String(canonical.name || ''), slot, lastRunAt: groupLastRunAt });
      }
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
          statements.push(insertStatement(schema, canonical, owner, id, plan ? { next_run_at: plan.nextRunAt } : undefined));
          row = { ...canonical, id, owner_user_id: owner };
          result.copied++;
        } else if (fingerprint(row) !== fingerprint(canonical)) {
          const columns = [...DEFINITION_COLUMNS, 'updated_at'].filter(column => schema.columns.includes(column));
          // Renames do not overwrite the target's run history. A changed
          // schedule does need its new next occurrence, as in the official edit.
          if (SCHEDULE_COLUMNS.some(c => columnValue(row, c) !== columnValue(canonical, c))) columns.push('next_run_at');
          statements.push({
            sql: `UPDATE automations SET ${columns.map(c => `${c} = ?`).join(', ')} WHERE id = ? AND ${schema.ownerColumn} = ?`,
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
              sql: `UPDATE automations SET next_run_at = NULL WHERE id = ? AND ${schema.ownerColumn} = ? AND next_run_at = ?`,
              params: [row.id, row.owner_user_id, row.next_run_at],
            });
            alignedChanges.push({ name: String(canonical.name || ''), uid: String(row.owner_user_id || ''), from: row.next_run_at, to: null });
            result.aligned++;
            continue;
          }
          if (typeof row.next_run_at !== 'number' || row.next_run_at >= plan.nextRunAt) continue;
          statements.push({
            sql: `UPDATE automations SET next_run_at = ? WHERE id = ? AND ${schema.ownerColumn} = ? AND next_run_at = ?`,
            params: [plan.nextRunAt, row.id, row.owner_user_id, row.next_run_at],
          });
          alignedChanges.push({ name: String(canonical.name || ''), uid: String(row.owner_user_id || ''), from: row.next_run_at, to: plan.nextRunAt });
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
      statements.push(retireStatement(schema, row, Date.now()));
      result.removed++;
    }
    // Persist identities before SQL so a crash or failed mapping write cannot
    // leave an inserted task without a lineage. Only advance edit baselines
    // after the transaction commits. Retired rows are retried after failures.
    // 漏跑台账只保留最近 500 个任务，避免长期运行后无限增长。
    const noticeKeys = Object.keys(missedNotices);
    if (noticeKeys.length > 500) {
      for (const key of noticeKeys.slice(0, noticeKeys.length - 500)) delete missedNotices[key];
    }
    // 先只把身份边与既有同步状态落盘，保证 SQL 失败也不丢 lineage；新的快照、
    // retired 标记与漏跑台账必须等事务提交成功后再写，否则失败回滚会永久静默
    // 漏跑通知并提前淘汰副本。
    mapping.__syncState = state;
    writeMapping(mappingFile, mapping);
    if (statements.length) await db.transaction(statements);
    mapping.__syncState = { ...state, snapshots: nextSnapshots, retired, missedNotices };
    writeMapping(mappingFile, mapping);
    // 提交成功后才写日志：事务回滚时不能留下「已对齐」的假记录。
    if (alignedChanges.length) {
      const detail = alignedChanges.slice(0, 8)
        .map(item => `${item.name} ${item.uid} ${stampText(item.from)} → ${stampText(item.to)}`)
        .join(' ');
      log('[automation-sync] 共享执行对齐 ' + alignedChanges.length + ' 份副本 ' + detail
        + (alignedChanges.length > 8 ? ' 等' : ''));
    }
    if (lastRunBackfills.length) {
      const detail = lastRunBackfills.slice(0, 8)
        .map(item => `${item.name} ${item.uid} ${stampText(item.from)} → ${stampText(item.to)}`)
        .join(' ');
      log('[automation-sync] 回填最近运行时间 ' + lastRunBackfills.length + ' 份副本 ' + detail
        + (lastRunBackfills.length > 8 ? ' 等' : ''));
    }
    if (skipNotices.length) {
      const detail = skipNotices.slice(0, 8)
        .map(item => `${item.name} ${stampText(item.slot)} 没有运行记录 最近一次运行停在 ${stampText(item.lastRunAt)}`)
        .join(' ');
      log('[automation-sync] 漏跑 ' + skipNotices.length + ' 次 ' + detail + (skipNotices.length > 8 ? ' 等' : ''));
    }
    result.lastRunFilled = lastRunBackfills.length;
    result.missed = skipNotices.length;
    result.missedNoticesChanged = missedNoticesChanged;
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
    const schema = await loadSchema();
    const selected = selectAutomations(schema, owners);
    const rows = await db.all(selected.sql, selected.params);
    return { owners, rows, schema };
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
    const runtimeState = await readRuntimeState();
    const now = Number(readNow());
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
      const runState = groupRunState(live, canonical, scope, runtimeState, now);
      const nextRunAt = runState.nextRunAt;
      const running = runState.running;
      const lastRunAt = runState.lastRunAt;
      const missedAt = runState.missedAt;
      const manualRerun = state.manualReruns && typeof state.manualReruns === 'object' && !Array.isArray(state.manualReruns)
        ? state.manualReruns[groupId]
        : null;
      const rerunSlot = manualRerun && Number.isFinite(Number(manualRerun.slot)) ? Number(manualRerun.slot) : null;
      const rerunAt = manualRerun && Number.isFinite(Number(manualRerun.at)) ? Number(manualRerun.at) : null;
      // 补跑标记只在没有更新的运行记录前展示；同一错过槽位重复补跑时按钮置灰/拦截。
      const rerunVisible = rerunAt != null && rerunAt > 0 && (!lastRunAt || rerunAt > lastRunAt);
      const rerunBlocked = missedAt != null && rerunSlot != null && rerunSlot === missedAt;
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
        nextRunAt,
        missed: missedAt != null,
        missedAt,
        manualRerunAt: rerunVisible ? rerunAt : null,
        manualRerunSlot: rerunVisible ? rerunSlot : null,
        rerunBlocked,
        lastRunAt: lastRunAt || null,
        running,
        accounts: perOwner.map(row => ({
          uid: String(row.owner_user_id || ''),
          id: String(row.id || ''),
          status: String(row.status || ''),
          nextRunAt: typeof row.next_run_at === 'number' ? row.next_run_at : null,
          lastRunAt: typeof row.last_run_at === 'number' ? row.last_run_at : null,
          running: (runtimeState.get(String(row.id || '')) || {}).running === true,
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
    const { rows, schema } = await readOwnedRows([extraUid]);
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
    await db.transaction(live.map((row) => {
      if (!schema.softDelete) {
        return {
          sql: `DELETE FROM automations WHERE id = ? AND ${schema.ownerColumn} = ?`,
          params: [row.id, row.owner_user_id],
        };
      }
      return {
        sql: `UPDATE automations SET deleted_at = ?, updated_at = ? WHERE id = ? AND ${schema.ownerColumn} = ? AND deleted_at IS NULL`,
        params: [stamp, stamp, row.id, row.owner_user_id],
      };
    }));
    return { groupId, deleted: live.length };
  }

  // 手动补跑：把分组的执行槽位推到现在，让宿主调度器在下一次轮询时跑一次。
  // 共享执行语义下只推一份副本，否则所有账号会在同一分钟一起补跑；每账号各跑
  // 一次时逐份推。只改 next_run_at，不动 last_run_at / 定义 / 编辑基线。
  async function runNowGroup(groupValue, extraUid) {
    const groupId = String(groupValue || '').trim();
    if (!groupId) throw new Error('缺少定时任务分组');
    const { rows, schema } = await readOwnedRows([extraUid]);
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
    if (!live.length) return { groupId, updated: 0, accounts: 0, manualRerun: false, missedSlot: null, manualRerunAt: null };
    const fallbackScope = readScope() === 'once' ? 'once' : 'per-account';
    const scope = resolveGroupScope(registry[groupId], fallbackScope);
    const currentUid = cleanUid(extraUid);
    const sortedLive = [...live].sort(freshnessOrder(currentUid));
    const canonical = [...live].sort(freshnessOrder(''))[0];
    const runtimeState = await readRuntimeState();
    const now = Number(readNow());
    const missedAt = groupRunState(live, canonical, scope, runtimeState, now).missedAt;
    const syncState = mapping.__syncState && typeof mapping.__syncState === 'object' && !Array.isArray(mapping.__syncState)
      ? mapping.__syncState
      : {};
    const manualReruns = syncState.manualReruns && typeof syncState.manualReruns === 'object' && !Array.isArray(syncState.manualReruns)
      ? { ...syncState.manualReruns }
      : {};
    const previousRerun = manualReruns[groupId];
    // 同一分组同一个错过槽位只允许补跑一次，重复请求在写库前直接拒绝。
    if (missedAt != null && previousRerun && typeof previousRerun === 'object' && Number(previousRerun.slot) === missedAt) {
      const error = new Error('这次错过的执行已经补跑过 同一周期只补跑一次');
      error.code = 'WBS_RERUN_ALREADY_DONE';
      throw error;
    }
    // 共享执行只推一份副本时优先当前登录账号：另一账号的副本即使 updated_at
    // 更新，也不能让当前账号错过立即执行。
    const preferred = currentUid ? sortedLive.find(row => row.owner_user_id === currentUid) : null;
    const targets = scope === 'once'
      ? [preferred || sortedLive[0]].filter(Boolean)
      : live;
    await db.transaction(targets.map(row => ({
      sql: `UPDATE automations SET next_run_at = ? WHERE id = ? AND ${schema.ownerColumn} = ?`,
      params: [now, row.id, row.owner_user_id],
    })));
    let manualRerunAt = null;
    if (missedAt != null) {
      manualReruns[groupId] = { slot: missedAt, at: now };
      const keys = Object.keys(manualReruns);
      if (keys.length > 500) {
        for (const key of keys.slice(0, keys.length - 500)) delete manualReruns[key];
      }
      mapping.__syncState = { ...syncState, manualReruns };
      writeMapping(mappingFile, mapping);
      manualRerunAt = now;
    }
    log('[automation-sync] 手动补跑 ' + groupId + ' ' + targets.length + ' 份副本的执行时间改为现在'
      + (missedAt != null ? ' 槽位 ' + stampText(missedAt) : '')
      + ' 任务 ' + String(live[0].name || ''));
    return {
      groupId,
      updated: targets.length,
      accounts: targets.length,
      manualRerun: missedAt != null,
      missedSlot: missedAt,
      manualRerunAt,
    };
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
  // 面板用它决定要不要露出「执行范围」整行：表不存在或结构不认识时如实说不支持，
  // 而不是让接口 500 后把入口永久藏住。
  syncOfficialAutomations.supports = () => loadSchema().then(() => true).catch(() => false);
  syncOfficialAutomations.setGroupScope = (groupId, scope, uid) => enqueue(() => setGroupScope(groupId, scope, uid));
  syncOfficialAutomations.setGroupsScope = (entries, uid) => enqueue(() => setGroupsScope(entries, uid));
  syncOfficialAutomations.removeGroup = (groupId, uid) => enqueue(() => removeGroup(groupId, uid));
  syncOfficialAutomations.runNow = (groupId, uid) => enqueue(() => runNowGroup(groupId, uid));
  return syncOfficialAutomations;
}

module.exports = { AUTOMATION_COLUMNS, MISSED_GRACE_MS, MISSED_LOOKBACK_MS, cleanUid, stampText, lastScheduledSlot, createOfficialAutomationSync, createSchemaLoader };
