'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ops = require('../../session-ops.js');

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-ops-mask-' + label + '-'));
}

function readScript(name) {
  return fs.readFileSync(path.join(__dirname, '..', '..', name), 'utf8').replace(/\r\n/g, '\n');
}

// 借一份 createOperation 自己写出的合法日志（版本/字段与生产一致），只换 id。
function borrowJournal(dir, id) {
  const seed = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  seed.beginApply();
  seed.recordRows('sessions', [{ id: 's1' }]);
  const file = path.join(ops.opsDir(dir), 'op-' + seed.id + '.json');
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  journal.id = id;
  return journal;
}

test('isCommitted：提交前为假，提交后为真', () => {
  const dir = tempDir('committed');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  assert.equal(typeof op.isCommitted, 'function');
  assert.equal(op.isCommitted(), false);
  op.beginApply();
  assert.equal(op.isCommitted(), false, '进入 APPLYING 还不算提交');
  op.commit();
  assert.equal(op.isCommitted(), true);
  // 提交后回滚是拒绝型的（返回 rejected promise），调用方必须靠 isCommitted 提前跳过。
  return op.rollback({}).then(
    () => { throw new Error('unreachable'); },
    (error) => assert.match(String(error.message), /操作已结束/)
  );
});

test('回滚失败落恢复锁：原因可读，不出现 undefined / reading-error', async () => {
  const dir = tempDir('guard');
  const journal = borrowJournal(dir, 'journal-without-failure-item');
  const result = await ops.rollbackJournal(dir, journal, {
    deleteRows: async () => { throw new Error('数据库被官方客户端占用'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(String(result.failures[0].error), /占用/);
  const lock = ops.readRecovery(dir);
  assert.ok(lock, '失败要落恢复锁');
  assert.match(lock.error, /回滚未完成/);
  assert.match(lock.error, /占用/, '恢复锁要保留真正的失败原因');
  assert.doesNotMatch(String(lock.error), /undefined/, '恢复锁里不能出现 undefined');
  assert.doesNotMatch(String(lock.error), /reading 'error'/, '回滚阶段不能再抛 reading-error 型异常');
});

test('删除会话事务：提交后收尾失败只记录，不再回滚顶掉原始错误', () => {
  const daemon = readScript('daemon.js');
  const start2 = daemon.indexOf('async function deleteSessionCopiesTransactional');
  const end2 = daemon.indexOf('async function deleteSessionCopies(');
  assert.ok(start2 > 0 && end2 > start2, '要能定位到删除事务函数');
  const catchBlock = daemon.slice(start2, end2);
  // 行为契约而非写法匹配：提交判断必须出现在回滚调用之前，
  // 否则一个已关闭的 op 会先抛「操作已结束」。
  const committedAt = catchBlock.search(/isCommitted\s*\(\s*\)/);
  const rollbackAt = catchBlock.search(/op\.rollback\s*\(/);
  assert.ok(committedAt >= 0, '提交状态必须先判断');
  assert.ok(rollbackAt < 0 || committedAt < rollbackAt, '提交判断必须在回滚之前');
  assert.match(catchBlock, /提交后收尾失败/, '提交后失败要单独记一条日志');
});

test('回滚自身失败：记一条独立日志，并把摘要追加到原始错误末尾', () => {
  const daemon = readScript('daemon.js');
  const start2 = daemon.indexOf('async function deleteSessionCopiesTransactional');
  const end2 = daemon.indexOf('async function deleteSessionCopies(');
  const catchBlock = daemon.slice(start2, end2);
  assert.match(catchBlock, /回滚自身失败/, '回滚失败必须显式记日志，不能只挂在属性上');
  // 原始错误要留在最前面：追加而不是重写 message。
  assert.match(catchBlock, /error\.message\s*=\s*String\(error\.message[^)]*\)\s*\+/);
  // 赋值前先确认 error 是对象，避免抛非 Error 时二次报错。
  assert.match(catchBlock, /error\s*&&\s*typeof error\s*===\s*'object'/);
  // 包装过的 Error 改 .message 会抛，必须包好；原始错误仍要留在最前面。
  assert.match(catchBlock, /try\s*{[^}]*error\.message/, '改 message 要防只读/包装对象');
});

