'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {isCodeBuddyBinary} = require('./profiles');

// 闭包探测预算：成员上限排除模块级作用域；对象探测预算限制 CDP 往返次数，
// 保证发现过程始终有界（不扫堆、不扫全局对象）。
const SCOPE_MEMBER_LIMIT = 512;
const SCOPE_OBJECT_PROBES = 32;
const TOTAL_OBJECT_PROBES = 96;

// Run on the official authentication service. Persist using Electron's own
// encryption service before publishing to windows; never patch app.asar or
// pretend that renderer-only state changes switch the account.
async function replaceNativeSession(session) {
  await this.initialized;
  if (this.refreshInFlight || this.loginInProgress || this.logoutInProgress) throw new Error('登录状态正在更新，请稍后重试');
  if (session !== null && (!session || !session.account || !session.account.uid || !session.auth || typeof session.auth.accessToken !== 'string' || !session.auth.accessToken)) throw new Error('账号备份无效');
  const previous = this.currentSession;
  // Reserve the official guards before the first await. A refresh or logout
  // must not overwrite this transaction while encrypted storage is pending.
  let unlock;
  this.loginInProgress = new Promise(resolve => { unlock = resolve; });
  this.refreshInFlight = true;
  this.logoutInProgress = true;
  if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = undefined; }
  const persist = async value => {
    if (value) await this.storeSession(value);
    else await this.storageService.remove(this.getStorageKey(), -1);
  };
  let succeeded = false;
  let persistedNewSession = false;
  try {
    await persist(session);
    persistedNewSession = session !== null;
    this.currentSession = session || undefined;
    this.refreshFailureRetryCount = 0;
    this._onDidChangeSession.fire(this.currentSession);
    this.scheduleRefresh();
    succeeded = true;
    return {uid:session ? String(session.account.uid) : null};
  } catch (_) {
    try {
      // A failed store may have touched an unknown encrypted record. Only
      // remove a newly written session after the write itself completed and
      // the later publish failed; never turn an uncertain write failure into
      // deletion of the native login state.
      if (previous) await persist(previous);
      else if (persistedNewSession) await persist(null);
      this.currentSession = previous;
      this._onDidChangeSession.fire(previous);
      this.scheduleRefresh();
    } catch (_) {
      throw new Error('账号切换失败，原登录态恢复未确认');
    }
    throw new Error('账号切换失败，已恢复原登录态');
  } finally {
    this.refreshInFlight = false;
    this.logoutInProgress = false;
    this.loginInProgress = undefined;
    unlock(succeeded);
  }
}

async function findNativeService(send, channel, predicate) {
  const root = await send('Runtime.evaluate', {
    expression:"process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get(" + JSON.stringify(channel) + ")",
    objectGroup:'codedaddy-auth',
  });
  if (root.exceptionDetails || root.result?.type !== 'function') throw new Error('当前 CodeBuddy 版本未找到原生认证入口');
  const seen = new Set();
  let probes = 0;
  async function visit(objectId, depth) {
    if (!objectId || depth > 4 || seen.has(objectId) || seen.size > 40) return null;
    seen.add(objectId);
    const props = await send('Runtime.getProperties', {objectId,ownProperties:true});
    const scopes = props.internalProperties?.find(p=>p.name==='[[Scopes]]');
    if (!scopes?.value?.objectId) return null;
    const list = await send('Runtime.getProperties',{objectId:scopes.value.objectId,ownProperties:true});
    for (const scope of list.result.filter(p=>/^\d+$/.test(p.name) && /Closure/.test(p.value?.description || ''))) {
      const members = await send('Runtime.getProperties',{objectId:scope.value.objectId,ownProperties:true});
      // 上限只用于排除模块级作用域（那里有上千个绑定）。不能卡在几十个：
      // CodeBuddy CN 1.122.1 的认证 handler 闭包有 26 个成员，旧的 24 上限
      // 会让整段闭包被跳过，最终误报「认证服务结构不兼容」。
      // 真正的开销来自逐个对象做 predicate 探测，因此单独给对象探测计预算。
      if (members.result.length > SCOPE_MEMBER_LIMIT) continue;
      const objects = members.result.filter(p=>p.value?.type==='object' && p.value.objectId);
      for (const member of objects.slice(0, SCOPE_OBJECT_PROBES)) {
        if (probes >= TOTAL_OBJECT_PROBES) break;
        probes++;
        const check = await send('Runtime.callFunctionOn',{objectId:member.value.objectId,
          functionDeclaration:predicate.toString(),returnByValue:true});
        if (check.result?.value===true) return member.value.objectId;
      }
      for (const member of members.result.filter(p=>p.value?.type==='function')) {
        const found=await visit(member.value.objectId,depth+1); if(found)return found;
      }
    }
    return null;
  }
  const objectId=await visit(root.result.objectId,0);
  if(!objectId) throw new Error('当前 CodeBuddy 版本的认证服务结构不兼容');
  return objectId;
}

