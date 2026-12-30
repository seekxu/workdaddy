'use strict';
// 官方首页预热出来的空会话（没有标题、没有正文）不该出现在面板列表里：它会让
// 组头计数虚高、批量全选选中空记录。这里锁定判据本身，以及三个接入点：
// 列表读取、计数派生顺序、同步计划不新建副本。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

function loadPredicates() {
  const start = daemonSource.indexOf('const PREWARM_DRAFT_GRACE_MS');
  assert.ok(start > 0, '必须在 daemon.js 里找到预热空会话判据');
  const end = daemonSource.indexOf('\nfunction sqliteRun(', start);
  assert.ok(end > start, '判据片段必须以 sqliteRun 为右边界');
  const snippet = daemonSource.slice(start, end);
  return new Function(snippet + '\nreturn { hasPrewarmTag, isPrewarmPlaceholderRow, isPrewarmedEmptyDraft, PREWARM_DRAFT_GRACE_MS };')();
}

const NOW = Date.UTC(2026, 11, 14, 0, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const prewarm = JSON.stringify({ conversationTags: { wbHomeTaskPrewarm: '1' } });

test('预热空会话判据：只在四重条件同时成立时隐藏', () => {
  const { isPrewarmedEmptyDraft } = loadPredicates();
  const base = { title: '', custom_title: '', session_settings: prewarm, last_activity_at: NOW - 3 * DAY };
  assert.equal(isPrewarmedEmptyDraft(base, 0, NOW), true, '空标题 + 0 字节 + 标签 + 已过宽限期 = 空记录');
  // 下面每一条都必须保留：宁可多显示一条空记录，也不能把真会话藏起来。
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { last_activity_at: NOW - 5 * 60 * 1000 }), 0, NOW), false,
    '刚建出来、可能正在打字的会话不能被藏掉');
  assert.equal(isPrewarmedEmptyDraft(base, 1234, NOW), false, '有正文体积就不是空记录');
  assert.equal(isPrewarmedEmptyDraft(base, null, NOW), false, '体积读不出来时失败放开');
  assert.equal(isPrewarmedEmptyDraft(base, undefined, NOW), false, '体积缺失时失败放开');
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { title: '帮我总结这个文件' }), 0, NOW), false,
    '有标题就是真会话');
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { custom_title: '自定义名' }), 0, NOW), false,
    '用户改过标题就是真会话');
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { session_settings: '{}' }), 0, NOW), false,
    '没有预热标签的空会话不归本判据管');
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { session_settings: 'not json' }), 0, NOW), false,
    '标签解析失败时保留');
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { last_activity_at: NOW + DAY }), 0, NOW), false,
    '时间戳在未来（时钟偏差）时保留');
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { last_activity_at: undefined, updated_at: undefined, created_at: undefined }), 0, NOW), false,
    '没有任何时间戳时保留');
  // 数据库里的 session_settings 是字符串列，对象形态只可能来自测试或未来的列类型。
  assert.equal(isPrewarmedEmptyDraft(Object.assign({}, base, { session_settings: JSON.parse(prewarm) }), 0, NOW), true,
    '对象形态的标签同样认得');
});

test('同步计划只跳过没有 lineage 且确认空的占位会话', () => {
  const { isPrewarmPlaceholderRow, isPrewarmedEmptyDraft } = loadPredicates();
  const row = { title: '', custom_title: '', session_settings: prewarm, last_activity_at: NOW - 3 * DAY };
  assert.equal(isPrewarmPlaceholderRow(row), true, '候选判定只认标签与空标题');
  assert.equal(isPrewarmPlaceholderRow({ title: '有标题', session_settings: prewarm }), false);
  assert.equal(isPrewarmedEmptyDraft(row, 0, NOW), true, '确认 0 字节才跳过');
  assert.equal(isPrewarmedEmptyDraft(row, 1234, NOW), false, '已有正文的预热会话必须保留');
  assert.equal(isPrewarmedEmptyDraft(row, null, NOW), false, '体积未知时失败放开');

  const sizeIndex = daemonSource.indexOf('const prewarmIds = rows.filter((row) => {');
  const readIndex = daemonSource.indexOf('const prewarmSizes = prewarmIds.length ? await readSessionSizesCached(prewarmIds, {})', sizeIndex);
  const start = daemonSource.indexOf('const selectedRows = rows.filter((row) => {', readIndex);
  assert.ok(sizeIndex > 0 && readIndex > sizeIndex && start > readIndex, '计划必须先读疑似占位会话体积再过滤');
  const body = daemonSource.slice(start, start + 1200);
  const requested = body.indexOf('if (requested.has(String(row.id || \'\'))) return true;');
  const lineage = body.indexOf('const knownLineageId = rules.allLineages');
  const guard = body.indexOf('if (!knownLineageId && isPrewarmedEmptyDraft(row, prewarmSizes.get(String(row.id || \'\')))) return false;');
  const selected = body.indexOf('if (!isAutoCopySessionSelected(rules, row)) return false;');
  assert.ok(requested > 0 && lineage > requested && guard > lineage && selected > guard,
    '手点同步优先放行，再看 lineage，再看确认空的占位会话，最后才走常规名单判定');
  // 计划查询要能读到标签列，否则候选判据形同虚设。
  assert.match(daemonSource, /const planSettingsColumn = \(await sessionHasColumn\('session_settings'\)\) \? ', session_settings' : '';/,
    '老库缺列时必须跳过该列，否则整条计划查询报错');
});

test('列表在体积算完后剔除占位会话，计数与总大小同源', () => {
  const sizeIndex = daemonSource.indexOf('const sizes = await readSessionSizesCached(');
  const assignIndex = daemonSource.indexOf('allSessions.forEach(row => { row.totalBytes = sizes.get(String(row.id)); });');
  const dropIndex = daemonSource.indexOf('if (isPrewarmedEmptyDraft(allSessions[index], allSessions[index].totalBytes))');
  const sessionsIndex = daemonSource.indexOf('const sessions = rangeMs ? allSessions.filter', dropIndex);
  const spaceCountIndex = daemonSource.indexOf('const spaceSessionCount = Object.create(null);');
  assert.ok(sizeIndex > 0 && assignIndex > sizeIndex, '体积必须在剔除之前算出来');
  assert.ok(dropIndex > assignIndex, '判据要拿得到 totalBytes');
  assert.ok(sessionsIndex > dropIndex, '列表必须在剔除之后重建，否则条数与计数不一致');
  assert.ok(spaceCountIndex > dropIndex, '空间会话数必须基于剔除后的列表');
  // 老库缺 session_settings 时不能把整条查询打死。
  assert.match(daemonSource, /sessionHasColumn\('session_settings'\)\]\)\.then\(\(\[hasSpaceColumn, spaceIndex, hasSettingsColumn\]\)/, '列探测要参与 SELECT 拼接');
  assert.match(daemonSource, /\(hasSettingsColumn \? ", session_settings" : ""\) \+/, '有列才查标签');
});
