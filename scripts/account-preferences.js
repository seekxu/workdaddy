'use strict';

// 账号展示顺序、备注与设置导入暂存。
// 由 lib.js 注入元数据读写依赖，避免与认证/备份核心形成循环引用。
function createAccountPreferences(deps) {
  const { fs, readMeta, writeMeta, listAccounts, backupPath } = deps;
  const RESERVED_ACCOUNT_UIDS = new Set(['__proto__', 'prototype', 'constructor']);
  const PENDING_NOTES_LIMIT = 2000;
  function validAccountUid(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !RESERVED_ACCOUNT_UIDS.has(value);
  }
  function pendingNotesOf(meta) {
    if (!meta.pendingAccountNotes || typeof meta.pendingAccountNotes !== 'object' || Array.isArray(meta.pendingAccountNotes)) return null;
    return meta.pendingAccountNotes;
  }
  function dropPendingNote(meta, uid) {
    const pending = pendingNotesOf(meta);
    if (!pending || !Object.prototype.hasOwnProperty.call(pending, uid)) return false;
    delete pending[uid];
    if (!Object.keys(pending).length) delete meta.pendingAccountNotes;
    return true;
  }
  /** 账号出现时结算暂存的备注与排序：只在该账号还没有备注时套用备注；
   *  排序按暂存顺序把已出现账号排在前面，其余账号保持原 sort 顺序。 */
  function settlePendingAccountSettings(meta, uid, accountExists) {
    const pending = pendingNotesOf(meta);
    if (pending && Object.prototype.hasOwnProperty.call(pending, uid)) {
      const entry = pending[uid];
      delete pending[uid];
      if (!Object.keys(pending).length) delete meta.pendingAccountNotes;
      const note = entry && typeof entry === 'object' && typeof entry.note === 'string' ? entry.note.slice(0, 2000) : '';
      const record = meta.accounts[uid] || {};
      if (note && !(typeof record.note === 'string' && record.note.trim())) {
        meta.accounts[uid] = Object.assign({}, record, { uid, note });
      }
    }
    const order = meta.pendingAccountOrder;
    if (!order || !['expiry', 'fixed'].includes(order.mode) || !Array.isArray(order.uids) || !order.uids.includes(uid)) return;
    const remaining = order.uids.filter(validAccountUid);
    const present = remaining.filter((id) => accountExists(id));
    if (!present.length) return;
    const presentSet = new Set(present);
    const rest = Object.keys(meta.accounts)
      .filter((id) => validAccountUid(id) && !presentSet.has(id) && accountExists(id))
      .sort((left, right) => {
        const a = Number(meta.accounts[left] && meta.accounts[left].sort) || 0;
        const b = Number(meta.accounts[right] && meta.accounts[right].sort) || 0;
        const av = a > 0 ? a : Number.MAX_SAFE_INTEGER;
        const bv = b > 0 ? b : Number.MAX_SAFE_INTEGER;
        return av === bv ? 0 : av - bv;
      });
    for (const record of Object.values(meta.accounts)) {
      if (record && typeof record === 'object') delete record.sort;
    }
    let sort = 0;
    for (const id of present.concat(rest)) {
      meta.accounts[id] = Object.assign({}, meta.accounts[id], { sort: ++sort });
    }
    meta.accountOrderMode = order.mode;
    const left = remaining.filter((id) => !presentSet.has(id));
    if (left.length) order.uids = left; else delete meta.pendingAccountOrder;
  }

  /** 账号展示顺序保存在 profile 元数据中，不改写登录备份格式。0 表示未排序，排在末尾。 */
  function getAccountOrder(dataDir) {
    return { mode: readMeta(dataDir).accountOrderMode === 'fixed' ? 'fixed' : 'expiry' };
  }

  function setAccountOrder(dataDir, value) {
    if (!value || !['expiry', 'fixed'].includes(value.mode) || !Array.isArray(value.uids) ||
        value.uids.length > 10000 || value.uids.some(uid => typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) || ['__proto__', 'prototype', 'constructor'].includes(uid)) ||
        new Set(value.uids).size !== value.uids.length) throw new Error('无效的账号排序设置');
    const current = new Set(listAccounts(dataDir).map(account => account.uid));
    const meta = readMeta(dataDir);
    for (const account of Object.values(meta.accounts)) {
      if (account && typeof account === 'object') delete account.sort;
    }
    let sort = 0;
    for (const uid of value.uids) {
      if (!current.has(uid)) continue; // 弹窗打开后删除的账号不能复活。
      meta.accounts[uid] = Object.assign({}, meta.accounts[uid], { sort: ++sort });
    }
    meta.accountOrderMode = value.mode;
    delete meta.pendingAccountOrder; // 用户显式调整排序优先于导入暂存的顺序。
    writeMeta(dataDir, meta);
    return getAccountOrder(dataDir);
  }

  /** 设置导入的账号排序：现有账号按导出顺序排在前面、其余现有账号保持原顺序；
   *  本机还没有的账号存入 pendingAccountOrder，等账号出现时自动落位。 */
  function applyImportedAccountOrder(dataDir, order) {
    if (!order || typeof order !== 'object' || !['expiry', 'fixed'].includes(order.mode) || !Array.isArray(order.uids)) {
      return { applied: false, pending: 0 };
    }
    const clean = [];
    const seen = new Set();
    for (const raw of order.uids.slice(0, 10000)) {
      const uid = typeof raw === 'string' ? raw.trim() : '';
      if (!validAccountUid(uid) || seen.has(uid)) continue;
      seen.add(uid);
      clean.push(uid);
    }
    const accounts = listAccounts(dataDir);
    const existing = new Set(accounts.map((account) => String(account.uid)));
    const present = clean.filter((uid) => existing.has(uid));
    const missing = clean.filter((uid) => !existing.has(uid));
    const presentSet = new Set(present);
    const rest = accounts
      .filter((account) => !presentSet.has(account.uid))
      .slice()
      .sort((a, b) => {
        const av = Number(a.sort) > 0 ? Number(a.sort) : Number.MAX_SAFE_INTEGER;
        const bv = Number(b.sort) > 0 ? Number(b.sort) : Number.MAX_SAFE_INTEGER;
        return av === bv ? 0 : av - bv;
      })
      .map((account) => String(account.uid));
    const result = setAccountOrder(dataDir, { mode: order.mode, uids: present.concat(rest) });
    if (missing.length) {
      const meta = readMeta(dataDir);
      meta.pendingAccountOrder = { mode: order.mode, uids: missing, at: Date.now() };
      writeMeta(dataDir, meta);
    }
    return { applied: true, mode: result.mode, pending: missing.length };
  }

  /** 备注仅写入当前 profile 的元数据，保留认证备份和其他账号设置。 */
  function setAccountNote(dataDir, value) {
    if (!value || !validAccountUid(value.uid)) throw new Error('无效的账号');
    if (typeof value.note !== 'string' || value.note.length > 2000) throw new Error('备注不能超过 2000 个字符');
    if (!fs.existsSync(backupPath(dataDir, value.uid))) throw new Error('账号不存在或已删除');
    const meta = readMeta(dataDir);
    meta.accounts[value.uid] = Object.assign({}, meta.accounts[value.uid], { note: value.note });
    dropPendingNote(meta, value.uid); // 用户手工保存备注优先于导入暂存。
    writeMeta(dataDir, meta);
    return { uid: value.uid, note: value.note };
  }

  /** 校验并裁剪前端提交的通用偏好，只接受白名单字段，避免任意本地键写入导出文件。 */
  function normalizeSyncPreferences(input) {
    const out = {};
    if (!input || typeof input !== 'object') return out;
    if (input.language === 'zh' || input.language === 'en') out.language = input.language;
    for (const key of ['accountMask', 'accountNoteHover', 'growthPlanHover', 'creditDetailHover', 'tokenDetailHover']) {
      if (typeof input[key] === 'boolean') out[key] = input[key];
    }
    return out;
  }

  /** 备注合并：把设置导出里的账号备注合并到本机已有账号，不碰任何登录凭据；
   *  本机没有的账号把备注按 uid 暂存到 meta.pendingAccountNotes，等账号登录或迁入后自动套用。
   *  options.keepLocal 保留本机已有备注，options.dryRun 只计算变更明细不落盘。 */
  function applyAccountNotes(dataDir, notes, options) {
    const keepLocal = !!(options && options.keepLocal === true);
    const dryRun = !!(options && options.dryRun === true);
    const list = Array.isArray(notes) ? notes : [];
    const accounts = listAccounts(dataDir);
    const existing = new Set(accounts.map((account) => String(account.uid)));
    const accountByUid = new Map(accounts.map((account) => [String(account.uid), account]));
    const meta = readMeta(dataDir);
    const applied = [];
    const kept = [];
    const details = [];
    const seen = new Set();
    const pendingSeen = new Set();
    let skipped = 0;
    let pending = 0;
    let dirty = false;
    const now = Date.now();
    for (const item of list) {
      const uid = String(item && item.uid || '').trim();
      if (!validAccountUid(uid)) continue;
      if (!existing.has(uid)) {
        skipped += 1;
        const note = typeof item.note === 'string' ? item.note.slice(0, 2000) : '';
        let map = pendingNotesOf(meta);
        if (!note) {
          // 最新导出里该账号没有备注：清掉旧暂存，避免过时备注以后突然冒出来。
          if (map && Object.prototype.hasOwnProperty.call(map, uid)) {
            delete map[uid];
            if (!Object.keys(map).length) delete meta.pendingAccountNotes;
            dirty = true;
          }
          details.push({ uid, action: 'skipped', before: '', after: '' });
          continue;
        }
        if (!map) {
          meta.pendingAccountNotes = {};
          map = meta.pendingAccountNotes;
          dirty = true;
        }
        const hasEntry = Object.prototype.hasOwnProperty.call(map, uid);
        if (!hasEntry && Object.keys(map).length >= PENDING_NOTES_LIMIT) {
          details.push({ uid, action: 'skipped', before: '', after: note });
          continue;
        }
        map[uid] = { note, at: now };
        dirty = true;
        if (!pendingSeen.has(uid)) { pendingSeen.add(uid); pending += 1; }
        details.push({ uid, action: 'pending', before: '', after: note });
        continue;
      }
      const prev = meta.accounts[uid] || {};
      const account = accountByUid.get(uid) || {};
      const prevNote = typeof prev.note === 'string' ? prev.note : '';
      const note = typeof item.note === 'string' ? item.note.slice(0, 2000) : prevNote;
      const base = {
        uid,
        nickname: typeof account.nickname === 'string' ? account.nickname : '',
        phone: typeof account.phone === 'string' ? account.phone : '',
        before: prevNote,
        after: note,
      };
      if (keepLocal && prevNote.trim() && note !== prevNote) {
        kept.push(uid);
        details.push({ ...base, action: 'keep' });
        if (!dryRun && dropPendingNote(meta, uid)) dirty = true;
        continue;
      }
      const action = prevNote === note ? 'unchanged' : (prevNote.trim() ? 'overwrite' : 'create');
      details.push({ ...base, action });
      if (!dryRun) {
        meta.accounts[uid] = Object.assign({}, prev, { uid, note });
        if (dropPendingNote(meta, uid)) dirty = true;
        dirty = true;
      }
      if (!seen.has(uid)) { seen.add(uid); applied.push(uid); }
    }
    if (!dryRun && (dirty || applied.length)) writeMeta(dataDir, meta);
    return { applied, skipped, pending, kept, details };
  }
  return {
    validAccountUid, pendingNotesOf, dropPendingNote, settlePendingAccountSettings,
    getAccountOrder, setAccountOrder, applyImportedAccountOrder, setAccountNote,
    normalizeSyncPreferences, applyAccountNotes,
  };
}

module.exports = { createAccountPreferences };