function findAuthService(send) {
  return findNativeService(send, 'vscode:genie:auth:getSession', function () {
    return typeof this.getCurrentSessionAsync === 'function' && typeof this.storeSession === 'function' &&
      typeof this.scheduleRefresh === 'function' && typeof this._onDidChangeSession?.fire === 'function';
  });
}

// The public upsert drops metadata and cannot restore tombstones. Execute the
// shared SQL diff through the owning main service, with a revision check, its
// write queue, encrypted-client-independent storage and official notifications.
// This also keeps pending sessions and v2 subscribers in sync (no DB file edits).
async function writeNativeSessions(changes) {
  return this.enqueueV2Write(async () => {
    if (!this._db || !(this._sessions instanceof Map)) throw new Error('会话存储尚未就绪');
    const updates = new Map();
    for (const change of changes) {
      const current = this._sessions.get(change.id);
      if (current && ['Working','Planning'].includes(current.status)) throw new Error('会话正在运行，请完成后重试');
      if (JSON.stringify(current || null) !== JSON.stringify(change.before || null)) throw new Error('会话已变化，请刷新后重试');
      const value = change.after ? {...current, ...change.after} : {...current, deletedAt:Date.now(), updatedAt:Date.now()};
      if (change.after && change.after.deletedAt == null) delete value.deletedAt;
      value.conversationId = change.id;
      if (typeof this.nextV2Revision === 'function') value.revision = this.nextV2Revision();
      updates.set('session:' + change.id, JSON.stringify(value));
    }
    await this._db.updateItems({insert:updates});
    for (const change of changes) {
      const value = JSON.parse(updates.get('session:' + change.id));
      this._sessions.set(change.id,value);
      this._newSessions.delete(change.id);
      // Persisted data is authoritative. A closed window must not make callers
      // roll back files after the metadata transaction has already committed.
      try { if (typeof this.broadcastV2 === 'function') this.broadcastV2(value.deletedAt == null ? 'upsert' : 'delete', value, 'codedaddy', value.revision); } catch (_) {}
      try { this.notifyAgentManager(value.deletedAt == null ? 'upsert' : 'delete', value.deletedAt == null ? value : {conversationId:change.id}); } catch (_) {}
    }
    return {changed:changes.length};
  });
}

