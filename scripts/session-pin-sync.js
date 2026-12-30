'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { renameWithRetry } = require('./atomic-file-write.js');

// 会话 / 工作区置顶状态跨账号同步。只保留置顶项 ID，不保存会话正文与账号凭据。
// 这里不是置顶的权威存储：官方客户端自己的接口或数据表才是来源，本模块只是在
// 切换账号（同步会话 / 共享会话池）或复制会话时把置顶状态投递到另一端并在
// 写入后重新读取对账。支持置顶与取消置顶两个方向。
//
// 状态文件 v2：
//   snapshots[uid] = { sessions: 置顶会话 ID, spaces: 置顶工作区 ID }
//   removals[uid]  = { sessions / spaces: 曾置顶后被取消的 ID }，用于向其它账号传播
//   取消置顶；重新置顶会自动移出。没有历史基线时不记录取消，避免首轮把别人的
//   置顶当成取消置顶清掉。
//   pending[target] = 待投递到目标账号的源快照（含取消置顶清单）。
const MAX_REMOVAL_IDS = 5000;

function emptyState() {
  return { version: 2, snapshots: {}, removals: {}, pending: {} };
}

function cleanIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : [])
    .filter(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)))];
}

function normalizeSnapshot(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    sessions: cleanIds(value.sessions),
    spaces: cleanIds(value.spaces),
    at: Number.isFinite(Number(value.at)) ? Number(value.at) : 0,
  };
}

function normalizeRemovals(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    sessions: cleanIds(value.sessions).slice(-MAX_REMOVAL_IDS),
    spaces: cleanIds(value.spaces).slice(-MAX_REMOVAL_IDS),
  };
}

