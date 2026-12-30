'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { replaceFileWithRetry, renameWithRetry } = require('./atomic-file-write.js');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const identityKeys = new Set(['conversationId','sessionId','conversation_id','session_id','ownerConversationId']);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
// 旧版 per-account 历史树的逻辑前缀。新版 dataRoot 只认下面三个目录：projects
// 与共享同步词汇一致；同名 file-history 在旧树里也有（check-point），所以新版
// file-history 放进 store/ 前缀，避免新旧逻辑键互相覆盖；artifact-index 旧树
// 没有对应目录，沿用共享同步词汇即可。
const LEGACY_KEY_PREFIXES = ['workspace/sessions','tasks','file-history','codebuddy-file-tree'];
const MODERN_STORE_DIRS = new Set(['projects','file-history','artifact-index']);
const STORE_FILE_HISTORY_PREFIX = 'store/file-history/__session__';

// CodeBuddy's extension owns per-account history trees. Expose their files in
// the existing archive/snapshot vocabulary so panel and sync transactions stay
// shared; never synthesize an empty WorkBuddy transcript for a native session.
//
// 1.12x 起会话正文另有新落点：<dataRoot>/projects/<cwd 编码>/<id>.jsonl（结构与
// WorkBuddy 相同），旧的 per-account 历史树只剩早期版本留下的内容。体积、正文
// 判定必须两边都看，否则新版会话一律算成 0 B，面板显示成空会话。
function createCodeBuddyFiles({root, dataRoot, sync, resolveAccountUid = uid => uid, journalPath: configuredJournalPath, indexLockTimeoutMs, indexLockStaleMs}) {
  const storeRoot = dataRoot ? path.resolve(dataRoot) : '';
  // CodeBuddy 的 HistoryManager 用目录锁保护工作区索引。进程被重启/终止时锁
  // 目录会残留：此时直接 mkdir 永远 EEXIST，切回账号/归属迁移会一直失败。
  // 过期锁按 mtime 判定（官方锁每 5 秒续期，20 秒未续期即视为死锁）并回收；
  // 正常占用则短暂轮询等待，超时给出可重试的明确错误，而不是裸 EEXIST。
  const INDEX_LOCK_TIMEOUT_MS = Number.isFinite(indexLockTimeoutMs) ? Math.max(0, indexLockTimeoutMs) : 20000;
  const INDEX_LOCK_STALE_MS = Number.isFinite(indexLockStaleMs) ? Math.max(1, indexLockStaleMs) : 20000;
  const rows = new Map();
  function parseIndex(text) {
    try { return JSON.parse(text); } catch (_) { throw Error('CodeBuddy 会话索引格式不兼容'); }
  }
  function register(row) {
    if (row) row = {...row, user_id: resolveAccountUid(row.user_id)};
    if (!row || !validId(row.id) || !validId(row.user_id) || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) throw Error('CodeBuddy 会话归属或工作区无效');
    rows.set(row.id, row);
  }
  function basesFor(row) {
    if(!row) throw Error('未找到 CodeBuddy 会话归属');
    const workspace=crypto.createHash('md5').update(path.normalize(row.cwd)).digest('hex');
    const base=[row.user_id,'CodeBuddyIDE',row.user_id];
    return [
      ['workspace/sessions', [...base,'history',workspace,row.id].join('/')],
      ['tasks', [...base,'plan-task',workspace,row.id].join('/')],
      ['file-history', [...base,'check-point',workspace,row.id].join('/')],
      ['codebuddy-file-tree', [...base,'file-tree',workspace,row.id].join('/')],
    ];
  }
  function bases(id) { return basesFor(rows.get(id)); }
  // 软删恢复前判断正文/附件是否还在：面板删除会永久清理文件，只剩目录行，
  // 直接把 deleted_at 清回去会得到一个看得见但打不开的空壳会话。
  function hasContent(row) {
    if (!row || !validId(row.id) || !validId(row.user_id) || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) return false;
    for (const [, relative] of basesFor(row)) {
      if (fs.existsSync(safe(relative))) return true;
    }
    for (const relative of modernTargets(row.id)) {
      if (fs.existsSync(safeStore(relative))) return true;
    }
    return false;
  }
  function safeAt(base,relative) {
    const parts=relative.split('/');
    if(parts.some(p=>!p || p==='.' || p==='..' || /[\\\x00]/.test(p))) throw Error('无效的会话文件路径');
    let target=path.resolve(base);
    for(const part of parts) {
      target=path.join(target,part);
      try {if(fs.lstatSync(target).isSymbolicLink()) throw Error('会话目录包含符号链接');}
      catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return target;
  }
  function safe(relative) { return safeAt(root,relative); }
  function safeStore(relative) {
    if(!storeRoot) throw Error('未配置 CodeBuddy 新会话数据目录');
    return safeAt(storeRoot,relative);
  }
  function modernKeyOf(key) {
    if(key.startsWith('projects/') || key.startsWith('artifact-index/')) return key;
    if(key==='file-history/__session__' || key.startsWith('file-history/__session__/')) return 'store/'+key;
    return null;
  }
  function isModernKey(key) {
    return key.startsWith('projects/') || key.startsWith('store/') || key.startsWith('artifact-index/');
  }
  function modernRelative(key,id) {
    let match=/^projects\/([^/]+)\/__session__\.jsonl$/.exec(key);
    if(match) return 'projects/'+match[1]+'/'+id+'.jsonl';
    match=/^projects\/([^/]+)\/__session__(?:\/(.*))?$/.exec(key);
    if(match) return 'projects/'+match[1]+'/'+id+(match[2]?'/'+match[2]:'');
    if(key===STORE_FILE_HISTORY_PREFIX) return 'file-history/'+id;
    if(key.startsWith(STORE_FILE_HISTORY_PREFIX+'/')) return 'file-history/'+id+'/'+key.slice(STORE_FILE_HISTORY_PREFIX.length+1);
    if(key==='artifact-index/__session__.json') return 'artifact-index/'+id+'.json';
    return null;
  }
  function relativeFor(key,id) {
    const modern=modernRelative(key,id);
    if(modern) return modern;
    for(const [prefix,relative] of bases(id)) {
      const lead=prefix+'/__session__/';
      if(key.startsWith(lead)) return relative+'/'+key.slice(lead.length);
    }
    throw Error('CodeBuddy 会话归档格式不兼容');
  }
  function resolvePath(key,id) {
    const relative=relativeFor(key,id);
    return isModernKey(key) ? safeStore(relative) : safe(relative);
  }
  function archivePath(key,id) {
    let match=/^projects\/([^/]+)\/__session__\.jsonl$/.exec(key);
    if(match) return 'projects/'+match[1]+'/'+id+'.jsonl';
    match=/^projects\/([^/]+)\/__session__(?:\/(.*))?$/.exec(key);
    if(match) return 'projects/'+match[1]+'/'+id+(match[2]?'/'+match[2]:'');
    if(key===STORE_FILE_HISTORY_PREFIX) return 'file-history/'+id;
    if(key.startsWith(STORE_FILE_HISTORY_PREFIX+'/')) return 'file-history/'+id+'/'+key.slice(STORE_FILE_HISTORY_PREFIX.length+1);
    if(key==='artifact-index/__session__.json') return 'artifact-index/'+id+'.json';
    for(const prefix of LEGACY_KEY_PREFIXES) {
      const lead=prefix+'/__session__';
      if(key===lead) return prefix+'/'+id;
      if(key.startsWith(lead+'/')) return prefix+'/'+id+'/'+key.slice(lead.length+1);
    }
    throw Error('CodeBuddy 会话归档格式不兼容');
  }
  function archiveKey(relative,oldId) {
    const escaped=oldId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    let match=new RegExp('^projects/([^/]+)/'+escaped+'\\.jsonl$').exec(relative);
    if(match) return 'projects/'+match[1]+'/__session__.jsonl';
    match=new RegExp('^projects/([^/]+)/'+escaped+'/(.+)$').exec(relative);
    if(match) return 'projects/'+match[1]+'/__session__/'+match[2];
    // 新版 dataRoot/file-history 与旧树 file-history 归档路径同形；统一落到
    // 新版 store 键，写出到 safeStore，绝不回写旧历史根。
    match=new RegExp('^file-history/'+escaped+'(?:/(.+))?$').exec(relative);
    if(match) return STORE_FILE_HISTORY_PREFIX+(match[1]?'/'+match[1]:'');
    if(relative==='artifact-index/'+oldId+'.json') return 'artifact-index/__session__.json';
    match=new RegExp('^(workspace/sessions|tasks|codebuddy-file-tree)/'+escaped+'/(.+)$').exec(relative);
    if(match) return match[1]+'/__session__/'+match[2];
    throw Error('CodeBuddy 会话归档格式不兼容');
  }
  function rebindTranscriptLine(line,aliases,id) {
    if(!line.trim()) return line;
    let record;
    try {record=JSON.parse(line);}catch{throw Error('CodeBuddy 会话消息文件未写完或已损坏');}
    if(!record || typeof record!=='object' || Array.isArray(record) || typeof record.type!=='string') throw Error('CodeBuddy 消息格式不受支持');
    if(record.sessionId===id || !aliases.includes(record.sessionId)) return line;
    record.sessionId=id;
    return JSON.stringify(record)+(line.endsWith('\r')?'\r':'');
  }
  // 工作区目录里的 .json 既可能是单个 JSON 文档，也可能是逐行 JSON（JSONL）。
  // 例如 modify_backup_v2 的 commit.json：header 行 + 多条索引数组 + 收尾行。
  // 统一按单文档 JSON.parse 会让 CodeDaddy 自己导出的归档无法再导入。
  function parseWorkspaceJsonText(text) {
    try { return { kind: 'single', value: JSON.parse(text) }; } catch (_) {}
    const lines = String(text).split('\n');
    const values = [];
    let any = false;
    for (const line of lines) {
      if (!line.trim()) { values.push(undefined); continue; }
      try { values.push(JSON.parse(line)); any = true; } catch (_) { return null; }
    }
    return any ? { kind: 'lines', values } : null;
  }
  function normalize(value,aliases) {
    if(Array.isArray(value)) return value.map(v=>normalize(v,aliases));
    if(value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,identityKeys.has(k)&&aliases.includes(value[k])?'__session__':normalize(value[k],aliases)]));
    return value;
  }
  function snapshot(_root,id,aliases=[]) {
    const known=Array.from(new Set([id,...aliases])), files=new Map();let totalBytes=0;
    // 新正文与 WorkBuddy 同构，直接复用通用快照的 JSONL 解析、别名归一与缓存。
    // 旧历史树仍然并入同一快照，避免只修新会话却把旧会话的正文/附件漏掉。
    const modern=storeRoot && typeof sync.readSnapshot==='function' ? sync.readSnapshot(storeRoot,id,aliases) : null;
    if(modern) {
      for(const [key,file] of modern.files) {
        const mapped=modernKeyOf(key);
        if(!mapped) continue;
        if(!file.sourcePath) file.sourcePath=path.join(storeRoot,file.relative);
        files.set(mapped,file);
        totalBytes+=Number(file.size) || (file.bytes ? file.bytes.length : 0);
      }
    }
    const modernFileCount=files.size;
    function visit(relative,key) {
      const file=safe(relative);let stat;
      try{stat=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return;throw e;}
      if(stat.isDirectory()) {for(const name of fs.readdirSync(file).sort()) {
        if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
        visit(relative+'/'+name,key+'/'+name);
      }return;}
      if(!stat.isFile())throw Error('不支持的会话文件类型');
      const bytes=fs.readFileSync(file),after=fs.statSync(file);
      if(bytes.length!==stat.size || stat.mtimeMs!==after.mtimeMs || stat.ctimeMs!==after.ctimeMs)throw Error('会话文件正在变化');
      let semantic=hash(bytes);
      if(key.startsWith('workspace/sessions/') && file.endsWith('.json')) {
        const parsed=parseWorkspaceJsonText(bytes.toString('utf8'));
        if(!parsed)throw Error('CodeBuddy 会话文件未写完或已损坏');
        semantic=parsed.kind==='single'
          ? hash(JSON.stringify(normalize(parsed.value,known)))
          : hash(parsed.values.map(v=>v===undefined?'':JSON.stringify(normalize(v,known))).join('\n'));
      }
      files.set(key,{relative,sourcePath:file,bytes,hash:hash(bytes),semantic,size:stat.size,mode:stat.mode&0o777,mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs});totalBytes+=stat.size;
    }
    for(const [prefix,relative] of bases(id)) visit(relative,prefix+'/__session__');
    const indexKey='workspace/sessions/__session__/index.json',indexFile=files.get(indexKey);
    const modernRecords=modern && Array.isArray(modern.records) ? modern.records : null;
    let legacyRecords=null;
    if(indexFile) {
      const index=JSON.parse(indexFile.bytes);
      if(!Array.isArray(index.messages))throw Error('CodeBuddy 消息索引格式不兼容');
      legacyRecords=index.messages.map(entry=>{
        if(!validId(entry.id))throw Error('CodeBuddy 消息标识无效');
        const file=files.get('workspace/sessions/__session__/messages/'+entry.id+'.json');
        if(!file)throw Error('CodeBuddy 会话缺少消息文件');
        return file.semantic;
      });
      if(!legacyRecords.length && !modernRecords)throw Error('会话消息文件没有消息 未同步');
    } else if(files.size>modernFileCount && !modernRecords) throw Error('CodeBuddy 会话缺少消息索引');
    const records=modernRecords || legacyRecords;
    const transcriptKey=(modern && modern.transcriptKey) || (indexFile?indexKey:null);
    const result={root:path.resolve(root),id,aliases:known,files,totalBytes,records,transcriptKey};
    result.reread=()=>snapshot(null,id,known);
    result.resolveRelative=key=>relativeFor(key,id);
    result.resolvePath=key=>resolvePath(key,id);
    result.rewriteBytes=(key,file,target)=>{
      if(!key.startsWith('workspace/sessions/') || !key.endsWith('.json')) return null;
      const rewrite=value=>{
        if(Array.isArray(value))return value.map(rewrite);
        if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,identityKeys.has(k)&&known.includes(v)?target.id:rewrite(v)]));
        return value;
      };
      return Buffer.from(JSON.stringify(rewrite(JSON.parse(file.bytes))));
    };
    return result;
  }
  async function fileMarkers(id) {
    const markers=[];let totalBytes=0;
    async function visit(relative) {
      const file=safe(relative);let stat;
      try {stat=await fs.promises.lstat(file);}catch(error){if(error.code==='ENOENT')return;throw error;}
      if(stat.isSymbolicLink())throw Error('会话目录包含符号链接');
      markers.push([relative,stat.size,stat.mtimeMs,stat.ctimeMs]);
      if(stat.isDirectory()) {
        for(const name of (await fs.promises.readdir(file)).sort()) {
          if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
          await visit(relative+'/'+name);
        }
      } else if(stat.isFile())totalBytes+=stat.size;
      else throw Error('不支持的会话文件类型');
    }
    for(const [,relative] of bases(id))await visit(relative);
    return {totalBytes,fingerprint:hash(JSON.stringify(markers))};
  }
  async function modernMarkers(id) {
    const markers=[];let totalBytes=0;
    if(!storeRoot) return {totalBytes,fingerprint:hash(JSON.stringify(markers))};
    async function visit(relative) {
      const file=safeStore(relative);let stat;
      try {stat=await fs.promises.lstat(file);}catch(error){if(error.code==='ENOENT')return;throw error;}
      if(stat.isSymbolicLink())return;
      markers.push([relative,stat.size,stat.mtimeMs,stat.ctimeMs]);
      if(stat.isDirectory()) {
        for(const name of (await fs.promises.readdir(file)).sort()) {
          if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
          await visit(relative+'/'+name);
        }
      } else if(stat.isFile())totalBytes+=stat.size;
      else throw Error('不支持的会话文件类型');
    }
    const projects=safeStore('projects');
    let stat;
    try {stat=await fs.promises.lstat(projects);}catch(error){if(error.code!=='ENOENT')throw error;stat=null;}
    if(stat && stat.isDirectory() && !stat.isSymbolicLink()) {
      for(const entry of await fs.promises.readdir(projects,{withFileTypes:true})) {
        if(!entry.isDirectory() || entry.isSymbolicLink())continue;
        await visit('projects/'+entry.name+'/'+id+'.jsonl');
        await visit('projects/'+entry.name+'/'+id);
      }
    }
    // 新版 dataRoot 的另外两个会话目录同样进入指纹与体积口径。
    await visit('file-history/'+id);
    await visit('artifact-index/'+id+'.json');
    return {totalBytes,fingerprint:hash(JSON.stringify(markers))};
  }
  async function sessionFingerprint(id) {
    const [legacy,modern]=await Promise.all([fileMarkers(id),modernMarkers(id)]);
    return {totalBytes:Math.max(legacy.totalBytes,modern.totalBytes),fingerprint:hash(JSON.stringify([legacy.fingerprint,modern.fingerprint]))};
  }
  function modernTargets(id) {
    if(!storeRoot) return [];
    const result=['file-history/'+id,'artifact-index/'+id+'.json'];
    try {
      const projects=safeStore('projects');
      if(!fs.lstatSync(projects).isDirectory() || fs.lstatSync(projects).isSymbolicLink())return result;
      for(const entry of fs.readdirSync(projects,{withFileTypes:true})) {
        if(!entry.isDirectory() || entry.isSymbolicLink())continue;
        result.push('projects/'+entry.name+'/'+id+'.jsonl','projects/'+entry.name+'/'+id);
      }
    } catch(error) {if(error.code!=='ENOENT')throw error;}
    return result;
  }
  // 会话体积取两处落点的较大值：新落点（projects/file-history）是当前正文，
  // 旧树只有未迁移的历史；两者都在时取较大值，既不会把新会话算成 0 B，也不会
  // 把同一份正文重复相加。未登记的会话（工作目录无效）只按新落点算。
  async function contentSizes(ids) {
    const list = Array.from(new Set((Array.isArray(ids) ? ids : []).map(value => String(value == null ? '' : value).trim()).filter(Boolean)));
    const result = new Map();
    if (!list.length) return result;
    if (storeRoot && typeof sync.readSessionSizes === 'function') {
      let modern = null;
      try { modern = await sync.readSessionSizes(storeRoot, list); } catch (_) { modern = null; }
      for (const id of list) {
        const value = modern && modern.get(id);
        result.set(id, typeof value === 'number' && Number.isFinite(value) ? value : null);
      }
    } else for (const id of list) result.set(id, null);
    for (const id of list) {
      let legacy;
      try { legacy = (await fileMarkers(id)).totalBytes; } catch (_) { continue; }
      const current = result.get(id);
      const modernKnown = typeof current === 'number' && Number.isFinite(current);
      // 新落点读失败（null）绝不能压成 0：0 会被 daemon 当成「正文为空的草稿」隐藏，
      // 把「读不出来」伪装成「没有正文」。只有两处都确认是 0 才算空会话。
      if (!modernKnown && !(legacy > 0)) { result.set(id, null); continue; }
      result.set(id, Math.max(modernKnown ? current : 0, legacy));
    }
    return result;
  }
  // CodeDaddy keeps each conversation's request log inside the owning account's
  // history tree. Statistics read that tree instead of the live session
  // registry: a conversation deleted in the client keeps its files, and history
  // left by an older install has no session record at all — both still hold real
  // token usage that must not vanish from a day's totals. The owning directory
  // names the account, so an unregistered session stays attributed.
  // Walking a large history costs ~150ms, so the last index is reused briefly:
  // range switches and re-opens within the window stay instant, while the
  // panel's refresh button passes {refresh:true} to re-walk and always sees a
  // session that just finished. File contents are still re-checked by
  // token-stats through mtime/size, this window only caches the file list.
  const TOKEN_INDEX_TTL_MS = 15000;
  let tokenIndex = null;
  function tokenOptions(options={}) {
    const excludedOwners = new Set((Array.isArray(options.excludeOwners) ? options.excludeOwners : [])
      .map(value => String(value || '').trim()).filter(validId));
    const excludedKey = [...excludedOwners].sort().join('\0');
    if (!options.refresh && tokenIndex && tokenIndex.excludedKey === excludedKey &&
        Date.now() - tokenIndex.at < TOKEN_INDEX_TTL_MS) return tokenIndex.value;
    const files=[],owners=new Map(),accounts={};
    function directories(dir) {
      try {return fs.readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&!entry.isSymbolicLink());}
      catch(_) {return [];}
    }
    for(const owner of directories(root)) {
      if(!validId(owner.name))continue;
      if(excludedOwners.has(owner.name))continue;
      const history=path.join(root,owner.name,'CodeBuddyIDE',owner.name,'history');
      for(const workspace of directories(history)) {
        const base=path.join(history,workspace.name);
        for(const session of directories(base)) {
          if(!validId(session.name))continue;
          const file=path.join(base,session.name,'index.json');
          if(!fs.existsSync(file))continue;
          files.push(file);owners.set(file,session.name);accounts[session.name]=owner.name;
        }
      }
    }
    if(storeRoot) {
      const projects=path.join(storeRoot,'projects');
      for(const project of directories(projects)) {
        const base=path.join(projects,project.name);
        let entries;
        try {entries=fs.readdirSync(base,{withFileTypes:true});}catch(_){continue;}
        for(const entry of entries) {
          if(!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl'))continue;
          const id=entry.name.slice(0,-6);
          if(!validId(id))continue;
          const owner=String((rows.get(id) || {}).user_id || '');
          if(owner && excludedOwners.has(owner))continue;
          const file=path.join(base,entry.name);
          files.push(file);owners.set(file,id);
          if(owner)accounts[id]=owner;
        }
      }
    }
    const value = {files,source:'local-codebuddy-requests',sessionAccounts:accounts,
      sourceSession:file=>owners.get(file) || '',
      readRecords:text=>{
        const trimmed=String(text || '').trim();
        if(!trimmed)return [];
        try {const index=JSON.parse(trimmed);if(index && Array.isArray(index.requests))return index.requests;}catch(_){}
        // token-stats 会对返回项做 JSON.stringify 再 JSON.parse：这里必须先解析成
        // 对象，否则 JSONL 行会变成字符串并在统计阶段被整体跳过。单行损坏/未写完
        // 只跳过该行，保留同文件其余可解析记录。
        const records=[];
        for(const line of text.split(/\r?\n/)) {
          if(!line.trim())continue;
          try {records.push(JSON.parse(line));}catch(_){/* 损坏或未写完的行不阻断整份统计 */}
        }
        return records;
      }};
    tokenIndex = {at:Date.now(),excludedKey,value};
    return value;
  }
  // 轻量定位会话主记录：只枚举 projects 目录与 lstat 主记录文件，不调用
  // snapshot()/collect()，不读取文件内容，也不遍历附件目录。返回的 path 均是
  // 合法会话归档路径，可直接用于「不含附件」导出与 fork 定位。
  // 返回结构：{ id, files: [{ path, key, source, size, role }], transcripts: [...] }
  // - 新版：projects/<proj>/<id>.jsonl（role=transcript，同时进入 transcripts）
  // - 旧版：workspace/sessions/<id>/index.json 与 messages/*.json
  function locateSessionRecordFiles(id) {
    if(!validId(id))throw Error('无效的会话 ID');
    const files=[],transcripts=[];
    const add=entry=>{files.push(entry);return entry;};
    if(storeRoot) {
      const projects=safeStore('projects');
      let entries=[];
      try {
        const stat=fs.lstatSync(projects);
        if(stat.isDirectory() && !stat.isSymbolicLink())entries=fs.readdirSync(projects,{withFileTypes:true});
      } catch(error) {if(error.code!=='ENOENT')throw error;}
      for(const entry of entries) {
        if(!entry.isDirectory() || entry.isSymbolicLink())continue;
        const relative='projects/'+entry.name+'/'+id+'.jsonl';
        let source,stat;
        try {source=safeStore(relative);stat=fs.lstatSync(source);}
        catch(error) {if(error.code==='ENOENT')continue;throw error;}
        if(!stat.isFile() || stat.isSymbolicLink())continue;
        const item=add({path:relative,key:'projects/'+entry.name+'/__session__.jsonl',source,size:stat.size,role:'transcript'});
        transcripts.push(item);
      }
    }
    if(rows.has(id)) {
      const base=bases(id).find(([prefix])=>prefix==='workspace/sessions');
      if(base) {
        const [prefix,relativeBase]=base;
        const addLegacy=(relative,role)=>{
          let source,stat;
          try {source=safe(relativeBase+'/'+relative);stat=fs.lstatSync(source);}
          catch(error) {if(error.code==='ENOENT')return null;throw error;}
          if(!stat.isFile() || stat.isSymbolicLink())return null;
          return add({path:prefix+'/'+id+'/'+relative,key:prefix+'/__session__/'+relative,source,size:stat.size,role});
        };
        addLegacy('index.json','legacy-index');
        let names=[];
        try {
          const messages=safe(relativeBase+'/messages');
          const stat=fs.lstatSync(messages);
          if(stat.isDirectory() && !stat.isSymbolicLink())names=fs.readdirSync(messages).sort();
        } catch(error) {if(error.code!=='ENOENT')throw error;}
        for(const name of names) {
          if(!/^[A-Za-z0-9_-]{1,200}\.json$/.test(name))continue;
          addLegacy('messages/'+name,'legacy-message');
        }
      }
    }
    return {id,files,transcripts,registered:rows.has(id)};
  }
  function collect(id,options={}) {
    if(options && options.recordsOnly) {
      // 不含附件：走轻量定位（含旧版 workspace/sessions 主记录），不碰附件目录。
      return locateSessionRecordFiles(id).files.map(({path:filePath,source,size})=>({path:filePath,source,size}));
    }
    const entries=new Map();
    for(const [key,file] of snapshot(null,id).files) {
      const archive=archivePath(key,id);
      // 新旧 file-history 归档路径同形时以新版为准，避免归档内出现重复路径。
      if(entries.has(archive) && !isModernKey(key))continue;
      entries.set(archive,{path:archive,source:file.sourcePath,size:file.size});
    }
    return [...entries.values()];
  }
  async function restore(archive,newId,staged) {
    const oldId=String(archive.record?.id || '');if(!validId(oldId))throw Error('会话归档 ID 无效');
    const targets=new Set();const written=[];
    try {
      for(const entry of archive.files || []) {
        if(typeof entry.path!=='string')throw Error('会话归档路径无效');
        const key=archiveKey(entry.path,oldId);
        const target=resolvePath(key,newId);
        if(targets.has(target))throw Error('会话归档路径重复');targets.add(target);
        fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
        if(staged)await fs.promises.copyFile(entry.source,target,fs.constants.COPYFILE_EXCL);
        else {
          if(typeof entry.data!=='string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.data))throw Error('会话归档数据无效');
          await fs.promises.writeFile(target,Buffer.from(entry.data,'base64'),{flag:'wx',mode:0o600});
        }
        written.push(target);await fs.promises.chmod(target,0o600);
        if(key.startsWith('workspace/sessions/') && key.endsWith('.json')) {
          const rewrite=value=>{
            if(Array.isArray(value))return value.map(rewrite);
            if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,identityKeys.has(k)&&v===oldId?newId:rewrite(v)]));
            return value;
          };
          const rawText=await fs.promises.readFile(target,'utf8');
          const parsed=parseWorkspaceJsonText(rawText);
          if(!parsed)throw Error('CodeBuddy 会话归档格式不兼容');
          const rewritten=parsed.kind==='single'
            ? JSON.stringify(rewrite(parsed.value))
            : parsed.values.map(v=>v===undefined?'':JSON.stringify(rewrite(v))).join('\n');
          await fs.promises.writeFile(target,rewritten,{mode:0o600});
        } else if(/^projects\/[^/]+\/__session__\.jsonl$/.test(key)) {
          const text=await fs.promises.readFile(target,'utf8');
          const rewritten=text.split('\n').map(line=>rebindTranscriptLine(line,[oldId],newId)).join('\n');
          await fs.promises.writeFile(target,rewritten,{mode:0o600});
        } else if(key==='artifact-index/__session__.json') {
          const text=await fs.promises.readFile(target,'utf8');
          let value;
          try {value=JSON.parse(text);} catch(_) {throw Error('CodeBuddy 会话产物索引格式不兼容');}
          const artifacts=Array.isArray(value)?value:value && value.artifacts;
          if(!Array.isArray(artifacts))throw Error('CodeBuddy 会话产物索引格式不兼容');
          let changed=false;
          for(const artifact of artifacts) {
            if(artifact && artifact._meta && artifact._meta.ownerConversationId===oldId) {
              artifact._meta.ownerConversationId=newId;changed=true;
            }
          }
          if(changed)await fs.promises.writeFile(target,JSON.stringify(value),{mode:0o600});
        }
      }
      snapshot(null,newId);
    }catch(e){for(const file of written)await fs.promises.unlink(file).catch(()=>{});throw e;}
  }
  function indexLockError() {
    const error = new Error('工作区会话索引正在更新，请稍后重试');
    error.code = 'CODEBUDDY_INDEX_LOCKED';
    return error;
  }
  function indexLockExpired(lock) {
    let stat;
    try { stat = fs.statSync(lock); } catch (error) { return !error || error.code === 'ENOENT'; }
    return Date.now() - stat.mtimeMs > INDEX_LOCK_STALE_MS;
  }
  function tryTakeIndexLock(lock) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.mkdirSync(lock, {mode:0o700}); return true; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!indexLockExpired(lock)) return false;
        try { fs.rmdirSync(lock); } catch (_) { return false; }
      }
    }
    return false;
  }
  async function takeIndexLock(lock) {
    const deadline = Date.now() + INDEX_LOCK_TIMEOUT_MS;
    for (;;) {
      if (tryTakeIndexLock(lock)) return;
      if (Date.now() >= deadline) throw indexLockError();
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  function releaseIndexLock(lock) {
    try { fs.rmdirSync(lock); } catch (_) {}
  }
  async function publish(id,sourceId,metadata) {
    const row=rows.get(id);if(!row)throw Error('未找到会话归属');
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    fs.mkdirSync(path.dirname(indexFile),{recursive:true,mode:0o700});
    // Match the official proper-lockfile directory lock; never replace a
    // workspace index while its HistoryManager is updating it.
    const lock=indexFile+'.lock';
    await takeIndexLock(lock);
    let created;
    try {
      let index={conversations:[],current:''};
      if(fs.existsSync(indexFile)) index=parseIndex(fs.readFileSync(indexFile,'utf8'));
      if(!Array.isArray(index.conversations))throw Error('工作区会话索引格式不兼容');
      if(index.conversations.some(c=>c.id===id))return async()=>{};
      let original=metadata;
      if(!original && sourceId && rows.has(sourceId)) {
        const sourceIndex=safe(path.posix.dirname(bases(sourceId)[0][1])+'/index.json');
        if(fs.existsSync(sourceIndex)) original=parseIndex(fs.readFileSync(sourceIndex,'utf8')).conversations?.find(c=>c.id===sourceId);
      }
      const now=new Date().toISOString();
      created={...original,id,type:original?.type || 'craft',name:row.custom_title || row.title || original?.name || '',createdAt:original?.createdAt || now,lastMessageAt:original?.lastMessageAt || now,originalId:id};
      index.conversations.push(created);
      replaceFileWithRetry(indexFile, JSON.stringify(index), 0o600);
    }finally{releaseIndexLock(lock);}
    return async()=>{
      await takeIndexLock(lock);
      try{const index=parseIndex(fs.readFileSync(indexFile,'utf8'));const i=index.conversations.findIndex(c=>c.id===id && JSON.stringify(c)===JSON.stringify(created));
        if(i>=0){index.conversations.splice(i,1);replaceFileWithRetry(indexFile, JSON.stringify(index), 0o600);}
      }finally{releaseIndexLock(lock);}
    };
  }
  function stripIndexEntry(indexFile,id) {
    const before=fs.readFileSync(indexFile,'utf8');const index=parseIndex(before);
    if(!Array.isArray(index.conversations))throw Error('工作区会话索引格式不兼容');
    index.conversations=index.conversations.filter(c=>c.id!==id);
    if(index.current===id)index.current='';
    const after=JSON.stringify(index);
    replaceFileWithRetry(indexFile, after, 0o600);
    return {before,after};
  }
  function restoreIndexEntry(indexFile,before,after) {
    if(fs.readFileSync(indexFile,'utf8')!==after)throw Error('会话索引已变化，恢复未确认');
    replaceFileWithRetry(indexFile, before, 0o600);
  }
  async function removeIndex(id) {
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    if(!fs.existsSync(indexFile))return ()=>{};
    const lock=indexFile+'.lock';
    await takeIndexLock(lock);
    let removed;
    try { removed=stripIndexEntry(indexFile,id); } finally {releaseIndexLock(lock);}
    return async()=>{
      await takeIndexLock(lock);
      try {restoreIndexEntry(indexFile,removed.before,removed.after);} finally {releaseIndexLock(lock);}
    };
  }
  function removeIndexSync(id) {
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    if(!fs.existsSync(indexFile))return;
    const lock=indexFile+'.lock';
    if(!tryTakeIndexLock(lock))throw indexLockError();
    try {stripIndexEntry(indexFile,id);} finally {releaseIndexLock(lock);}
  }
  const journalPath = configuredJournalPath ? path.resolve(configuredJournalPath) : path.join(root, '.codedaddy-migration.json');
  function saveJournal(journal) {
    if (!journal) return;
    journal.updatedAt = Date.now();
    fs.mkdirSync(path.dirname(journalPath), {recursive:true, mode:0o700});
    replaceFileWithRetry(journalPath, JSON.stringify(journal), 0o600);
  }
  function readJournal() {
    if (!fs.existsSync(journalPath)) return null;
    return parseIndex(fs.readFileSync(journalPath, 'utf8'));
  }
  function recoveryError(message, journal) {
    const error = new Error(message + '；迁移状态已保存，请先恢复');
    error.code = 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED';
    error.journalPath = journalPath;
    error.outcomes = journal.records.map(record=>({id:record.id, status:record.outcome || 'unknown'}));
    return error;
  }
  function inspectMigration() {
    if (!fs.existsSync(journalPath)) return {recoveryRequired:false, outcomes:[]};
    const journal = readJournal();
    const outcomes = journal.records.map(record=>({id:record.id, status:record.outcome || 'unknown'}));
    const recoveryRequired = journal.records.some(record=>!record.outcome || record.outcome==='unknown');
    return {recoveryRequired, outcomes, journalPath,
      reason:recoveryRequired ? 'catalog 提交结果未知，等待核对' : '迁移恢复未完成'};
  }
  async function recoverMigrations(reconcile) {
    const journal = readJournal();
    if (!journal) return {recovered:0, outcomes:[]};
    let outcomes = journal.records.map(record=>({id:record.id, status:record.outcome || 'unknown'}));
    if (outcomes.some(item=>item.status==='unknown') && typeof reconcile === 'function') {
      outcomes = await reconcile(journal.records.map(record=>({id:record.id,
        userId:record.after.userId, fromUserId:record.before.userId}))) || outcomes;
    }
    const byId = new Map(outcomes.map(item=>[String(item.id), item.status]));
    let recovered = 0;
    for (const record of journal.records.reverse()) {
      let status = byId.get(record.id) || 'unknown';
      // 没有发生任何文件搬移的未知记录：会话正文从未离开原目录，唯一不确定
      // 的是 catalog 归属。按未提交结算可清掉可能写入目标账号的索引，避免
      // 一条早已不存在的会话把整个共享池永久卡在 recoveryRequired。
      if (status === 'unknown' && (!record.moves || record.moves.length === 0)) {
        status = 'not_committed';
      }
      record.outcome = status;
      if (status === 'unknown') continue;
      if (status === 'committed') {
        for (const move of record.moves) {
          if (move.moved && !fs.existsSync(safe(move.target))) throw recoveryError('已提交会话正文缺失', journal);
        }
        if (!record.targetPublished) {
          register(record.after);
          await publish(record.id, null, record.metadata);
          record.targetPublished = true;
        }
      } else if (status === 'not_committed') {
        if (record.targetPublished) {
          register(record.after); await removeIndex(record.id);
          record.targetPublished = false;
        }
        for (const move of [...record.moves].reverse()) {
          if (!move.moved) continue;
          const source=safe(move.source),target=safe(move.target);
          if (fs.existsSync(target)) {
            if (fs.existsSync(source)) throw recoveryError('迁移目录状态冲突', journal);
            fs.mkdirSync(path.dirname(source), {recursive:true, mode:0o700});
            renameWithRetry(target, source);
          } else if (fs.existsSync(source)) {
            move.moved = false;
          } else throw recoveryError('迁移目录缺失', journal);
          move.moved = false;
        }
        if (record.sourceIndexExisted) {
          register(record.before);
          await publish(record.id, null, record.metadata);
        }
      }
      recovered++;
    }
    if (journal.records.every(record => record.outcome && record.outcome !== 'unknown')) {
      fs.unlinkSync(journalPath);
    } else saveJournal(journal);
    return {recovered, outcomes};
  }
  async function commit(changes,write,options={}) {
    const moving = changes.filter(change=>change.before && change.after && change.before.userId!==change.after.userId);
    if (moving.length && fs.existsSync(journalPath)) throw recoveryError('存在未恢复的会话迁移', readJournal());
    const undo=[];
    const journal = moving.length ? {version:1, records:moving.map(change=>({
      id:change.id, before:{...change.before,id:change.id,user_id:change.before.userId,cwd:change.before.cwd},
      after:{...change.after,id:change.id,user_id:change.after.userId,cwd:change.after.cwd},
      metadata:null, sourceIndexExisted:false, targetPublished:false, moves:[], outcome:null,
    }))} : null;
    const byId = new Map(journal ? journal.records.map(record=>[record.id,record]) : []);
    let writeStarted = false;
    // recoverMigrations 已经完成回滚/发布时，外层不能再执行一次 undo，
    // 否则第二次 rename 会因目录已恢复而失败，被误报成「迁移回滚未确认」。
    let settled = false;
    try {
      if (journal) saveJournal(journal);
      for(const change of changes) {
        if(!change.before || !change.after || change.before.userId===change.after.userId)continue;
        const before={...change.before,id:change.id,user_id:change.before.userId,cwd:change.before.cwd};
        const after={...change.after,id:change.id,user_id:change.after.userId,cwd:change.after.cwd};
        const record = byId.get(change.id);
        register(before);const sourceBases=bases(change.id);
        const sourceIndex=safe(path.posix.dirname(sourceBases[0][1])+'/index.json');
        let metadata;
        if(fs.existsSync(sourceIndex))metadata=parseIndex(fs.readFileSync(sourceIndex,'utf8')).conversations?.find(c=>c.id===change.id);
        if (record) { record.metadata = metadata || null; record.sourceIndexExisted = !!metadata; saveJournal(journal); }
        const restoreIndex=await removeIndex(change.id);undo.push(restoreIndex);
        register(after);undo.push(()=>register(before));const targets=bases(change.id);
        for(let i=0;i<sourceBases.length;i++) {
          const source=safe(sourceBases[i][1]),target=safe(targets[i][1]);
          if(!fs.existsSync(source))continue;
          if(fs.existsSync(target))throw Error('目标账号已有同名会话文件，未覆盖');
          fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
          renameWithRetry(source,target);undo.push(()=>renameWithRetry(target,source));
          if (record) { record.moves.push({source:path.relative(root,source).split(path.sep).join('/'),
            target:path.relative(root,target).split(path.sep).join('/'),moved:true}); saveJournal(journal); }
        }
        undo.push(await publish(change.id,null,metadata));
        if (record) { record.targetPublished = true; saveJournal(journal); }
      }
      let result;
      try { writeStarted = true; result = await write(); }
      catch (error) {
        if (!journal) throw error;
        let outcomes;
        try {
          if (typeof options.reconcile !== 'function') throw new Error('无归属核对入口');
          outcomes = await options.reconcile(journal.records);
        } catch (_) { throw recoveryError('catalog 写入结果未知', journal); }
        const uncertain = !outcomes || outcomes.length !== journal.records.length || outcomes.some(item=>!['committed','not_committed'].includes(item.status));
        if (uncertain) throw recoveryError('catalog 写入结果未知', journal);
        error.migrationOutcomes = outcomes;
        throw error;
      }
      if (result && result.migrationError) {
        for (const record of journal ? journal.records : []) {
          const outcome = result.outcomes?.find(item=>String(item.id)===String(record.id));
          record.outcome = outcome ? outcome.status : 'unknown';
        }
        saveJournal(journal);
        const recovered = await recoverMigrations(options.reconcile);
        if (recovered.outcomes.some(item=>item.status==='unknown')) {
          throw recoveryError('部分会话迁移结果未知', journal);
        }
        settled = true;
        throw Object.assign(new Error(result.error || 'CodeBuddy 未确认会话归属迁移'), {code:'CODEBUDDY_MIGRATION_FAILED', outcomes:result.outcomes});
      }
      if (journal) fs.unlinkSync(journalPath);
      return result;
    } catch(error) {
      if (error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED') throw error;
      if (settled) throw error;
      // Only a proven not-committed catalog can be rolled back blindly. Unknown
      // outcomes keep the moved files and journal for explicit reconciliation.
      const proven = !writeStarted || (error.migrationOutcomes && error.migrationOutcomes.every(item=>item.status==='not_committed'));
      if (journal && fs.existsSync(journalPath) && !proven && error.code !== 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED') throw recoveryError('迁移未完成，禁止盲目回滚', journal);
      let failed=false;
      for(const restore of undo.reverse()) {try {await restore();}catch(_){failed=true;}}
      if (failed) throw recoveryError('迁移回滚未确认', journal);
      if (journal && fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
      throw error;
    }
  }
  async function deleteSessions(ids,write) {
    const undo=[],staged=[];
    try {
      for(const id of ids) {
        undo.push(await removeIndex(id));
        const legacy=bases(id).map(([,relative])=>relative);
        for(const [resolve,relatives] of [[safe,legacy],[safeStore,modernTargets(id)]]) {
          for(const relative of relatives) {
            const original=resolve(relative);
            if(!fs.existsSync(original))continue;
            const temporary=original+'.codedaddy-delete-'+crypto.randomUUID();
            renameWithRetry(original,temporary);staged.push(temporary);
            undo.push(()=>renameWithRetry(temporary,original));
          }
        }
      }
      await write();
    } catch(error) {
      let failed=false;
      for(const restore of undo.reverse()) {try {await restore();}catch(_){failed=true;}}
      if(failed)throw Error('会话删除失败，文件恢复未确认');
      throw error;
    }
    // Metadata has committed. Cleanup failure must not roll back only the files.
    for(const file of staged)await fs.promises.rm(file,{recursive:true,force:true}).catch(()=>{});
    return staged.length;
  }
  function remove(id) {
    removeIndexSync(id);let count=0;
    const legacy=bases(id).map(([,relative])=>relative);
    for(const [resolve,relatives] of [[safe,legacy],[safeStore,modernTargets(id)]]) {
      for(const relative of relatives) {
        const file=resolve(relative);
        if(fs.existsSync(file)){fs.rmSync(file,{recursive:true});count++;}
      }
    }
    return count;
  }
  return {register,collect,locateSessionRecordFiles,tokenOptions,restore,remove,snapshot,publish,commit,deleteSessions,recoverMigrations,inspectMigration,hasContent,
    sessionSizes:contentSizes,
    get journalPath(){return journalPath;},
    sync:{...sync,readSnapshot:snapshot,readSnapshotAsync:async(...args)=>snapshot(...args),
      readSessionSizes:async(_root,ids)=>contentSizes(ids),
      readSessionFingerprintAsync:async(_root,id)=>(await sessionFingerprint(id)).fingerprint,
      readSessionQuickFingerprintAsync:async(_root,id)=>(await sessionFingerprint(id)).fingerprint,
    },
  };
}
module.exports={createCodeBuddyFiles};