// Capture the lexical `this` of an ipcMain handler's callback.
//
// CodeBuddy has shipped two session architectures:
//   * <= 1.9x: `codebuddy:getSession`, service keeps `_sessions` Map + `_newSessions` Set
//              and writes through `_db.updateItems`.
//   * 1.12x : `codebuddy:sessionBus:v2:*`, service owns a SQLite catalog
//              (`catalog()` -> {db}) and official mutation entry points
//              (`upsertFromMain` / `deleteFromMain`). No `_sessions` Map at all.
// Both are arrow-function handlers, so V8 keeps their `this` out of `[[Scopes]]`;
// we briefly breakpoint our own harmless probe call to read it, then resume.
async function findSessionOwner(send, onPause, channel, options) {
  const handler=await send('Runtime.evaluate',{expression:"process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get("+JSON.stringify(channel)+")"});
  if(handler.result?.type !== 'function') throw new Error('未找到会话服务入口');
  const props=await send('Runtime.getProperties',{objectId:handler.result.objectId,ownProperties:true});
  const scopes=props.internalProperties?.find(p=>p.name==='[[Scopes]]');
  if(!scopes?.value?.objectId) throw new Error('会话服务入口不兼容');
  const list=await send('Runtime.getProperties',{objectId:scopes.value.objectId,ownProperties:true});
  let callback;
  for(const scope of list.result.filter(p=>/Closure/.test(p.value?.description || ''))) {
    const members=await send('Runtime.getProperties',{objectId:scope.value.objectId,ownProperties:true});
    if(members.result.length > 8) continue;
    const functions=members.result.filter(p=>p.value?.type==='function');
    if(functions.length===1) {callback=functions[0].value.objectId;break;}
  }
  if(!callback) throw new Error('会话服务回调不兼容');
  // V8 omits lexical `this` from arrow-function scopes. Briefly stop only our
  // harmless probe call to retain that receiver, then resume immediately.
  // Never pause arbitrary application code, scan the heap or patch a prototype.
  let breakpoint, timer;
  await send('Debugger.enable');
  try {
    breakpoint=await send('Debugger.setBreakpointOnFunctionCall',{objectId:callback});
    const paused=new Promise((resolve,reject)=>{
      onPause(event=>{if(event.hitBreakpoints?.includes(breakpoint.breakpointId))resolve(event);});
      timer=setTimeout(()=>{send('Debugger.resume').catch(()=>{});reject(new Error('会话服务发现超时'));},1000);
    });
    const invocation=send('Runtime.callFunctionOn',{objectId:callback,functionDeclaration:options.probe,awaitPromise:true});
    invocation.catch(()=>{}); // Timeout cleanup may run before the invocation settles.
    const event=await paused;
    const owner=await send('Debugger.evaluateOnCallFrame',{callFrameId:event.callFrames[0].callFrameId,expression:'this',objectGroup:'codedaddy-sessions'});
    await send('Debugger.resume');
    clearTimeout(timer);
    await invocation;
    const objectId=owner.result?.objectId;
    if(!objectId) throw new Error('会话服务对象不可用');
    const check=await send('Runtime.callFunctionOn',{objectId,functionDeclaration:options.validate,returnByValue:true});
    if(check.result?.value!==true) throw new Error('会话服务版本不兼容');
    return objectId;
  } finally {
    clearTimeout(timer);onPause(null);
    await send('Debugger.resume').catch(()=>{});
    if(breakpoint?.breakpointId) await send('Debugger.removeBreakpoint',{breakpointId:breakpoint.breakpointId}).catch(()=>{});
    await send('Debugger.disable').catch(()=>{});
  }
}

function findLegacySessionService(send, onPause) {
  return findSessionOwner(send, onPause, 'codebuddy:getSession', {
    probe: "function(){return this(null,'__codedaddy_readonly_probe__');}",
    validate: "function(){return this._sessions instanceof Map && this._newSessions instanceof Set && typeof this.enqueueV2Write==='function' && typeof this.notifyAgentManager==='function';}",
  });
}

function findSessionBusService(send, onPause) {
  return findSessionOwner(send, onPause, 'codebuddy:sessionBus:v2:list', {
    probe: "function(){return this({sender:{id:0}},{authority:null});}",
    validate: "function(){return typeof this.catalog==='function' && typeof this.getV2ReconcileData==='function' && typeof this.enqueueV2Write==='function' && typeof this.deleteFromMain==='function';}",
  });
}

// 1.12x：会话元数据在 sessionBus 自己的 SQLite catalog 里（<dataRoot>/codebuddy.db）。
// 只走官方 db 句柄做只读查询，不碰文件、不改 schema；行结构用 snake_case，
// 这里映射回面板/同步链路一直在用的 camelCase 形状。
async function readSessionBusItems() {
  const catalog = await this.catalog();
  const rows = await catalog.db.all('SELECT * FROM conversations');
  const active = new Set();
  try {
    const overlay = this._runtimeOverlay && this._runtimeOverlay.entries;
    if (overlay instanceof Map) {
      for (const [, entry] of overlay) {
        const id = entry && (entry.conversationId || entry.sessionId);
        if (id) active.add(String(id));
      }
    }
  } catch (_) {}
  return rows.map(row => {
    const value = {
      conversationId: row.id,
      userId: row.user_id,
      cwd: row.display_cwd || row.workspace || '',
      title: row.title || '',
      status: active.has(String(row.id)) ? 'Working' : (row.status || ''),
      createdAt: row.created_at == null ? undefined : Number(row.created_at),
      updatedAt: row.last_message_at == null ? Number(row.created_at) : Number(row.last_message_at),
      deletedAt: row.deleted_at == null ? undefined : Number(row.deleted_at),
      archivedAt: row.archived_at == null ? undefined : Number(row.archived_at),
      pinnedAt: row.pinned_at == null ? undefined : Number(row.pinned_at),
      pinned: row.pinned == null ? 0 : Number(row.pinned) ? 1 : 0,
      isPlayground: row.is_playground ? 1 : 0,
      revision: row.revision == null ? undefined : Number(row.revision),
      type: row.type || undefined,
      customTitle: row.custom_title == null ? undefined : row.custom_title,
      model: row.model == null ? undefined : row.model,
      runtimeProvider: row.runtime_provider || undefined,
      runtimeSessionId: row.runtime_session_id || undefined,
      forkSourceId: row.fork_source_id || undefined,
      forkSourceRequestId: row.fork_source_request_id || undefined,
    };
    if (value.customTitle === undefined) delete value.customTitle;
    if (value.deletedAt === undefined) delete value.deletedAt;
    return { key: 'session:' + row.id, value: JSON.stringify(value) };
  });
}