function normalizeState(saved) {
  const state = emptyState();
  const raw = saved && typeof saved === 'object' ? saved : {};
  for (const uid of Object.keys(raw.snapshots || {})) {
    if (typeof uid !== 'string' || !uid) continue;
    state.snapshots[uid] = normalizeSnapshot(raw.snapshots[uid]);
  }
  for (const uid of Object.keys(raw.removals || {})) {
    if (typeof uid !== 'string' || !uid) continue;
    state.removals[uid] = normalizeRemovals(raw.removals[uid]);
  }
  for (const uid of Object.keys(raw.pending || {})) {
    const item = raw.pending[uid];
    if (typeof uid !== 'string' || !uid || !item || typeof item !== 'object' || typeof item.source !== 'string' || !item.source) continue;
    const snapshot = normalizeSnapshot(item);
    state.pending[uid] = {
      source: item.source,
      sessions: snapshot.sessions,
      spaces: snapshot.spaces,
      removedSessions: cleanIds(item.removedSessions).slice(-MAX_REMOVAL_IDS),
      removedSpaces: cleanIds(item.removedSpaces).slice(-MAX_REMOVAL_IDS),
      at: Number.isFinite(Number(item.at)) ? Number(item.at) : 0,
    };
  }
  return state;
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function createSessionPinSync({ file, read, resolve, apply }) {
  let state = emptyState();
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.version === 2) state = normalizeState(saved);
  } catch (_) {}
  let tail = Promise.resolve();
  const serial = fn => { const task = tail.then(fn); tail = task.catch(() => {}); return task; };

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // 固定 .tmp 名在崩溃残留后会被下一次写入覆盖，两个进程并发时还会交错；
    // 用 pid + 随机后缀，失败时清掉自己的半成品。
    const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
    try {
      fs.writeFileSync(temp, JSON.stringify({ ...state, version: 2 }), { mode: 0o600 });
      renameWithRetry(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch (_) {}
      throw error;
    }
  };

  const pairMap = (pairs) => {
    const map = new Map();
    for (const pair of Array.isArray(pairs) ? pairs : []) {
      if (!pair || typeof pair.sourceId !== 'string' || typeof pair.targetId !== 'string') continue;
      if (!pair.sourceId || !pair.targetId) continue;
      map.set(pair.sourceId, pair.targetId);
    }
    return map;
  };

  async function captureLocked(uid) {
    const who = String(uid || '').trim();
    if (!who) return false;
    const raw = await read(who);
    if (!raw) return false;
    const next = normalizeSnapshot({ sessions: raw.sessions, spaces: raw.spaces, at: Date.now() });
    const prev = state.snapshots[who] || null;
    const prior = normalizeRemovals(state.removals[who]);
    if (prev) {
      const nextSessions = new Set(next.sessions);
      const nextSpaces = new Set(next.spaces);
      const removedSessions = cleanIds([
        ...prior.sessions,
        ...prev.sessions.filter(id => !nextSessions.has(id)),
      ]).filter(id => !nextSessions.has(id));
      const removedSpaces = cleanIds([
        ...prior.spaces,
        ...prev.spaces.filter(id => !nextSpaces.has(id)),
      ]).filter(id => !nextSpaces.has(id));
      state.removals[who] = {
        sessions: removedSessions.slice(-MAX_REMOVAL_IDS),
        spaces: removedSpaces.slice(-MAX_REMOVAL_IDS),
      };
    } else {
      // 第一次读取没有基线：只记录当前置顶，不把任何历史当作取消置顶。
      state.removals[who] = prior;
    }
    const mergedRemovals = normalizeRemovals(state.removals[who]);
    const changed = !prev ||
      !sameList(prev.sessions, next.sessions) ||
      !sameList(prev.spaces, next.spaces) ||
      !sameList(mergedRemovals.sessions, prior.sessions) ||
      !sameList(mergedRemovals.spaces, prior.spaces);
    state.snapshots[who] = next;
    if (changed) save();
    return true;
  }

  async function flushLocked(target) {
    const uid = String(target || '').trim();
    const intent = uid ? state.pending[uid] : null;
    if (!uid || !intent) return false;
    // 目标账号的渲染进程 / 登录态还没就绪时无法读取并写入，保留队列等下一次触发。
    const current = await read(uid);
    if (!current) return false;
    const now = normalizeSnapshot(current);
    const sessionIds = cleanIds([...(intent.sessions || []), ...(intent.removedSessions || [])]);
    const spaceIds = cleanIds([...(intent.spaces || []), ...(intent.removedSpaces || [])]);
    const mapped = (await resolve(intent.source, uid, { sessionIds, spaceIds })) || {};
    const sessionMap = pairMap(mapped.sessions);
    const spaceMap = pairMap(mapped.spaces);
    const desiredSessions = cleanIds((intent.sessions || []).map(id => sessionMap.get(id)).filter(Boolean));
    const desiredSpaces = cleanIds((intent.spaces || []).map(id => spaceMap.get(id)).filter(Boolean));
    const removedSessionTargets = cleanIds((intent.removedSessions || [])
      .map(id => sessionMap.get(id))
      .filter(id => id && !desiredSessions.includes(id)));
    const removedSpaceTargets = cleanIds((intent.removedSpaces || [])
      .map(id => spaceMap.get(id))
      .filter(id => id && !desiredSpaces.includes(id)));
    const currentSessions = new Set(now.sessions);
    const currentSpaces = new Set(now.spaces);
    const actions = {
      pinSessions: desiredSessions.filter(id => !currentSessions.has(id)),
      unpinSessions: removedSessionTargets.filter(id => currentSessions.has(id)),
      pinSpaces: desiredSpaces.filter(id => !currentSpaces.has(id)),
      unpinSpaces: removedSpaceTargets.filter(id => currentSpaces.has(id)),
    };
    if (!actions.pinSessions.length && !actions.unpinSessions.length && !actions.pinSpaces.length && !actions.unpinSpaces.length) {
      // 目标已经和期望一致：仍刷新基线，并把「源侧已取消」的目标 ID 记进目标
      // 的取消清单，保证继续切到下一个账号时取消置顶不会断链。
      state.snapshots[uid] = normalizeSnapshot({ sessions: now.sessions, spaces: now.spaces, at: Date.now() });
      const targetRemovals = normalizeRemovals(state.removals[uid]);
      state.removals[uid] = normalizeRemovals({
        sessions: cleanIds([...targetRemovals.sessions, ...removedSessionTargets]).filter(id => !currentSessions.has(id)),
        spaces: cleanIds([...targetRemovals.spaces, ...removedSpaceTargets]).filter(id => !currentSpaces.has(id)),
      });
      delete state.pending[uid];
      save();
      return false;
    }
    const ok = await apply(uid, actions);
    if (!ok) return false;
    // 写入确认后刷新目标基线：已置顶的进入基线，取消置顶的继续记入 removals，
    // 这样 A→B→C 连续切换时取消置顶也能继续传给下一个账号。
    const nextSessions = new Set(now.sessions);
    actions.unpinSessions.forEach(id => nextSessions.delete(id));
    actions.pinSessions.forEach(id => nextSessions.add(id));
    const nextSpaces = new Set(now.spaces);
    actions.unpinSpaces.forEach(id => nextSpaces.delete(id));
    actions.pinSpaces.forEach(id => nextSpaces.add(id));
    state.snapshots[uid] = normalizeSnapshot({ sessions: [...nextSessions], spaces: [...nextSpaces], at: Date.now() });
    const targetRemovals = normalizeRemovals(state.removals[uid]);
    state.removals[uid] = normalizeRemovals({
      sessions: cleanIds([...targetRemovals.sessions, ...removedSessionTargets, ...actions.unpinSessions]).filter(id => !nextSessions.has(id)),
      spaces: cleanIds([...targetRemovals.spaces, ...removedSpaceTargets, ...actions.unpinSpaces]).filter(id => !nextSpaces.has(id)),
    });
    delete state.pending[uid];
    save();
    return true;
  }

  async function syncLocked(source, target) {
    const from = String(source || '').trim();
    const to = String(target || '').trim();
    if (!from || !to || from === to) return false;
    let snap = state.snapshots[from] || null;
    const removals = normalizeRemovals(state.removals[from]);
    if (!snap) {
      const incoming = state.pending[from];
      if (!incoming) return false;
      // A→B→C 快速轮换：B 的渲染进程还没挂载时，用队列里已解析的目标 ID 当作
      // B 的置顶基线继续传给下一个账号。
      const mapped = (await resolve(incoming.source, from, {
        sessionIds: incoming.sessions || [],
        spaceIds: incoming.spaces || [],
      })) || {};
      snap = normalizeSnapshot({
        sessions: (mapped.sessions || []).map(pair => pair.targetId),
        spaces: (mapped.spaces || []).map(pair => pair.targetId),
      });
    }
    state.pending[to] = {
      source: from,
      sessions: snap.sessions.slice(),
      spaces: snap.spaces.slice(),
      removedSessions: removals.sessions.slice(),
      removedSpaces: removals.spaces.slice(),
      at: Date.now(),
    };
    save();
    return flushLocked(to);
  }

  return {
    capture: uid => serial(() => captureLocked(uid)),
    flush: uid => serial(() => flushLocked(uid)),
    sync: (source, target) => serial(() => syncLocked(source, target)),
    snapshot: uid => serial(() => {
      const snap = state.snapshots[String(uid || '').trim()];
      return snap ? { sessions: snap.sessions.slice(), spaces: snap.spaces.slice() } : null;
    }),
  };
}

