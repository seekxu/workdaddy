'use strict';

// 共享池跨 lineage 逻辑去重：同空间同标题同定时任务且创建时间相近的副本合并，
// 分叉副本、第一层锚点、多 lineage detach 与冲突保留。
const assert = require('node:assert/strict');
const test = require('node:test');
const {
  LOGICAL_CLUSTER_WINDOW_MS, planSharedPoolDedupe, sessionAutomationIdOf, sessionTitleOf, sharedPoolFingerprintTargets,
} = require('../../shared-session-pool.js');

const memberIds = (items) => items.map((item) => item.id).sort();

function logicalRow(id, options = {}) {
  return {
    id, user_id: options.uid || 'user-1', updated_at: options.updatedAt || 100, created_at: options.createdAt || 0,
    deleted_at: null, space_id: options.spaceId === undefined ? 'space-1' : options.spaceId,
    title: options.title === undefined ? '希音违规预警定时巡查' : options.title,
    custom_title: options.customTitle || null, session_settings: options.sessionSettings || null,
  };
}
function logicalPlan(rows, fingerprints, extra = {}) {
  return planSharedPoolDedupe(Object.assign({
    config: { sessions: {} }, rows, messageIds: new Set(rows.map((row) => row.id)),
    sizeById: new Map(rows.map((row) => [row.id, 10])), messageFingerprintById: new Map(fingerprints), currentUid: 'user-1',
  }, extra));
}

test('共享池跨 lineage：同空间同标题同任务且时间相近才合并，冲突与不完整记录保留', () => {
  const merged = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000, updatedAt: 300 }), logicalRow('copy-b', { createdAt: 1000, updatedAt: 200 }),
    logicalRow('copy-c', { createdAt: 30000, updatedAt: 100 }),
  ], [['copy-a', 'same'], ['copy-b', 'same'], ['copy-c', 'same']]);
  assert.deepEqual(memberIds(merged.keep), ['copy-a']);
  assert.deepEqual(memberIds(merged.remove), ['copy-b', 'copy-c']);

  const split = logicalPlan([logicalRow('run-1', { createdAt: 1000 }), logicalRow('run-2', { createdAt: 1000 + LOGICAL_CLUSTER_WINDOW_MS + 1 })],
    [['run-1', 'same'], ['run-2', 'same']]);
  assert.deepEqual(split.remove, []);

  const different = logicalPlan([logicalRow('copy-a', { createdAt: 1000 }), logicalRow('copy-b', { createdAt: 1000 })],
    [['copy-a', 'fp-1'], ['copy-b', 'fp-2']]);
  assert.deepEqual(different.remove, []);
  assert.equal(different.conflicts[0].reason, 'different-message-content');
  assert.deepEqual([different.branches, different.detach], [[], []]);
  const missing = logicalPlan([logicalRow('copy-a', { createdAt: 1000 }), logicalRow('copy-b', { createdAt: 1000 })], [['copy-a', 'fp-1']]);
  assert.equal(missing.conflicts[0].reason, 'missing-message-fingerprint');

  const unmergeable = [
    [logicalRow('copy-a', { createdAt: 1000, spaceId: 'space-1' }), logicalRow('copy-b', { createdAt: 1000, spaceId: 'space-2' })],
    [logicalRow('copy-a', { createdAt: 1000, sessionSettings: { conversationTags: { automationId: 'auto-1' } } }),
      logicalRow('copy-b', { createdAt: 1000, sessionSettings: { conversationTags: { automationId: 'auto-2' } } })],
    [logicalRow('copy-a', { createdAt: 1000, title: '' }), logicalRow('copy-b', { createdAt: 1000, title: '' })],
    [logicalRow('copy-a', { createdAt: 1000, spaceId: '' }), logicalRow('copy-b', { createdAt: 1000, spaceId: '' })],
    [logicalRow('copy-a', { createdAt: 0 }), logicalRow('copy-b', { createdAt: 0 })],
  ];
  for (const rows of unmergeable) assert.deepEqual(logicalPlan(rows, rows.map((row) => [row.id, 'same'])).remove, []);

  const chained = [0, 50, 100, 150].map((seconds, index) => logicalRow('step-' + index, {
    createdAt: 1000 + seconds * 1000, updatedAt: 400 - index * 100,
  }));
  const chainedPlan = logicalPlan(chained, chained.map((row) => [row.id, 'same']));
  assert.deepEqual(memberIds(chainedPlan.keep), ['step-0', 'step-2']);
  assert.deepEqual(memberIds(chainedPlan.remove), ['step-1', 'step-3']);

  const oldRows = ['copy-a', 'copy-b'].map((id) => Object.assign(logicalRow(id, { createdAt: 1000 }), {
    space_id: undefined, session_settings: undefined,
  }));
  assert.deepEqual(logicalPlan(oldRows, [['copy-a', 'same'], ['copy-b', 'same']]).remove, []);
  assert.deepEqual(sharedPoolFingerprintTargets({ sessions: {} }, oldRows).candidateIds, []);
});