// 1.12x 的写入只走官方变更入口：新建用 `create` 操作，删除用 `deleteFromMain`。
// 唯一需要直接改行的场景是「共享会话池」把会话整体转交给另一个账号——官方
// 没有 transfer 操作，但 catalog 暴露了 transaction + run，可以在同一个官方
// 连接、同一个 immediate 事务里改 user_id，再广播目录失效让所有窗口重拉。
// 这条路径只在开启共享池时使用；普通会话操作仍然严格走官方校验。
async function readMigrationOwners(catalog) {
  let rows;
  try {
    rows = await catalog.db.all('SELECT id,user_id,deleted_at FROM conversations');
  } catch (_) {
    // 新版 catalog 可能调整了删除标记列；归属核对不能因此永久失败。
    rows = await catalog.db.all('SELECT id,user_id FROM conversations');
  }
  return new Map(rows.map(row => [String(row.id), {userId:String(row.user_id), deletedAt:row.deleted_at}]));
}

function classifyMigrationOutcomes(records, owners) {
  return records.map(record => {
    const row = owners.get(String(record.id));
    // 原生 catalog 读取成功但会话不存在，或会话已被删除：都没有可保留的
    // 归属，按未提交处理才能回滚残留文件、清掉 journal；真正的读取失败
    // 仍由调用方返回 unknown，不能在此猜测。
    if (!row) return {id:String(record.id), status:'not_committed', reason:'missing'};
    if (row.deletedAt != null) return {id:String(record.id), status:'not_committed', reason:'deleted'};
    if (row.userId === String(record.userId)) return {id:String(record.id), status:'committed'};
    if (row.userId === String(record.fromUserId)) return {id:String(record.id), status:'not_committed'};
    return {id:String(record.id), status:'unknown', reason:'owner_mismatch'};
  });
}

function migrationResult(records, outcomes, error) {
  const result = {changed:0, outcomes, migrationError:true,
    committedIds:outcomes.filter(item=>item.status==='committed').map(item=>item.id)};
  if (error) result.error = error;
  return result;
}

async function reassignSessionOwners(targetUserId, ids, records) {
  const uid = String(targetUserId || '').trim();
  if (!uid) throw new Error('目标账号无效');
  const list = (Array.isArray(ids) ? ids : []).filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(String(id || '')));
  if (!list.length) return {changed:0, outcomes:[]};
  const catalog = await this.catalog();
  const moved = [];
  let failure;
  // 不同版本的 catalog 表结构不一致：新版可能没有 updated_by，或删除标记
  // 列名发生变化。按实际列动态拼 SQL，避免整个归属迁移因一个可选列失败。
  let columns = null;
  try {
    const info = await catalog.db.all('PRAGMA table_info(conversations)');
    // 测试替身或非标准 catalog 可能忽略 PRAGMA 并返回会话行；只有真正的
    // 列描述（含 name 字段）才用于裁剪 SQL，否则沿用旧版完整语句。
    if (Array.isArray(info) && info.every(row => row && typeof row.name === 'string')) {
      columns = new Set(info.map(row => String(row.name)));
    }
  } catch (_) {}
  let updateSql;
  let baseParams;
  if (!columns) {
    // 无法读取真实列信息时沿用旧版完整语句，保持既有行为。
    updateSql = 'UPDATE conversations SET user_id = ?, revision = revision + 1, updated_by = ? ' +
      'WHERE id = ? AND deleted_at IS NULL';
    baseParams = [uid, 'codedaddy-shared-pool'];
  } else {
    const sets = ['user_id = ?'];
    baseParams = [uid];
    if (columns.has('revision')) sets.push('revision = revision + 1');
    if (columns.has('updated_by')) { sets.push('updated_by = ?'); baseParams.push('codedaddy-shared-pool'); }
    updateSql = 'UPDATE conversations SET ' + sets.join(', ') + ' WHERE id = ?' +
      (columns.has('deleted_at') ? ' AND deleted_at IS NULL' : '');
  }
  try {
    await catalog.withImmediateTransaction(async (tx) => {
      for (const id of list) {
        const result = await tx.run(updateSql, [...baseParams, String(id)]);
        const changes = Number(result && result.changes);
        if (changes !== 1) throw new Error('会话归属更新未生效: ' + id);
        moved.push(String(id));
      }
    });
  } catch (error) { failure = error; }
  // A transaction rejection is not proof that nothing committed (and a lost CDP
  // response cannot be observed here at all). Only a fresh read classifies it.
  let owners;
  try { owners = await readMigrationOwners(catalog); }
  catch (_) {
    return migrationResult(records, records.map(record=>({id:String(record.id),status:'unknown'})), failure?.message);
  }
  const outcomes = classifyMigrationOutcomes(records, owners);
  if (failure || outcomes.some(item=>item.status!=='committed')) {
    return migrationResult(records, outcomes, failure?.message || '会话归属提交结果不一致');
  }
  // 数据已提交，广播失败只影响界面是否立刻刷新，不能因此回滚。
  try {
    const version = await catalog.getVersion();
    this.broadcastCatalogInvalidation({
      userId: uid,
      tenantId: 'personal',
      accountGeneration: this._accountGeneration,
    }, 'shared-pool-reassign', version);
  } catch (_) {}
  for (const id of moved) {
    // 运行态覆盖层按 (userId, conversationId) 建索引，旧归属的条目要清掉。
    try { this._runtimeOverlay && this._runtimeOverlay.clear && this._runtimeOverlay.clear(uid, id); } catch (_) {}
  }
  return {changed:moved.length, outcomes};
}

