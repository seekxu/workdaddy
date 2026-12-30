'use strict';
// CodeBuddy 适配层守卫：认证服务与会话总线结构、宿主外观镜像、同账号会话更新真实落盘。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const readSource = (...segments) => fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = readSource('daemon.js');
const nativeSource = readSource('codebuddy-native.js');
const injectSource = readSource('inject.js');

test('认证服务发现、会话总线与写入入口的结构守卫', () => {
  const limit = nativeSource.match(/const SCOPE_MEMBER_LIMIT = (\d+);/);
  assert.ok(limit && Number(limit[1]) >= 64, '闭包成员上限不能卡在几十个');
  assert.doesNotMatch(nativeSource, /members\.result\.length > 24/);
  assert.match(nativeSource, /probes >= TOTAL_OBJECT_PROBES/);
  assert.match(nativeSource, /codebuddy:sessionBus:v2:list/);
  assert.match(nativeSource, /codebuddy:getSession/);
  const bus = nativeSource.indexOf('sessionService = await findSessionBusService(');
  const legacy = nativeSource.indexOf('sessionService = await findLegacySessionService(');
  assert.ok(bus > 0 && legacy > bus, '总线优先、老入口兜底');
  assert.match(nativeSource, /await this\.catalog\(\)/);
  assert.match(nativeSource, /catalog\.db\.all\('SELECT \* FROM conversations'\)/);
  assert.match(nativeSource, /updatedAt: row\.last_message_at/);
  assert.doesNotMatch(nativeSource, /DatabaseSync|sqlite3|\.db-wal/);
  assert.match(nativeSource, /this\.upsertFromMain\(\{/);
  assert.match(nativeSource, /this\.deleteFromMain\(\{/);
  assert.match(nativeSource, /async function reassignSessionOwners\(/);
  assert.match(nativeSource, /withImmediateTransaction\(/);
  assert.match(nativeSource, /broadcastCatalogInvalidation\(/);
  assert.ok(nativeSource.indexOf('const moves = new Map();') < nativeSource.indexOf("return call(writeSessionBusChanges,[changes],'sessions',"));
});
test('CodeDaddy 宿主必须带原生认证端口启动', () => {
  const profiles = require('../../profiles');
  assert.equal(profiles.PROFILES['codebuddy-cn'].nativeDebugPort, 9244);
  assert.equal(profiles.PROFILES['codebuddy-intl'].nativeDebugPort, 9245);
  assert.ok(!profiles.PROFILES['workbuddy-cn'].nativeDebugPort && !profiles.PROFILES['workbuddy-ai'].nativeDebugPort);
  const launcher = readSource('win-launcher.js');
  const hostBlock = launcher.slice(launcher.indexOf('function launchWorkBuddyHost('), launcher.indexOf('async function ensureHostClientForStandalone()'));
  assert.match(hostBlock, /if \(PROFILE\.nativeDebugPort\) \{\s*args\.push\('--inspect=127\.0\.0\.1:' \+ PROFILE\.nativeDebugPort\);/, 'Windows 启动器给 CodeDaddy 带 inspect 否则原生认证 fetch failed 无法登录切号');
  assert.ok(!hostBlock.includes('remote-debugging-port'), '不向宿主加页面远程调试端口');
});
test('独立应用页面不再镜像宿主外观，也不再读取宿主主题', () => {
  assert.doesNotMatch(injectSource, /wbsSyncHostAppearance|wbsObserveHostAppearance|wbsHostMirror/);
  assert.doesNotMatch(injectSource, /readNativeThemeId|wbsReadOfficialTheme|wbsApplyOfficialTheme/);
  assert.match(injectSource, /var WDD_STANDALONE = true;/);
});
function fakeCatalog(row) {
  const current = { ...row }; const runs = [];
  return {
    current, runs,
    db: {
      all: async (sql) => {
        if (/PRAGMA table_info/.test(sql)) {
          return ['id', 'user_id', 'title', 'custom_title', 'status', 'deleted_at', 'archived_at', 'pinned_at', 'pinned', 'revision', 'updated_by']
            .map((name) => ({ name }));
        }
        if (/SELECT \* FROM conversations WHERE id/.test(sql)) return [{ ...current }];
        return [];
      },
    },
    withImmediateTransaction: async (fn) => fn({
      run: async (sql, params) => {
        runs.push({ sql, params });
        let index = 0;
        for (const set of sql.slice('UPDATE conversations SET '.length, sql.indexOf(' WHERE ')).split(', ')) {
          const assignment = set.match(/^(\w+) = \?$/);
          if (assignment) { current[assignment[1]] = params[index++]; continue; }
          const increment = set.match(/^(\w+) = \1 \+ 1$/);
          if (increment) current[increment[1]] = Number(current[increment[1]] || 0) + 1;
        }
        return { changes: 1 };
      },
    }),
    getVersion: async () => 42,
  };
}
test('同账号会话更新真正落盘：恢复回收站、改名与置顶均提交并广播', async () => {
  const { applySessionBusUpdate } = require('../../codebuddy-native.js');
  const catalog = fakeCatalog({ id: 'abc', user_id: 'u1', title: '旧标题', status: 'Pending', deleted_at: 111, pinned: 0, pinned_at: null, revision: 1, updated_by: 'user' });
  const service = { _accountGeneration: 3, invalidations: 0, broadcastCatalogInvalidation() { this.invalidations++; } };
  const base = { conversationId: 'abc', userId: 'u1' };
  const changed = await applySessionBusUpdate.call(service, catalog, 'abc',
    { ...base, title: '旧标题', status: 'Pending', deletedAt: 111, pinned: 0 },
    { ...base, title: '新标题', status: 'Pending', pinned: 1, pinnedAt: 1700000000000 });
  assert.equal(changed, true);
  assert.deepEqual([catalog.current.deleted_at, catalog.current.title, catalog.current.pinned, catalog.current.pinned_at], [null, '新标题', 1, 1700000000000]);
  assert.ok(catalog.runs[0].sql.includes('revision = revision + 1'));
  assert.equal(service.invalidations, 1);
  const unpinned = await applySessionBusUpdate.call(service, catalog, 'abc',
    { ...base, title: '新标题', status: 'Pending', pinned: 1, pinnedAt: 1700000000000 },
    { ...base, title: '新标题', status: 'Pending', pinned: 0 });
  assert.deepEqual([unpinned, catalog.current.pinned, catalog.current.pinned_at, service.invalidations], [true, 0, null, 2]);
  const repeated = await applySessionBusUpdate.call(service, catalog, 'abc',
    { ...base, title: '新标题', status: 'Pending', pinned: 0 },
    { ...base, title: '新标题', status: 'Pending', pinned: 0 });
  assert.deepEqual([repeated, catalog.runs.length], [false, 2]);
});
test('会话存储与总线不能用变更总数冒充成功数', () => {
  const storeSource = readSource('codebuddy-session-store.js');
  assert.match(storeSource, /const handled = Number\(saved\?\.changed \|\| 0\) \+ Number\(saved\?\.skipped \|\| 0\) \+ Number\(saved\?\.moved \|\| 0\)/);
  assert.doesNotMatch(storeSource, /saved\?\.changed!==changes\.length/);
  assert.doesNotMatch(nativeSource, /if \(current === String\(change\.after\.userId\)\) continue;/);
  assert.match(nativeSource, /return \{changed, skipped, moved:migrationRecords\.length, outcomes:migrationOutcomes\};/);
});
test('CodeDaddy 假退出：清理本产品扩展共享登录文件并写退出标记 不动其它产品', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-shared-auth-'));
  try {
    const file = (name) => path.join(tmp, name);
    const shared = (name, domain) => fs.writeFileSync(file(name), JSON.stringify({ account: { uid: 'u' }, auth: { accessToken: 't', domain } }));
    shared('Tencent-Cloud.genie-ide-cn@codebuddycn.info', 'www.codebuddy.cn');
    shared('Tencent-Cloud.genie-ide-ai@codebuddy.ai.info', 'www.codebuddy.ai');
    fs.writeFileSync(file('workbuddy-desktop.info'), '{}');
    const fn = (name) => { const start = daemonSource.indexOf(`function ${name}(`); return daemonSource.slice(start, daemonSource.indexOf('\n}\n', start) + 2); };
    const sandbox = { fs, path, crypto, process, plat: { extensionAuth: tmp }, PROFILE: { id: 'codebuddy-cn', kind: 'codebuddy', apiHost: 'https://www.codebuddy.cn', authApiHost: 'https://copilot.tencent.com' } };
    vm.createContext(sandbox);
    vm.runInContext(fn('profileAuthHosts') + fn('writeLogoutMarkerForAuth') + fn('clearCodeBuddyOfficialSharedAuthForLogout'), sandbox);
    const lines = [];
    assert.equal(sandbox.clearCodeBuddyOfficialSharedAuthForLogout((line) => lines.push(String(line))), 1);
    assert.deepEqual([
      fs.existsSync(file('Tencent-Cloud.genie-ide-cn@codebuddycn.info')),
      fs.existsSync(file('Tencent-Cloud.genie-ide-cn@codebuddycn.info.logged-out')),
      fs.existsSync(file('Tencent-Cloud.genie-ide-ai@codebuddy.ai.info')),
      fs.existsSync(file('Tencent-Cloud.genie-ide-ai@codebuddy.ai.info.logged-out')),
      fs.existsSync(file('workbuddy-desktop.info')),
    ], [false, true, true, false, true]);
    assert.ok(lines.some((line) => /清理扩展共享登录文件/.test(line)));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
test('CodeDaddy 假退出：先隐藏旧窗口再退出原生登录态 紧接着退出旧客户端 再清文件与状态后重开', () => {
  const branchStart = daemonSource.indexOf('if (codeBuddyNative) return (async () => {');
  const branch = daemonSource.slice(branchStart, daemonSource.indexOf('return (async () => {', branchStart + 40));
  const at = (text) => branch.indexOf(text);
  const hideAt = at('await codeBuddyNative.hideWindows()');
  const logoutAt = at('await codeBuddyNative.logout()');
  assert.ok(hideAt > 0 && logoutAt > hideAt, '清登录态前先隐藏旧窗口 防止用户在旧窗口发起登录');
  const quitAt = branch.indexOf('await quitWorkBuddy();', logoutAt);
  const clearAt = branch.indexOf('clearCodeBuddyOfficialSharedAuthForLogout(log)', logoutAt);
  const stateAt = branch.indexOf('writeCodeBuddyNativeState(logoutUid, true)', clearAt);
  const relaunchAt = branch.indexOf('await relaunchWorkBuddy();', stateAt);
  assert.ok(quitAt > logoutAt && clearAt > quitAt, '退出旧客户端后才清共享文件与状态');
  assert.ok(stateAt > clearAt && relaunchAt > stateAt, '状态落盘后才重新拉起客户端');
  assert.match(nativeSource, /hideWindows:async\(\)=>\{await connect\(\);return setWindowsVisible\(false\);/, '原生模块提供最小化与还原窗口');
  assert.match(nativeSource, /setWindowsVisible\(visible\)[\s\S]{0,900}w\.minimize\(\)/, '最小化旧窗口 不能用 hide 隐藏全部窗口会触发客户端退出');
  assert.doesNotMatch(nativeSource.slice(nativeSource.indexOf('async function setWindowsVisible'), nativeSource.indexOf('async function call(')), /w\.hide\(\)/, '不能用 hide 隐藏全部窗口');
});
