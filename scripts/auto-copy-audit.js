'use strict';

// Pure consistency audit for the multi-account auto-copy metadata. This module
// intentionally has no fs/database access so the rules can be unit-tested and
// reused from both the daemon and future maintenance tooling.
//
// config: { sessions, copies, sessionIndex }
//   sessions — lineageId -> { enabled, members: [{ uid, id }] }
//   copies   — JSON key [lineageId, targetUid] -> { targetId, ... }
// rows: [{ id, user_id, title, custom_title, updated_at, deleted_at }]
const MAX_ITEMS = 200;

function text(value) {
  return value == null ? '' : String(value).trim();
}

// 会话行有三种状态，面板必须分开处理：live 仍可合并；deleted 是官方软删，
// 可恢复且不算重复；missing 是硬删后的残留，只该被清理，不该被当成副本。
function rowState(row) {
  if (!row) return 'missing';
  const deletedAt = row.deleted_at;
  if (deletedAt == null || deletedAt === '' || deletedAt === 0 || deletedAt === '0') return 'live';
  return 'deleted';
}

function lineageMembers(lineage) {
  return lineage && Array.isArray(lineage.members) ? lineage.members : [];
}

function parseMappingKey(key) {
  try {
    const parts = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 2) return null;
    const lineageId = text(parts[0]);
    const targetUid = text(parts[1]);
    if (!lineageId || !targetUid) return null;
    return { lineageId, targetUid };
  } catch (_) {
    return null;
  }
}

function auditAutoCopyConfig(config, rows) {
  const sessions = config && config.sessions && typeof config.sessions === 'object' ? config.sessions : {};
  const copies = config && config.copies && typeof config.copies === 'object' ? config.copies : {};
  const rowList = Array.isArray(rows) ? rows : [];

  const rowById = new Map();
  for (const row of rowList) {
    const id = text(row && row.id);
    if (id) rowById.set(id, row);
  }

  let memberCount = 0;
  let duplicateMemberCount = 0;
  let missingTargetCount = 0;
  let deletedTargetCount = 0;
  let inconsistentMappingCount = 0;
  let softDeletedMemberCount = 0;
  let staleMemberCount = 0;
  const duplicateMembers = [];
  const missingTargets = [];
  const staleMembers = [];
  const inconsistentMappings = [];

  for (const lineageId of Object.keys(sessions)) {
    const members = lineageMembers(sessions[lineageId]);
    memberCount += members.length;
    const byUid = new Map();
    for (const member of members) {
      const uid = text(member && member.uid);
      const id = text(member && member.id);
      if (!uid || !id) continue;
      const state = rowState(rowById.get(id));
      if (state === 'missing') {
        staleMemberCount++;
        if (staleMembers.length < MAX_ITEMS) staleMembers.push({ lineageId, uid, id });
        continue;
      }
      // 软删成员可恢复，但不是「同一账号下的第二份活副本」，不能算重复组；
      // 把软删副本并列成重复会让去重后的池永远显示还剩重复。
      if (state === 'deleted') { softDeletedMemberCount++; continue; }
      if (!byUid.has(uid)) byUid.set(uid, []);
      byUid.get(uid).push({ member, state });
    }
    for (const [uid, group] of byUid) {
      if (group.length < 2) continue;
      duplicateMemberCount++;
      if (duplicateMembers.length >= MAX_ITEMS) continue;
      duplicateMembers.push({
        lineageId,
        uid,
        ids: group.map((entry) => text(entry.member.id)),
        members: group.map((entry) => {
          const id = text(entry.member.id);
          const row = rowById.get(id);
          return {
            id,
            title: row ? text(row.title) : '',
            customTitle: row ? text(row.custom_title) : '',
            updatedAt: row ? row.updated_at : '',
            exists: entry.state === 'live',
            state: entry.state,
          };
        }),
      });
    }
  }

  for (const key of Object.keys(copies)) {
    const mapping = copies[key];
    if (!mapping || typeof mapping !== 'object') continue;
    const targetId = text(mapping.targetId);
    if (!targetId) continue;
    const parsed = parseMappingKey(key);
    if (!parsed) continue;
    const { lineageId, targetUid } = parsed;
    const state = rowState(rowById.get(targetId));
    if (state === 'missing') {
      missingTargetCount++;
      if (missingTargets.length < MAX_ITEMS) missingTargets.push({ lineageId, targetUid, targetId });
      continue;
    }
    // 软删目标仍在会话表里，能在回收站恢复；这类映射不能报成「目标不存在」，
    // 也不该被当成失效记录清掉。
    if (state === 'deleted') { deletedTargetCount++; continue; }
    const members = lineageMembers(sessions[lineageId]);
    const isMember = members.some((member) => text(member && member.uid) === targetUid && text(member && member.id) === targetId);
    if (!isMember) {
      inconsistentMappingCount++;
      if (inconsistentMappings.length < MAX_ITEMS) {
        inconsistentMappings.push({ lineageId, targetUid, targetId, reason: 'mapping-target-not-member' });
      }
    }
  }

  return {
    counts: {
      lineages: Object.keys(sessions).length,
      members: memberCount,
      duplicateMembers: duplicateMemberCount,
      missingTargets: missingTargetCount,
      deletedTargets: deletedTargetCount,
      inconsistentMappings: inconsistentMappingCount,
      softDeletedMembers: softDeletedMemberCount,
      staleMembers: staleMemberCount,
    },
    duplicateMembers,
    missingTargets,
    staleMembers,
    inconsistentMappings,
  };
}

// Pure validation shared by the duplicate-merge API. Keeping it here lets the
// rule be unit-tested without opening the SQLite database or the HTTP layer.
function validateDuplicateMergeMembers(lineage, uid, keepId, removeId) {
  if (!lineage || typeof lineage !== 'object') {
    return { ok: false, status: 404, error: '会话组不存在' };
  }
  const memberUid = text(uid);
  const keep = text(keepId);
  const remove = text(removeId);
  if (!memberUid || !keep || !remove) {
    return { ok: false, status: 400, error: '缺少合并参数' };
  }
  if (keep === remove) {
    return { ok: false, status: 400, error: '保留与移除的会话不能相同' };
  }
  const members = lineageMembers(lineage);
  const isMember = (id) => members.some((member) => member
    && String(member.uid || '') === memberUid && String(member.id || '') === id);
  if (!isMember(keep) || !isMember(remove)) {
    return { ok: false, status: 400, error: '保留与移除的会话都必须是该会话组中同一账号的成员' };
  }
  return { ok: true };
}

module.exports = { auditAutoCopyConfig, validateDuplicateMergeMembers };