async function reconcileSessionMigrations(records) {
  const list = (Array.isArray(records) ? records : []).filter(record =>
    record && /^[A-Za-z0-9_-]{1,64}$/.test(String(record.id || '')) &&
    /^[A-Za-z0-9_-]{1,64}$/.test(String(record.userId || '')) &&
    /^[A-Za-z0-9_-]{1,64}$/.test(String(record.fromUserId || '')));
  if (!list.length) return [];
  // 老版本 CodeBuddy 的会话保存在主进程 _sessions Map 中，没有 catalog。
  // 迁移 journal 同样可能残留，必须按内存中的真实归属核对，否则会永久
  // 卡在「提交结果未知」而无法切回账号。
  if (this && this._sessions instanceof Map) {
    return list.map(record => {
      const value = this._sessions.get(String(record.id));
      if (!value) return {id:String(record.id), status:'not_committed', reason:'legacy_missing'};
      const owner = String(value.userId || value.user_id || '');
      if (owner === String(record.userId)) return {id:String(record.id), status:'committed'};
      if (owner === String(record.fromUserId)) return {id:String(record.id), status:'not_committed'};
      return {id:String(record.id), status:'unknown', reason:'owner_mismatch'};
    });
  }
  let owners;
  try { owners = await readMigrationOwners(await this.catalog()); }
  catch (error) {
    return list.map(record=>({
      id:String(record.id),
      status:'unknown',
      reason:'catalog_read_failed',
    }));
  }
  return classifyMigrationOutcomes(list, owners);
}