test('共享池分叉、锚点与多 lineage detach 行为正确', () => {
  const lineageConfig = { sessions: { lineage1: { members: [
    { id: 'session-a', uid: 'user-1' }, { id: 'session-b', uid: 'user-1', branchCopy: true },
  ] } } };
  const sameRows = [logicalRow('session-a', { createdAt: 1000, updatedAt: 300 }), logicalRow('session-b', { createdAt: 1000, updatedAt: 100 })];
  assert.deepEqual(memberIds(logicalPlan(sameRows, [['session-a', 'same'], ['session-b', 'same']], { config: lineageConfig }).remove), ['session-b']);
  const fork = logicalPlan(sameRows, [['session-a', 'same'], ['session-b', 'fork']], { config: lineageConfig });
  assert.deepEqual(fork.remove, []);
  assert.deepEqual(memberIds(fork.branches), ['session-b']);
  assert.deepEqual(memberIds(fork.detach), ['session-b']);
  assert.deepEqual(logicalPlan([
    logicalRow('origin', { createdAt: 1000 }), logicalRow('fork', { createdAt: 1000 + 60 * 60 * 1000 }),
  ], [['origin', 'same'], ['fork', 'same']], { config: lineageConfig }).remove, []);

  const anchorConfig = { sessions: {
    lineage1: { members: [{ id: 'session-a', uid: 'user-1' }, { id: 'session-b', uid: 'user-1' }] },
    lineage2: { members: [{ id: 'session-d', uid: 'user-2' }] },
  } };
  const anchorRows = [
    logicalRow('session-a', { createdAt: 1000, updatedAt: 300 }),
    logicalRow('session-b', { createdAt: 1000, updatedAt: 100 }),
    logicalRow('session-d', { createdAt: 1000, updatedAt: 400, uid: 'user-2' }),
  ];
  const anchored = logicalPlan(anchorRows, [['session-a', 'same'], ['session-b', 'same'], ['session-d', 'same']], { config: anchorConfig });
  assert.deepEqual(memberIds(anchored.keep), ['session-a']);
  assert.deepEqual(memberIds(anchored.remove), ['session-b', 'session-d']);
  assert.deepEqual(anchored.detach.filter((item) => item.id === 'session-d').map((item) => item.lineageId), ['lineage2']);
  const mismatch = logicalPlan(anchorRows, [['session-a', 'same'], ['session-b', 'same'], ['session-d', 'fork']], { config: anchorConfig });
  assert.deepEqual(memberIds(mismatch.keep), ['session-a']);
  assert.deepEqual(memberIds(mismatch.remove), ['session-b']);

  const sharedMembers = [{ id: 'shared-a', uid: 'user-1' }, { id: 'shared-b', uid: 'user-1' }];
  const multi = logicalPlan([
    logicalRow('shared-a', { createdAt: 1000, updatedAt: 300 }), logicalRow('shared-b', { createdAt: 1000, updatedAt: 100 }),
  ], [['shared-a', 'same'], ['shared-b', 'same']], { config: { sessions: { lineage1: { members: sharedMembers }, lineage2: { members: sharedMembers } } } });
  assert.deepEqual(multi.detach.filter((item) => item.id === 'shared-b').map((item) => item.lineageId).sort(), ['lineage1', 'lineage2']);

  assert.equal(sessionTitleOf({ custom_title: '自定义', title: '原标题' }), '自定义');
  assert.equal(sessionTitleOf({ custom_title: '', title: '原标题' }), '原标题');
  assert.equal(sessionAutomationIdOf({ session_settings: { conversationTags: { automationId: 'auto-1' } } }), 'auto-1');
  assert.equal(sessionAutomationIdOf({ session_settings: '{"conversationTags":{"automationId":"auto-2"}}' }), 'auto-2');
  assert.equal(sessionAutomationIdOf({ session_settings: 'not json' }), '');

  const copies = [logicalRow('copy-a', { createdAt: 1000 }), logicalRow('copy-b', { createdAt: 1000 })];
  assert.deepEqual(sharedPoolFingerprintTargets({ sessions: {} }, copies).candidateIds.slice().sort(), ['copy-a', 'copy-b']);
});