// These self-contained functions run through CDP. Use the public SDK, never
// React state or storage RPCs. Compare raw UID plus login context on each step.
async function readPinsInRenderer(expected) {
  const wb = window.wb;
  if (!wb?.account?.profile || !wb?.conversations?.listPinned) return null;
  const matches = p => p && String(p.uid || '') === String(expected.uid || '') && String(p.type || '') === String(expected.type || '') && String(p.enterpriseId || '') === String(expected.enterpriseId || '');
  if (!matches(await wb.account.profile())) return null;
  const items = await wb.conversations.listPinned();
  if (!Array.isArray(items) || !matches(await wb.account.profile())) return null;
  return items.map(item => item.id).filter(id => typeof id === 'string');
}

async function applyPinsInRenderer(expected, actions) {
  const wb = window.wb, c = wb?.conversations;
  if (!wb?.account?.profile || !c?.listPinned || !c?.pin) return false;
  const matches = p => p && String(p.uid || '') === String(expected.uid || '') && String(p.type || '') === String(expected.type || '') && String(p.enterpriseId || '') === String(expected.enterpriseId || '');
  if (!matches(await wb.account.profile())) return false;
  const pin = Array.isArray(actions?.pinSessions) ? actions.pinSessions.filter(id => typeof id === 'string') : [];
  const unpin = Array.isArray(actions?.unpinSessions) ? actions.unpinSessions.filter(id => typeof id === 'string') : [];
  if (unpin.length && typeof c.unpin !== 'function') return false;
  const before = await c.listPinned();
  if (!Array.isArray(before)) return false;
  const existing = new Set(before.map(item => item.id));
  // Official pin inserts at the front. Reverse the source order once, and
  // leave existing target pins (and their relative order) untouched.
  for (const id of pin.slice().reverse()) {
    if (existing.has(id)) continue;
    if (!matches(await wb.account.profile())) return false;
    const result = await c.pin(id);
    if (result?.errorCode) return false;
    existing.add(id);
  }
  for (const id of unpin) {
    if (!existing.has(id)) continue;
    if (!matches(await wb.account.profile())) return false;
    const result = await c.unpin(id);
    if (result?.errorCode) return false;
    existing.delete(id);
  }
  if (!matches(await wb.account.profile())) return false;
  const after = await c.listPinned();
  if (!Array.isArray(after)) return false;
  const afterIds = new Set(after.map(item => item.id));
  return pin.every(id => afterIds.has(id)) && unpin.every(id => !afterIds.has(id));
}

module.exports = { createSessionPinSync, readPinsInRenderer, applyPinsInRenderer };