// 同归属的会话更新（恢复回收站、改名、改状态）必须真正落盘。旧实现只要
// `current === change.after.userId` 就 continue，接口却按 changes.length 返回成功，
// 表现为「点恢复后提示成功，刷新仍在回收站」。
// 官方 upsert 入口会丢弃元数据、也无法清除墓碑，所以这里用 catalog 的官方连接
// 在 immediate 事务里按字段差异更新，写完立刻回读校验：回读不一致就抛错，
// 绝不再把未提交的变更算成成功。
// 注意：本函数会被 toString() 注入页面上下文，不能引用模块作用域常量。
async function applySessionBusUpdate(catalog, id, before, after) {
  const FIELDS = {
    title: 'title', customTitle: 'custom_title', status: 'status',
    deletedAt: 'deleted_at', archivedAt: 'archived_at', pinnedAt: 'pinned_at',
    pinned: 'pinned',
  };
  const base = before && typeof before === 'object' ? before : {};
  const next = after && typeof after === 'object' ? after : {};
  const patch = {};
  for (const key of Object.keys(FIELDS)) {
    const from = base[key] === undefined ? null : base[key];
    const to = next[key] === undefined ? null : next[key];
    if (JSON.stringify(from) !== JSON.stringify(to)) patch[key] = to;
  }
  if (!Object.keys(patch).length) return false;
  let columns = null;
  try {
    const info = await catalog.db.all('PRAGMA table_info(conversations)');
    if (Array.isArray(info) && info.every(row => row && typeof row.name === 'string')) {
      columns = new Set(info.map(row => String(row.name)));
    }
  } catch (_) {}
  const sets = [];
  const params = [];
  for (const key of Object.keys(patch)) {
    const column = FIELDS[key];
    if (columns && !columns.has(column)) continue;
    sets.push(column + ' = ?');
    params.push(patch[key] == null ? null : patch[key]);
  }
  if (!sets.length) throw new Error('会话元数据字段不可写: ' + id);
  if (!columns || columns.has('revision')) sets.push('revision = revision + 1');
  if (columns && columns.has('updated_by')) { sets.push('updated_by = ?'); params.push('codedaddy'); }
  await catalog.withImmediateTransaction(async (tx) => {
    const result = await tx.run('UPDATE conversations SET ' + sets.join(', ') + ' WHERE id = ?', [...params, String(id)]);
    const count = Number(result && result.changes);
    if (count !== 1) throw new Error('会话更新未生效: ' + id);
  });
  const rows = await catalog.db.all('SELECT * FROM conversations WHERE id = ?', [String(id)]);
  const row = (rows && rows[0]) || null;
  if (!row) throw new Error('会话更新后无法回读: ' + id);
  for (const key of Object.keys(patch)) {
    const column = FIELDS[key];
    if (columns && !columns.has(column)) continue;
    const expected = patch[key] == null ? null : patch[key];
    const actual = row[column] == null ? null : row[column];
    if (String(actual) !== String(expected)) throw new Error('会话更新未落盘: ' + id);
  }
  try {
    const version = await catalog.getVersion();
    this.broadcastCatalogInvalidation({
      userId: String(row.user_id || next.userId || ''),
      tenantId: 'personal',
      accountGeneration: this._accountGeneration,
    }, 'codedaddy-update', version);
  } catch (_) {}
  return true;
}

