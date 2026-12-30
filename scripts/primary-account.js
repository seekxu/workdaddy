'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Profile-local preference, separate from the account backup format.
// 设置导入可能先于账号登录到达：账号不存在时允许写入 pending 标记，账号出现后 get() 自动转正。
function createPrimaryAccountStore(dataDir, accountExists) {
  const file = path.join(dataDir, 'primary-account.json');
  function write(uid, pending) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    const payload = pending ? { uid, pending: true } : { uid };
    fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return uid;
  }
  function set(uid, options) {
    if (typeof uid !== 'string' || (uid && !/^[A-Za-z0-9_-]{1,128}$/.test(uid))) throw new Error('账号 uid 无效');
    if (uid && !accountExists(uid)) {
      if (options && options.allowPending === true) return write(uid, true);
      throw new Error('账号备份不存在');
    }
    return write(uid, false);
  }
  function get() {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return ''; }
    const uid = parsed && parsed.uid;
    const pending = !!(parsed && parsed.pending === true);
    if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return '';
    if (accountExists(uid)) {
      if (pending) { try { write(uid, false); } catch (_) {} }
      return uid;
    }
    if (pending) return '';
    set('');
    return '';
  }
  return { get, set };
}
module.exports = { createPrimaryAccountStore };