async function writeSessionBusChanges(changes) {
  const catalog = await this.catalog();
  const rows = await catalog.db.all('SELECT id,user_id FROM conversations');
  const owners = new Map(rows.map(row => [String(row.id), String(row.user_id)]));
  const moves = new Map();
  // changed 只统计真正提交给原生服务的写入；skipped 是比对后确认无需写入的
  // 幂等变更（例如恢复已被恢复的会话）。调用方必须两者相加才能对上变更数，
  // 不允许再用 changes.length 冒充成功数。
  let changed = 0;
  let skipped = 0;
  for (const change of changes) {
    const id = String(change.id || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('会话标识无效');
    if (!change.after) {
      const owner = owners.get(id);
      if (!owner) { skipped++; continue; }
      const removed = await this.deleteFromMain({ conversationId: id, userId: owner, origin: 'codedaddy' });
      if (removed && removed.success === false) throw new Error('CodeBuddy 未确认会话删除');
      changed++;
      continue;
    }
    const current = owners.get(id);
    if (current) {
      if (current !== String(change.after.userId)) {
        // 共享池切换：把归属整体迁到目标账号，会话文件由 codeBuddyFiles 同步搬移。
        const target = String(change.after.userId);
        if (!moves.has(target)) moves.set(target, []);
        moves.get(target).push(id);
        continue;
      }
      const updated = await applySessionBusUpdate.call(this, catalog, id, change.before, change.after);
      if (updated) changed++; else skipped++;
      continue;
    }
    const created = await this.upsertFromMain({
      operation: 'create',
      conversationId: id,
      userId: change.after.userId,
      cwd: change.after.cwd || '',
      displayCwd: change.after.cwd || undefined,
      type: change.after.type || 'craft',
      title: change.after.title || '',
      status: change.after.status || 'Pending',
      isPlayground: !!change.after.isPlayground,
      runtimeProvider: change.after.runtimeProvider,
      runtimeSessionId: change.after.runtimeSessionId,
      forkSourceId: change.after.forkSourceId,
      forkSourceRequestId: change.after.forkSourceRequestId,
      createdAt: change.after.createdAt || Date.now(),
      origin: 'codedaddy',
    }, 0, {});
    if (!created || created.success !== true) throw new Error('CodeBuddy 未确认会话写入');
    changed++;
  }
  const migrationRecords = [], migrationOutcomes = [];
  for (const [target, ids] of moves) {
    const records = ids.map(id=>({id, userId:target, fromUserId:owners.get(id)}));
    const result = await reassignSessionOwners.call(this, target, ids, records);
    migrationRecords.push(...records);
    migrationOutcomes.push(...result.outcomes);
    if (result.migrationError) return migrationResult(migrationRecords, migrationOutcomes, result.error);
  }
  return {changed, skipped, moved:migrationRecords.length, outcomes:migrationOutcomes};
}

function createCodeBuddyNative({profile,WebSocketCtor}) {
  let ws, service, sessionService, sessionKind, sessionConnecting, connecting, pauseListener, serial=0;
  const pending=new Map();
  function send(method,params={}) {
    return new Promise((resolve,reject)=>{
      if(!ws || ws.readyState!==1) return reject(new Error('CodeBuddy 主进程尚未连接'));
      const id=++serial;
      const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CodeBuddy 主进程请求超时'));},15000);
      pending.set(id,{resolve,reject,timer});
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  function close() {
    const old=ws; ws=null; service=null; sessionService=null;
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('CodeBuddy 主进程连接已关闭'));}
    pending.clear(); if(old) old.close();
  }
  async function connect() {
    if(ws?.readyState===1 && service) return;
    if(connecting) return connecting;
    connecting=(async()=>{
      // 客户端刚启动/刚更新完时主进程可能还没注册认证 handler，或调试端口还没起来。
      // 直接报「未找到原生认证入口」会让切号与备份整段失效，这里做有界重试。
      let list;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          list = await (await fetch('http://127.0.0.1:'+profile.nativeDebugPort+'/json/list',{signal:AbortSignal.timeout(3000)})).json();
          break;
        } catch (error) {
          if (attempt === 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
      const target=(list || []).find(p=>p.type==='node');
      if(!target) throw new Error('未发现 CodeBuddy 主进程调试入口');
      const url=new URL(target.webSocketDebuggerUrl);
      if(url.protocol!=='ws:' || url.hostname!=='127.0.0.1' || Number(url.port)!==profile.nativeDebugPort) throw new Error('主进程调试地址无效');
      ws=new WebSocketCtor(url.href);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('主进程连接超时')),3000);
        ws.onopen=()=>{clearTimeout(timer);resolve();};
        ws.onerror=()=>{clearTimeout(timer);reject(new Error('主进程连接失败'));};
      });
      const socket = ws;
      ws.onclose=()=>{if(ws !== socket)return; ws=null; service=null; sessionService=null; for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('CodeBuddy 已关闭'));}pending.clear();};
      ws.onmessage=event=>{
        let msg; try{msg=JSON.parse(event.data);}catch(_){return;}
        if(msg.method==='Debugger.paused' && pauseListener) pauseListener(msg.params);
        const p=pending.get(msg.id);if(!p)return;
        pending.delete(msg.id);clearTimeout(p.timer);
        msg.error?p.reject(new Error('CodeBuddy 调试请求失败')):p.resolve(msg.result);
      };
      const identity=await send('Runtime.evaluate',{expression:"(()=>{const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');return {exe:process.execPath,userData:e.app.getPath('userData')};})()",returnByValue:true});
      const found=identity.result?.value;
      const normalize=p=>{
        let resolved=path.resolve(p || '');
        try { resolved=fs.realpathSync(resolved); } catch (_) {}
        return process.platform==='win32' ? resolved.toLowerCase() : resolved;
      };
      const expectedExe=process.platform==='darwin'?path.join(profile.appPath,'Contents/MacOS/Electron'):profile.appPath;
      if(!found || !(process.platform==='win32' ? isCodeBuddyBinary(found.exe,profile.id) : normalize(found.exe)===normalize(expectedExe)) || normalize(found.userData)!==normalize(profile.userDataRoot)) throw new Error('主进程不属于当前 CodeBuddy 安装或用户目录');
      for (let attempt = 0; ; attempt++) {
        try { service=await findAuthService(send); break; }
        catch (error) {
          const retryable = /未找到原生认证入口|结构不兼容/.test(String(error && error.message || ''));
          if (!retryable || attempt >= 3) throw error;
          await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
    })().catch(error=>{close();throw new Error('无法连接 CodeBuddy 认证服务：'+error.message);}).finally(()=>{connecting=null;});
    return connecting;
  }
  async function ensureSession() {
    if (sessionService) return;
    if (!sessionConnecting) {
      sessionConnecting = (async () => {
        // 1.12x 的会话总线优先；老版本回落到 codebuddy:getSession。
        try {
          sessionService = await findSessionBusService(send, listener => { pauseListener = listener; });
          sessionKind = 'bus';
          return;
        } catch (busError) {
          sessionService = await findLegacySessionService(send, listener => { pauseListener = listener; });
          sessionKind = 'legacy';
        }
      })().finally(() => { sessionConnecting = null; });
    }
    await sessionConnecting;
  }
  async function setWindowsVisible(visible) {
    // 只切换主进程 BrowserWindow 窗口状态 不读写认证存储也不改窗口内容。不能用 hide：隐藏全部窗口
    // 会触发 CodeDaddy 自己的隐藏窗口清理直接退出应用。假退出重启期间把旧客户端最小化，
    // 避免清掉登录态后旧窗口显示登录页被用户点开浏览器授权 随后进程退出导致这次授权丢失。
    const expression = "(function(){const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');" +
      "const wins=(e.BrowserWindow&&e.BrowserWindow.getAllWindows())||[];" +
      (visible
        ? "for(const w of wins){try{if(typeof w.setSkipTaskbar==='function'){w.setSkipTaskbar(false);}if(typeof w.restore==='function'){w.restore();}if(typeof w.show==='function'){w.show();}}catch(_){}}"
        : "for(const w of wins){try{if(typeof w.setSkipTaskbar==='function'){w.setSkipTaskbar(true);}if(typeof w.minimize==='function'){w.minimize();}}catch(_){}}") +
      "return wins.length;})()";
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error('CodeBuddy 窗口显示状态切换失败');
    return Number((result.result && result.result.value) || 0);
  }
  async function call(fn,args=[],kind='auth',helpers=[]) {
    await connect();
    if (kind === 'sessions') await ensureSession();
    // Runtime.callFunctionOn 只执行序列化后的函数体，模块作用域的辅助函数
    // 不会进入页面上下文；需要时把依赖函数一起放进声明里，否则真实运行会
    // 报 “readMigrationOwners is not defined”。
    const declaration = helpers.length
      ? 'function(){' + helpers.map(helper => helper.toString()).join('\n') +
        '\nreturn (' + fn.toString() + ').apply(this, arguments);}'
      : fn.toString();
    const result=await send('Runtime.callFunctionOn',{objectId:kind==='sessions'?sessionService:service,functionDeclaration:declaration,arguments:args.map(value=>({value})),awaitPromise:true,returnByValue:true});
    // Never include exception descriptions: official errors can embed auth data.
    if(result.exceptionDetails) throw new Error(kind==='sessions'?'CodeBuddy 会话操作失败，原生服务未确认成功':'CodeBuddy 认证操作失败，原生服务未确认成功');
    return result.result?.value;
  }
  return {
    connect,close,
    sessionItems: async () => {
      await connect();
      await ensureSession();
      return sessionKind === 'bus'
        ? call(readSessionBusItems,[],'sessions')
        : call(function(){return Array.from(this._sessions, ([id,value])=>({key:'session:'+id,value:JSON.stringify(value)}));},[],'sessions');
    },
    writeSessions: async changes => {
      await connect();
      await ensureSession();
      // 跨账号转交（共享会话池切换）在 writeSessionBusChanges 里走 catalog 的
      // immediate 事务；这里不能再提前拒绝，否则 codebuddy-files 还没搬目录就失败。
      if (sessionKind === 'bus') return call(writeSessionBusChanges,[changes],'sessions',
        [readMigrationOwners, classifyMigrationOutcomes, migrationResult, reassignSessionOwners, applySessionBusUpdate]);
      return call(writeNativeSessions,[changes],'sessions');
    },
    read:()=>call(async function(){return (await this.getCurrentSessionAsync()) || null;}),
    reconcileMigrations:records=>call(reconcileSessionMigrations,[records],'sessions',
      [readMigrationOwners, classifyMigrationOutcomes]),
    replace:session=>call(replaceNativeSession,[session]),
    // Fake logout preserves the backed-up token; official logout may revoke it.
    logout:async()=>{await call(replaceNativeSession,[null]);return true;},
    hideWindows:async()=>{await connect();return setWindowsVisible(false);},
    showWindows:async()=>{await connect();return setWindowsVisible(true);},
  };
}
module.exports={createCodeBuddyNative,findAuthService,replaceNativeSession,writeNativeSessions,
  writeSessionBusChanges,reassignSessionOwners,reconcileSessionMigrations,classifyMigrationOutcomes,
  applySessionBusUpdate};
