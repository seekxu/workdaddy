'use strict';

// 存储占用统计、清理与面板行为锁。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const clientTemp = require('../../client-temp.js');
const storageUsage = require('../../storage-usage.js');
const { getWorkBuddyLaunchEnv } = require('../../workbuddy-launch-env.js');
const ROOT = path.join(__dirname, '..', '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('scripts/inject.js'), daemonSource = read('scripts/daemon.js');
const MB = 1024 * 1024, DAY = 86400000, NOW_UI = 1764554400000, WB = { id: 'workbuddy-cn', kind: 'workbuddy' };
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));
function tempDir(t, prefix = 'workdaddy-storage-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  return dir;
}
function touch(file, bytes = 0, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  if (mtime) fs.utimesSync(file, mtime, mtime);
}
function linkDir(target, link) {
  try { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); return true; } catch (_) { return false; }
}

test('存储布局与 Windows 启动环境按产品隔离', (t) => {
  const shared = tempDir(t), clientRoot = tempDir(t), userData = tempDir(t), outside = tempDir(t);
  const cn = storageUsage.resolveStorageLayout({ dataDir: shared, profile: { ...WB, dataRoot: clientRoot }, platform: 'win32', sharedDataDir: () => shared });
  assert.equal(cn.modelsDir, path.join(shared, 'models')); assert.equal(cn.syncBackupDir, path.join(shared, 'session-sync-backups')); assert.equal(cn.clientTempSupported, true);
  const codeDir = path.join(shared, 'profiles', 'codebuddy-cn'), codeProfile = { id: 'codebuddy-cn', kind: 'codebuddy', dataRoot: clientRoot, userDataRoot: userData, historyRoot: clientRoot };
  const code = storageUsage.resolveStorageLayout({ dataDir: codeDir, profile: codeProfile, platform: 'win32', sharedDataDir: shared });
  assert.equal(code.modelsDir, path.join(shared, 'models')); assert.equal(code.syncBackupDir, path.join(codeDir, 'session-sync-backups')); assert.deepEqual(plain(code.clientDataRoots).map((item) => item.key), ['dataRoot', 'userDataRoot']);
  assert.equal(storageUsage.resolveStorageLayout({ dataDir: codeDir, profile: { ...WB, dataRoot: clientRoot }, platform: 'darwin', sharedDataDir: shared }).clientTempSupported, false);
  assert.equal(storageUsage.resolveStorageLayout({ dataDir: codeDir, profile: { id: 'codebuddy-cn', customTarget: true }, platform: 'win32', sharedDataDir: shared }).clientTempSupported, false);
  assert.equal(storageUsage.resolveStorageLayout({ dataDir: outside, profile: { ...WB, dataRoot: clientRoot }, platform: 'win32', sharedDataDir: shared }).modelsDir, path.join(outside, 'models'));
  assert.throws(() => storageUsage.resolveStorageLayout({ dataDir: 'relative/path' }), /绝对路径/);
  const envBase = { temp: 'C:\\inherit', TMP: 'C:\\inherit' };
  for (const id of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const env = getWorkBuddyLaunchEnv({ id, dataRoot: clientRoot }, shared, 'win32', envBase), expected = path.join(shared, 'client-tmp', id);
    assert.equal(env.TEMP, expected); assert.equal(env.TMP, expected); assert.equal(env.temp, undefined); assert.equal(fs.statSync(expected).isDirectory(), true);
  }
  assert.deepEqual(getWorkBuddyLaunchEnv({ id: 'codebuddy-cn', dataRoot: clientRoot }, shared, 'darwin', envBase), envBase);
});

test('measureTree 不跟随符号链接，inspectClientData 只读分类', async (t) => {
  const root = tempDir(t), data = path.join(root, 'data'), external = tempDir(t), clientRoot = tempDir(t), clientExt = tempDir(t), shared = tempDir(t);
  touch(path.join(data, 'a.txt'), 100); touch(path.join(data, 'sub', 'b.txt'), 50); touch(path.join(external, 'big.bin'), 4096); assert.equal(linkDir(external, path.join(data, 'link')), true);
  assert.deepEqual(plain(await storageUsage.measureTree(data)), { bytes: 150, files: 2, incomplete: false }); assert.deepEqual(plain(await storageUsage.measureTree(path.join(root, 'missing'))), { bytes: 0, files: 0, incomplete: false });
  const files = { 'projects/a.jsonl': 100, 'projects/nested/b.jsonl': 50, 'history/h.json': 20, 'workbuddy.db': 10, 'workbuddy.db-wal': 5, 'other/x.bin': 30 };
  for (const [name, bytes] of Object.entries(files)) touch(path.join(clientRoot, name), bytes);
  touch(path.join(clientExt, 'ignored.bin'), 999); assert.equal(linkDir(clientExt, path.join(clientRoot, 'linked')), true);
  const layout = storageUsage.resolveStorageLayout({ dataDir: path.join(shared, 'profiles', 'workbuddy-cn'), profile: { ...WB, dataRoot: clientRoot }, platform: 'win32', sharedDataDir: shared });
  const result = await storageUsage.inspectClientData(layout);
  assert.equal(result.readOnly, true); assert.equal(result.files, 6); assert.equal(result.bytes, 215); assert.deepEqual(plain(result.transcripts), { bytes: 185, files: 5 }); assert.deepEqual(plain(result.ancillary), { bytes: 30, files: 1 });
  assert.equal(result.topEntries[0].name, 'projects'); assert.equal(result.topEntries[0].bytes, 150); assert.equal(result.topEntries.some((item) => item.name === 'linked'), false, '顶层占用明细不带符号链接');
});

test('日志与同步备份清理：匿名预览、保留份数与待恢复备份', (t) => {
  const dataDir = tempDir(t), now = Date.parse('2026-12-17T12:00:00Z'), recent = new Date(now - DAY), old = new Date(now - 8 * DAY);
  const logs = { 'daemon.log': [1000, recent], 'daemon.log.1': [200, recent], 'daemon.log.2': [300, recent], 'daemon.log.old': [400, recent], 'daemon.log.bak': [100, recent], 'notes.txt': [50, old], 'update/apply.log': [500, old], 'update/update-debug.log': [600, recent] };
  for (const [name, [bytes, mtime]] of Object.entries(logs)) touch(path.join(dataDir, name), bytes, mtime);
  const external = tempDir(t); touch(path.join(external, 'keep.bin'), 70, old); assert.equal(linkDir(external, path.join(dataDir, 'link.log.old')), true);
  const service = storageUsage.createStorageUsageService({ dataDir, profile: WB, platform: 'win32', sharedDataDir: dataDir, now: () => now });
  const plan = service.previewLogCleanup();
  assert.equal(plan.cleanableCount, 6); assert.equal(plan.cleanableBytes, 2500); assert.equal(plan.totalFiles, 7);
  assert.deepEqual(plain(service.runLogCleanup()), { removed: 6, removedBytes: 2500, skipped: 0 });
  for (const kept of ['daemon.log', 'notes.txt', 'update/update-debug.log']) assert.equal(fs.existsSync(path.join(dataDir, kept)), true);
  assert.equal(fs.statSync(path.join(dataDir, 'daemon.log')).size, 0, '当前日志只清空内容，不删除正在写入的文件');
  for (const gone of ['daemon.log.1', 'daemon.log.2', 'daemon.log.old', 'daemon.log.bak', 'update/apply.log']) assert.equal(fs.existsSync(path.join(dataDir, gone)), false);
  assert.equal(fs.existsSync(path.join(external, 'keep.bin')), true);
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const addBackup = (name, status, hours, bytes = 100) => {
    const dir = path.join(backupRoot, name); fs.mkdirSync(dir, { recursive: true }); if (status !== null) fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ status })); fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(bytes, 2)); const time = new Date(now - hours * 3600000); fs.utimesSync(dir, time, time);
  };
  addBackup('sync-committed', 'committed', 2); addBackup('sync-rolled', 'rolled-back', 3, 200); addBackup('sync-recovery', 'recovery-needed', 4, 300); addBackup('sync-committing', 'committing', 5, 400);
  addBackup('sync-prepared-new', 'prepared', 1, 500); addBackup('sync-nostatus-new', null, 2, 600); addBackup('sync-prepared-old', 'prepared', 40 * 24, 700); addBackup('sync-nostatus-old', null, 50 * 24, 800); fs.writeFileSync(path.join(backupRoot, 'sync-file'), 'not a dir');
  const options = { now, keepCount: 1, maxAgeDays: 30 }, preview = storageUsage.previewSyncBackupCleanup(dataDir, options);
  assert.equal(preview.cleanableCount, 5); assert.equal(preview.keepCount, 1); assert.equal(preview.maxAgeDays, 30);
  const run = storageUsage.runSyncBackupCleanup(dataDir, options);
  assert.equal(run.removed, 5); assert.equal(run.removedBytes, preview.cleanableBytes); assert.equal(run.retainedRecovery, 2);
  for (const kept of ['sync-recovery', 'sync-committing', 'sync-prepared-new', 'sync-file']) assert.equal(fs.existsSync(path.join(backupRoot, kept)), true);
  for (const gone of ['sync-committed', 'sync-rolled', 'sync-nostatus-new', 'sync-nostatus-old', 'sync-prepared-old']) assert.equal(fs.existsSync(path.join(backupRoot, gone)), false);
});

test('客户端临时文件按产品前缀扫描、匿名预览并按 7 天截止清理', async (t) => {
  const dataDir = tempDir(t), sys = tempDir(t), now = Date.now(), old = new Date(now - 10 * DAY), fresh = new Date(now - DAY);
  const sysEntries = [['codebuddy-old', 1200, old, true], ['codebuddy-update-1', 900, old, true], ['codebuddy-fresh', 300, fresh, true], ['workbuddy-old', 700, old, true], ['unrelated-old', 500, old, true], ['codebuddy-old-file.tmp', 50, old, false]];
  for (const [name, bytes, mtime, dir] of sysEntries) { const full = path.join(sys, name); if (dir) { touch(path.join(full, 'cache.bin'), bytes, mtime); fs.utimesSync(full, mtime, mtime); } else touch(full, bytes, mtime); }
  const codeProfile = { id: 'codebuddy-cn', kind: 'codebuddy' };
  const code = await clientTemp.inspectClientTemp(dataDir, codeProfile, 'win32', { systemTempDir: sys });
  assert.equal(code.bytes, 2450); assert.equal(code.files, 4); assert.equal(code.cleanableCount, 2); assert.equal(code.cleanableBytes, 1250);
  assert.equal(code.protectedBytes, 900, '官方客户端更新缓存单独计为受保护占用');
  assert.equal(code.recentBytes, 300, '未满保留期的临时文件单独计为近期占用');
  assert.doesNotMatch(JSON.stringify(code), /codebuddy-old|workbuddy-old|Setup\.exe/);
  const wb = await clientTemp.inspectClientTemp(dataDir, WB, 'win32', { systemTempDir: sys }); assert.equal(wb.bytes, 700); assert.equal(wb.cleanableCount, 1);
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  touch(path.join(root, 'old-a', 'x.bin'), 300, old); fs.utimesSync(path.join(root, 'old-a'), old, old); touch(path.join(root, 'old-b.bin'), 200, new Date(now - 8 * DAY)); touch(path.join(root, 'fresh.bin'), 900, fresh);
  const preview = plain(await clientTemp.previewClientTempCleanup(dataDir, WB, { platform: 'win32', systemTempDir: sys }));
  assert.equal(preview.cleanableCount, 3); assert.equal(preview.cleanableBytes, 1200); assert.equal(preview.totalBytes, 2100); assert.doesNotMatch(JSON.stringify(preview), /old-a|old-b|workbuddy-old/); assert.equal(fs.existsSync(path.join(root, 'old-a')), true);
  const run = plain(await clientTemp.runClientTempCleanup(dataDir, WB, { platform: 'win32', systemTempDir: sys }));
  assert.equal(run.removed, 3); assert.equal(run.removedBytes, 1200); assert.equal(run.skipped, 0); assert.equal(fs.existsSync(path.join(root, 'old-a')), false); assert.equal(fs.existsSync(path.join(root, 'old-b.bin')), false); assert.equal(fs.existsSync(path.join(sys, 'workbuddy-old')), false);
  for (const kept of [path.join(root, 'fresh.bin'), path.join(sys, 'codebuddy-old'), path.join(sys, 'codebuddy-update-1'), path.join(sys, 'unrelated-old')]) assert.equal(fs.existsSync(kept), true);
  assert.equal(fs.existsSync(path.join(dataDir, '.client-temp-cleanup-workbuddy-cn.lock')), false);
  const settings = plain(clientTemp.readClientTempSettings(dataDir, WB, 'win32'));
  assert.equal(settings.pending, false); assert.equal(settings.lastResult.removedEntries, 3); assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, codeProfile, 'win32')), { supported: true, retentionDays: 7, pending: false, lastResult: null });
});

test('临时文件待清理请求跨启动续清，预算耗尽保留请求，损坏设置报错', async (t) => {
  const dataDir = tempDir(t), sys = tempDir(t), root = path.join(dataDir, 'client-tmp', 'workbuddy-cn'), now = Date.now(), stateFile = path.join(dataDir, 'client-temp-cleanup-workbuddy-cn.json');
  touch(path.join(root, 'old30.bin'), 30, new Date(now - 30 * DAY)); touch(path.join(root, 'old25.bin'), 20, new Date(now - 25 * DAY));
  clientTemp.requestClientTempCleanup(dataDir, WB, true, 'win32');
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), requestedAt: now - 20 * DAY }));
  const pendingView = await clientTemp.inspectClientTemp(dataDir, WB, 'win32', { systemTempDir: sys });
  assert.equal(pendingView.pending, true); assert.equal(pendingView.cleanableCount, 1, '已安排清理后按请求时间减 7 天判断过期');
  clientTemp.requestClientTempCleanup(dataDir, WB, true, 'win32');
  const requested = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  for (const name of ['second-a.bin', 'second-b.bin', 'second-c.bin']) touch(path.join(root, name), 100, new Date(requested.requestedAt - 9 * DAY));
  let tick = 0;
  const runWith = (values) => clientTemp.runPendingClientTempCleanup(dataDir, WB, { platform: 'win32', isStopped: () => true, deleteBudgetMs: 100, systemTempDir: sys, clock: values ? () => values[Math.min(tick++, values.length - 1)] : undefined });
  const expired = await runWith([1000, 2000]);
  assert.equal(expired.remaining, 5); assert.equal(expired.removedEntries, 0); assert.equal(expired.incomplete, true); assert.equal(fs.existsSync(path.join(dataDir, '.client-temp-cleanup-workbuddy-cn.lock')), false);
  const afterExpired = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterExpired.pending, true); assert.equal(afterExpired.id, requested.id); assert.equal(afterExpired.requestedAt, requested.requestedAt); assert.equal(afterExpired.lastResult.remaining, 5); assert.equal(afterExpired.lastResult.finishedAt, 0);
  const finished = await runWith(null);
  assert.equal(finished.removedEntries, 5); assert.equal(finished.remaining, undefined); assert.deepEqual(fs.readdirSync(root), []);
  const finalState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(finalState.pending, false); assert.equal(finalState.lastResult.remaining, 0); assert.ok(finalState.lastResult.finishedAt > 0);
  assert.equal((await clientTemp.runPendingClientTempCleanup(dataDir, WB, { platform: 'win32', systemTempDir: sys })).skipped, 'not-requested');
  const corruptDir = tempDir(t); fs.writeFileSync(path.join(corruptDir, 'client-temp-cleanup-workbuddy-cn.json'), '{bad');
  assert.throws(() => clientTemp.readClientTempSettings(corruptDir, WB, 'win32'), /临时文件清理设置无法读取/);
  assert.throws(() => clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn', customTarget: true }, true, 'win32'), /仅 Windows 支持布尔值清理请求/);
});

test('存储统计服务后台扫描、缓存与清理刷新对应分类', async (t) => {
  const dataDir = tempDir(t), clientRoot = tempDir(t), systemTemp = tempDir(t), now = Date.parse('2026-12-17T12:00:00Z'), old = new Date(Date.now() - 10 * DAY);
  touch(path.join(dataDir, 'daemon.log'), 3); touch(path.join(dataDir, 'daemon.log.1'), 9);
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  for (const [name, status, bytes] of [['sync-committed', 'committed', 100], ['sync-recovery', 'recovery-needed', 0]]) {
    const dir = path.join(backupRoot, name); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ status })); if (bytes) fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(bytes, 3));
  }
  touch(path.join(dataDir, 'models', 'm1.bin'), 40); touch(path.join(dataDir, 'shared-pool-backup', 'p.bin'), 60); touch(path.join(clientRoot, 'projects', 'a.jsonl'), 80); touch(path.join(clientRoot, 'other', 'o.bin'), 20);
  const tempRoot = path.join(dataDir, 'client-tmp', 'workbuddy-cn'); touch(path.join(tempRoot, 'old.tmp'), 50, old); touch(path.join(tempRoot, 'fresh.tmp'), 7);
  const options = { dataDir, platform: 'win32', systemTempDir: systemTemp, sharedDataDir: () => dataDir, now: () => now, statfsSync: () => ({ bsize: 4096, blocks: 1000, bavail: 400 }), profile: { ...WB, dataRoot: clientRoot, capabilities: { clientTempCleanup: true } } };
  const service = storageUsage.createStorageUsageService(options), initial = service.getOverview({});
  assert.equal(initial.refreshing, true); assert.equal(initial.categories.logs.scanning, true); assert.equal(initial.categories.clientTemp.scanning, true);
  await service.refresh();
  const overview = plain(service.getOverview({})); assert.equal(overview.refreshing, false); assert.deepEqual(overview.disk, { totalBytes: 4096000, freeBytes: 1638400 });
  assert.equal(overview.categories.logs.cleanableCount, 2); assert.equal(overview.categories.logs.cleanableBytes, 12); assert.equal(overview.categories.backups.cleanableCount, 1); assert.equal(overview.categories.backups.sync.recoveryCount, 1);
  assert.equal(overview.categories.clientData.readOnly, true); assert.equal(overview.categories.clientTemp.cleanableBytes, 50); assert.equal(service.previewLogCleanup().cleanableBytes, 12); assert.equal(service.previewSyncBackupCleanup().cleanableCount, 1);
  fs.writeFileSync(path.join(clientRoot, 'projects', 'a.jsonl'), Buffer.alloc(180, 4));
  await service.refresh('clientData');
  assert.equal(plain(service.getOverview()).categories.clientData.bytes, 200, '手动刷新必须绕过父目录 mtime 缓存重新统计原地增长的文件');
  fs.writeFileSync(path.join(clientRoot, 'projects', 'a.jsonl'), Buffer.alloc(220, 5));
  service.getOverview({ refresh: true });
  await service.refresh('clientData');
  assert.equal(plain(service.getOverview()).categories.clientData.bytes, 240, '刷新入口同样不能复用旧缓存');
  assert.deepEqual(plain(service.runLogCleanup()), { removed: 2, removedBytes: 12, skipped: 0 }); assert.equal(service.runSyncBackupCleanup().removed, 1);
  await service.refresh();
  const after = plain(service.getOverview({}));
  assert.equal(after.categories.logs.cleanableCount, 0); assert.equal(after.categories.backups.cleanableCount, 0); assert.equal(after.categories.backups.sync.recoveryCount, 1);
  const cacheFile = path.join(dataDir, 'storage-usage-cache.json'); assert.ok(fs.existsSync(cacheFile));
  const restarted = storageUsage.createStorageUsageService(options), cached = plain(restarted.getOverview({}));
  assert.equal(cached.refreshing, false, '缓存命中时不应等待后台扫描'); assert.equal(cached.categories.logs.cleanableCount, 0); assert.equal(restarted.previewLogCleanup().cleanableCount, 0);
  fs.writeFileSync(cacheFile, '{bad'); assert.equal(storageUsage.createStorageUsageService(options).getOverview({}).refreshing, true, '损坏缓存不影响重新统计');
  const noDisk = storageUsage.createStorageUsageService({ ...options, statfsSync: () => { throw new Error('ENOSYS'); } }); await noDisk.refresh(); assert.equal(plain(noDisk.getOverview()).disk, null);
});

test('CodeDaddy 多根目录独立统计，清理摘要与磁盘信息按契约返回', async (t) => {
  const dataDir = tempDir(t), systemTemp = tempDir(t), dataRoot = tempDir(t), userDataRoot = tempDir(t), historyRoot = tempDir(t), old = new Date(Date.now() - 10 * DAY);
  touch(path.join(dataRoot, 'projects', 'a.jsonl'), 100); touch(path.join(dataRoot, 'codebuddy.db'), 5); touch(path.join(userDataRoot, 'User', 'settings.json'), 40); touch(path.join(historyRoot, 'h.json'), 10);
  touch(path.join(dataDir, 'daemon.log.1'), 9); touch(path.join(dataDir, 'client-tmp', 'codebuddy-cn', 'old.tmp'), 60, old); touch(path.join(systemTemp, 'codebuddy-old.tmp'), 70, old); touch(path.join(systemTemp, 'workbuddy-old.tmp'), 90, old);
  const profile = { id: 'codebuddy-cn', kind: 'codebuddy', dataRoot, userDataRoot, historyRoot, capabilities: { clientTempCleanup: true } };
  const create = () => storageUsage.createStorageUsageService({ dataDir, profile, platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir, now: () => NOW_UI, statfsSync: () => ({ bsize: 4096, blocks: 1000, bavail: 400 }) });
  const service = create(); await service.refresh();
  const first = plain(service.getOverview());
  assert.equal(first.categories.clientData.bytes, 155); assert.deepEqual(first.categories.clientData.transcripts, { bytes: 105, files: 2 }); assert.deepEqual(first.categories.clientData.ancillary, { bytes: 50, files: 2 });
  assert.deepEqual(first.categories.clientData.roots.map((item) => item.key), ['dataRoot', 'userDataRoot', 'historyRoot']); assert.equal(first.categories.clientTemp.cleanableBytes, 130, '只统计 CodeDaddy 前缀的临时项');
  service.runLogCleanup(); assert.equal(plain(create().getOverview()).categories.logs.lastResult.at, NOW_UI, '重启后恢复上次清理摘要');
  fs.writeFileSync(path.join(dataDir, 'storage-cleanup-state.json'), '{broken');
  assert.equal(plain(create().getOverview()).categories.logs.lastResult, null, '损坏的摘要文件按无记录处理');
});

test('每日自动清理开关：按日幂等运行，只清理启用分类并能持久化', (t) => {
  const dataDir = tempDir(t), now = Date.parse('2026-12-17T12:00:00Z'), old = new Date(now - 40 * DAY);
  touch(path.join(dataDir, 'daemon.log.1'), 9, old);
  for (const [name, ageDays] of [['sync-old', 40], ['sync-older', 50]]) {
    const dir = path.join(dataDir, 'session-sync-backups', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ status: 'committed' }));
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(100, 1));
    const time = new Date(now - ageDays * DAY); fs.utimesSync(dir, time, time);
  }
  const create = () => storageUsage.createStorageUsageService({
    dataDir, profile: WB, platform: 'win32', sharedDataDir: dataDir, now: () => now,
  });
  const service = create();
  assert.deepEqual(plain(service.getOverview().autoCleanup), { logs: false, backups: false, lastRunDate: '' });
  assert.deepEqual(plain(service.runAutoCleanup()), { skipped: 'disabled', logs: null, backups: null });
  assert.throws(() => service.setAutoCleanup({ logs: 'yes' }), /自动清理设置无效/);
  assert.throws(() => service.setAutoCleanup(null), /自动清理设置无效/);
  assert.deepEqual(plain(service.setAutoCleanup({ logs: true, backups: false })), { logs: true, backups: false, lastRunDate: '' });
  const logsRun = service.runAutoCleanup();
  assert.equal(logsRun.logs.removed, 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'daemon.log.1')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'session-sync-backups', 'sync-older')), true, '未启用旧备份清理时不能删除备份');
  assert.equal(service.runAutoCleanup().skipped, 'already-ran', '同一天重复调用必须跳过');
  const restarted = create();
  assert.equal(plain(restarted.getOverview().autoCleanup).logs, true);
  assert.equal(restarted.runAutoCleanup().skipped, 'already-ran', '跨重启仍按日期幂等');
  assert.deepEqual(plain(restarted.setAutoCleanup({ backups: true })), { logs: true, backups: true, lastRunDate: '2026-12-17' });
  const forced = restarted.runAutoCleanup({ force: true });
  assert.equal(forced.backups.removed, 2);
  assert.equal(fs.existsSync(path.join(dataDir, 'session-sync-backups', 'sync-old')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'session-sync-backups', 'sync-older')), false);
});

function uiEl() {
  return { textContent: '', innerHTML: '', className: '', disabled: false, style: {}, handlers: {}, children: [], addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }, removeEventListener() {}, click() { for (const fn of this.handlers.click || []) fn({ stopPropagation() {}, target: this }); }, focus() {}, appendChild(node) { this.children.push(node); return node; }, remove() {} };
}
function overviewFixture(overrides = {}) {
  const base = {
    clientTemp: { supported: true, scanning: false, updatedAt: NOW_UI, pending: false, bytes: 4 * MB, cleanableBytes: MB, cleanableCount: 1, protectedBytes: 2 * MB, recentBytes: MB, cleanableItems: [], lastResult: null, retentionDays: 7, files: 3, error: null },
    logs: { bytes: 5 * MB, files: 10, cleanableBytes: 2 * MB, cleanableCount: 2, scanning: false, updatedAt: NOW_UI, error: null },
    backups: { bytes: 7 * MB, files: 20, cleanableBytes: 3 * MB, cleanableCount: 3, sync: { recoveryBytes: 0 }, pool: { bytes: 2 * MB, files: 2 }, models: { bytes: MB, files: 1 }, scanning: false, updatedAt: NOW_UI, error: null },
    clientData: { bytes: 9 * MB, files: 30, transcripts: { bytes: 6 * MB, files: 20 }, ancillary: { bytes: 3 * MB, files: 10 }, topEntries: [{ name: 'binaries', bytes: 2 * MB, files: 4 }, { name: 'plugins', bytes: MB, files: 2 }], readOnly: true, scanning: false, updatedAt: NOW_UI, error: null },
  };
  const categories = {}; for (const key of Object.keys(base)) categories[key] = { ...base[key], ...(overrides[key] || {}) };
  return { ok: true, profile: { id: 'workbuddy-cn', kind: 'workbuddy' }, updatedAt: overrides.updatedAt === undefined ? NOW_UI : overrides.updatedAt, refreshing: overrides.refreshing === true, cleanableBytes: overrides.cleanableBytes === undefined ? 6 * MB : overrides.cleanableBytes, disk: overrides.disk === undefined ? { totalBytes: 100 * MB, freeBytes: 40 * MB } : overrides.disk, autoCleanup: overrides.autoCleanup === undefined ? { logs: false, backups: false, lastRunDate: '' } : overrides.autoCleanup, categories };
}
function uiHarness(options = {}) {
  const ids = ['wbs-storage-card', 'wbs-storage-refresh', 'wbs-storage-total', 'wbs-storage-split', 'wbs-storage-disk', 'wbs-storage-auto', 'wbs-storage-auto-logs', 'wbs-storage-auto-backups', 'wbs-storage-breakdown', 'wbs-storage-bar', 'wbs-storage-seg-temp', 'wbs-storage-seg-logs', 'wbs-storage-seg-backups', 'wbs-storage-seg-client', 'wbs-storage-status', 'wbs-storage-client-data', 'wbs-storage-client-status', 'wbs-storage-client-detail', 'wbs-storage-client-val', 'wbs-storage-client-retry', 'wbs-storage-goto-sessions', 'wbs-storage-open-client-dir'];
  const elements = {}, rows = {}; for (const id of ids) elements[id] = uiEl();
  for (const kind of ['temp', 'logs', 'backups']) {
    const row = rows[kind] = { row: uiEl(), sub: uiEl(), val: uiEl(), retry: uiEl(), clean: uiEl() };
    row.retry.style.display = 'none'; row.clean.disabled = true; row.clean.textContent = '清理'; row.val.textContent = '计算中';
    for (const key of ['row', 'sub', 'val', 'clean', 'retry']) elements[`wbs-storage-row-${kind}-${key}`] = row[key];
  }
  elements['wbs-storage-total'].textContent = '计算中'; elements['wbs-storage-refresh'].className = 'wbs-storage-refresh'; elements['wbs-storage-breakdown'].style.display = 'none'; elements['wbs-storage-status'].style.display = 'none'; elements['wbs-storage-client-retry'].style.display = 'none'; elements['wbs-storage-client-val'].textContent = '计算中';
  const card = { querySelector: (selector) => elements[selector.replace(/^#/, '')] || null };
  const calls = { api: [], toasts: [], confirms: [], disposers: [], timers: [], cleared: [], tabs: [], intervals: [], clearedIntervals: [] };
  const sandbox = {
    pcPane: { querySelector: (selector) => (selector === '#wbs-storage-card' ? card : null) }, root: {}, document: { hidden: false, createElement: () => uiEl(), body: { appendChild() {} } },
    applyI18n() {}, wbsCleanupTr: (value) => value, wbsFormatListTime: (ms) => (ms ? '2026/12/01 10:00' : ''), wbsConfirm: (opts) => calls.confirms.push(opts), toast: (msg, isError) => calls.toasts.push({ msg, isError }),
    registerDisposer: (fn) => calls.disposers.push(fn), switchTab: (name) => calls.tabs.push(name), Date: { now: () => NOW_UI },
    setTimeout: (fn, ms) => { calls.timers.push({ id: calls.timers.length + 1, fn, ms }); return calls.timers.length; }, clearTimeout: (id) => { calls.cleared.push(id); }, setInterval: (fn, ms) => { calls.intervals.push({ id: calls.intervals.length + 1, fn, ms }); return calls.intervals.length; }, clearInterval: (id) => { calls.clearedIntervals.push(id); },
    api: (url, opts) => { const request = { url, method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null }; calls.api.push(request); try { return Promise.resolve(options.onApi ? options.onApi(request, calls) : overviewFixture()); } catch (error) { return Promise.reject(error); } },
    Promise, JSON, Number, String, Array, Object, Error, Math,
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('function wireStorageUsage() {'), end = injectSource.indexOf('function wireClientLaunchSettings() {', start);
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'inject-storage-usage.js' });
  return { sandbox, calls, elements, rows };
}
const apiCalls = (harness, url) => harness.calls.api.filter((item) => item.url === url);

test('存储占用卡渲染合计与分段，三类清理先预览再确认', async () => {
  const h = uiHarness({ onApi: (request) => {
    if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
    if (request.body && request.body.preview) return { ok: true, preview: true, items: [{ bytes: 1536, modifiedAt: NOW_UI }], cleanableCount: 12, cleanableBytes: 2 * MB };
    if (request.url === '/api/storage/auto-cleanup') return { ok: true, autoCleanup: { logs: true, backups: false, lastRunDate: '' } };
    return { ok: true, removed: 2, removedBytes: 2 * MB, skipped: request.url.includes('logs') ? 0 : 1 };
  } });
  h.sandbox.wireStorageUsage(); await flush();
  assert.equal(h.elements['wbs-storage-auto-logs'].disabled, false); assert.equal(h.elements['wbs-storage-auto-logs'].checked, false);
  h.elements['wbs-storage-auto-logs'].checked = true; h.elements['wbs-storage-auto-logs'].handlers.change[0]();
  await flush();
  const autoCall = apiCalls(h, '/api/storage/auto-cleanup')[0];
  assert.deepEqual(autoCall.body, { logs: true, backups: false });
  assert.equal(h.calls.api[0].url, '/api/storage/overview'); assert.equal(h.elements['wbs-storage-total'].textContent, '25.0 MB'); assert.equal(h.elements['wbs-storage-split'].textContent, 'WorkDaddy 管理数据 16.0 MB 官方客户端 9.0 MB'); assert.equal(h.elements['wbs-storage-disk'].textContent, '磁盘剩余 40.0 MB 共 100.0 MB 已用 60%');
  assert.equal(h.rows.temp.sub.textContent, '可清理 1.0 MB 共 1 项 总计 3 个文件 保留客户端更新缓存 2.0 MB 未满 7 天保留 1.0 MB');
  assert.equal(h.rows.logs.sub.textContent, '可清理 2.0 MB 共 2 项 总计 10 个文件');
  assert.equal(h.rows.backups.sub.textContent, '可清理 3.0 MB 共 3 项 总计 20 个文件 恢复备份 2.0 MB 保留 模型 1.0 MB 保留');
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '只读统计'); assert.equal(h.elements['wbs-storage-client-detail'].textContent, '会话转录 6.0 MB 客户端程序与缓存 3.0 MB');
  assert.match(h.elements['wbs-storage-client-detail'].title, /binaries 2\.0 MB/);
  h.elements['wbs-storage-goto-sessions'].click(); assert.deepEqual(h.calls.tabs, ['sessions'], '客户端数据只读，按钮只负责跳转会话页');
  h.elements['wbs-storage-open-client-dir'].click(); await flush(); assert.deepEqual(apiCalls(h, '/api/storage/open-client-dir').map((item) => item.method), ['POST']);
  assert.equal(h.elements['wbs-storage-seg-temp'].style.width, '16.00%'); assert.equal(h.elements['wbs-storage-seg-logs'].style.width, '20.00%'); assert.equal(h.elements['wbs-storage-seg-backups'].style.width, '28.00%'); assert.equal(h.elements['wbs-storage-seg-client'].style.width, '36.00%');
  h.rows.logs.clean.click(); await flush();
  assert.equal(h.rows.logs.clean.textContent, '清理'); assert.deepEqual(apiCalls(h, '/api/storage/logs/cleanup')[0].body, { preview: true });
  const logConfirm = h.calls.confirms[0];
  assert.equal(logConfirm.title, '清理日志'); assert.deepEqual(Array.from(logConfirm.lines), ['清空当前日志并清理旧轮转日志和过期更新日志', '本次可清理 12 项 共 2.0 MB']); assert.equal(logConfirm.list[0].title, '日志文件 1'); assert.equal(logConfirm.listMore, '仅列出前 1 个 共 12 个');
  logConfirm.onCancel(); assert.equal(apiCalls(h, '/api/storage/logs/cleanup').length, 1);
  h.rows.logs.clean.click(); await flush(); h.calls.confirms[1].onConfirm(); await flush();
  assert.deepEqual(apiCalls(h, '/api/storage/logs/cleanup').filter((item) => item.body.confirm === true)[0].body, { confirm: true }); assert.deepEqual(h.calls.toasts[0], { msg: '已清理 2 个日志文件 释放 2.0 MB', isError: false }); assert.equal(h.calls.api[h.calls.api.length - 1].url, '/api/storage/overview?refresh=1');
  h.rows.backups.clean.click(); await flush(); assert.deepEqual(apiCalls(h, '/api/storage/backups/cleanup')[0].body, { preview: true, keepCount: 1, maxAgeDays: 30 });
  h.rows.temp.clean.click(); await flush(); assert.deepEqual(apiCalls(h, '/api/storage/client-temp/cleanup')[0].body, { preview: true }); assert.equal(h.calls.confirms[3].title, '清理临时文件'); assert.equal(h.calls.confirms[3].lines[2], '本次可清理 12 项 共 2.0 MB');
  h.calls.confirms[3].onConfirm(); await flush(); assert.deepEqual(h.calls.toasts[1], { msg: '已清理 2 个临时项目 释放 2.0 MB 跳过 1 个', isError: false });
});

test('没有可清理项时清理按钮禁用并展示保留原因', async () => {
  const h = uiHarness({ onApi: (request) => {
    if (request.url === '/api/storage/overview' || request.url.startsWith('/api/storage/overview')) {
      return overviewFixture({
        clientTemp: { bytes: 600 * MB, files: 32, cleanableBytes: 0, cleanableCount: 0, protectedBytes: 580 * MB, recentBytes: 20 * MB, retentionDays: 7 },
        logs: { bytes: 100 * 1024, files: 4, cleanableBytes: 100 * 1024, cleanableCount: 4 },
        backups: { bytes: 0.4 * MB, files: 3, cleanableBytes: 0, cleanableCount: 0, pool: { bytes: 0.4 * MB, files: 3 }, models: { bytes: 0, files: 0 }, sync: { recoveryBytes: 0 } },
      });
    }
    return { ok: true };
  } });
  h.sandbox.wireStorageUsage(); await flush();
  assert.equal(h.rows.temp.clean.disabled, true);
  assert.equal(h.rows.temp.clean.title, '暂无可清理项');
  assert.match(h.rows.temp.sub.textContent, /总计 32 个文件 保留客户端更新缓存 580\.0 MB 未满 7 天保留 20\.0 MB/);
  assert.equal(h.rows.logs.clean.disabled, false);
  assert.equal(h.rows.backups.clean.disabled, true);
  assert.match(h.rows.backups.sub.textContent, /恢复备份 0\.4 MB 保留/);
});

test('后台刷新轮询、自动刷新与单项重试可恢复，销毁清理定时器', async () => {
  const h = uiHarness({ onApi: () => overviewFixture({ refreshing: true, updatedAt: 0, clientTemp: { scanning: true, updatedAt: 0 }, logs: { scanning: true, updatedAt: 0 }, backups: { scanning: true, updatedAt: 0 }, clientData: { scanning: true, updatedAt: 0 } }) });
  h.sandbox.wireStorageUsage(); await flush();
  assert.equal(h.elements['wbs-storage-total'].textContent, '计算中'); assert.equal(h.rows.logs.clean.disabled, true); assert.equal(h.calls.timers.length, 1); assert.equal(h.calls.timers[0].ms, 400);
  h.calls.disposers[0](); assert.deepEqual(h.calls.cleared, [1]); const requestCount = h.calls.api.length; h.calls.timers[0].fn(); await flush(); assert.equal(h.calls.api.length, requestCount, '销毁后轮询不再请求');
  const auto = uiHarness(); auto.sandbox.wireStorageUsage(); await flush(); assert.equal(auto.calls.intervals[0].ms, 30000); auto.calls.intervals[0].fn(); await flush(); assert.equal(auto.calls.api[auto.calls.api.length - 1].url, '/api/storage/overview');
  auto.sandbox.document.hidden = true; const beforeHidden = auto.calls.api.length; auto.calls.intervals[0].fn(); await flush(); assert.equal(auto.calls.api.length, beforeHidden); auto.calls.disposers[0](); assert.deepEqual(auto.calls.clearedIntervals, [1]);
  let phase = 0;
  const failing = uiHarness({ onApi: (request) => request.url.includes('category=logs') ? (phase = 1, overviewFixture({ refreshing: true, updatedAt: 0, logs: { scanning: true, updatedAt: 0 } })) : phase === 1 ? (phase = 2, overviewFixture()) : overviewFixture({ updatedAt: 0, logs: { bytes: 0, cleanableBytes: 0, cleanableCount: 0, scanning: false, updatedAt: 0, error: '读取失败' } }) });
  failing.sandbox.wireStorageUsage(); await flush();
  assert.equal(failing.rows.logs.val.textContent, '统计失败'); assert.equal(failing.rows.logs.retry.style.display, '');
  failing.rows.logs.retry.click(); assert.equal(failing.calls.api[failing.calls.api.length - 1].url, '/api/storage/overview?refresh=1&category=logs');
  await flush(); failing.calls.timers[0].fn(); await flush(); assert.equal(failing.rows.logs.val.textContent, '5.0 MB'); assert.equal(failing.rows.logs.retry.style.display, 'none');
});

function routeBlock() {
  const start = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/client-temp') {"), end = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/client-launch-settings') {", start);
  assert.ok(start > 0 && end > start, '存储与临时文件路由源码必须可定位'); return daemonSource.slice(start, end);
}
function routeStubs(overrides = {}) {
  const calls = { requestClientTempCleanup: [], refresh: [], getOverview: [] };
  const storageUsage = {
    getClientTemp: (opts) => { calls.getClientTemp = opts; return { supported: true, bytes: 5 }; }, getOverview: (opts) => { calls.getOverview.push(opts); return { profile: WB, updatedAt: 1, refreshing: false, categories: {} }; },
    refresh: (key) => { calls.refresh.push(key); return Promise.resolve(); }, previewLogCleanup: () => { calls.previewLogCleanup = (calls.previewLogCleanup || 0) + 1; return { items: [], cleanableCount: 1, cleanableBytes: 3 }; },
    runLogCleanup: () => { calls.runLogCleanup = (calls.runLogCleanup || 0) + 1; return { removed: 1, removedBytes: 3, skipped: 0 }; }, previewSyncBackupCleanup: (opts) => { calls.previewBackup = opts; return { items: [], cleanableCount: 1, cleanableBytes: 4 }; },
    runSyncBackupCleanup: (opts) => { calls.runBackup = opts; return { removed: 1, removedBytes: 4, skipped: 0 }; }, setAutoCleanup: (body) => { calls.setAutoCleanup = body; return { logs: !!body.logs, backups: !!body.backups, lastRunDate: '' }; },
    previewClientTempCleanup: () => Promise.resolve({ supported: true, cleanableCount: 1, cleanableBytes: 5, items: [] }),
    runClientTempCleanup: () => Promise.resolve({ removed: 1, removedBytes: 5, skipped: 0 }), ...overrides,
  };
  return { storageUsage, calls };
}
async function callRoute(context, { method, path: pathname, body, profile, platform }) {
  const url = new URL('http://127.0.0.1:47832' + pathname), records = [], json = (res, code, obj) => { records.push({ code, obj }); return code; }, sandbox = { URL }; vm.createContext(sandbox);
  const block = vm.runInContext(`(async function (p, req, res, url, json, readBody, storageUsage, PROFILE, DATA_DIR, requestClientTempCleanup, process) {\n${routeBlock()}\n})`, sandbox, { filename: 'daemon-storage-routes.js' });
  await block(url.pathname, { method, headers: {} }, {}, url, json, () => Promise.resolve(body === undefined ? {} : body), context.storageUsage, profile || { id: 'workbuddy-cn', capabilities: { clientTempCleanup: true } }, 'C:\\data', (dataDir, activeProfile, pending) => { if (context.calls) context.calls.requestClientTempCleanup.push({ dataDir, pending }); return { supported: true, pending }; }, { platform: platform || 'win32' });
  assert.equal(records.length, 1, '路由必须恰好返回一次响应'); return { code: records[0].code, body: plain(records[0].obj) };
}

test('临时文件与存储清理路由校验参数并位于统一鉴权之后', async () => {
  let stub = routeStubs(), out = await callRoute(stub, { method: 'GET', path: '/api/client-temp?refresh=1' });
  assert.equal(out.code, 200); assert.deepEqual(plain(stub.calls.getClientTemp), { refresh: true });
  out = await callRoute(routeStubs(), { method: 'GET', path: '/api/client-temp', profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: false } } }); assert.equal(out.code, 400);
  out = await callRoute(routeStubs({ getClientTemp: () => ({ supported: true, error: '坏设置', updatedAt: 0 }) }), { method: 'GET', path: '/api/client-temp' }); assert.equal(out.code, 500); assert.equal(out.body.error, '无法统计临时文件 请检查目录权限后重试');
  stub = routeStubs(); out = await callRoute(stub, { method: 'POST', path: '/api/client-temp', body: { pending: true } }); assert.equal(out.code, 200); assert.deepEqual(stub.calls.requestClientTempCleanup, [{ dataDir: 'C:\\data', pending: true }]);
  assert.equal((await callRoute(stub, { method: 'POST', path: '/api/client-temp', body: { pending: true }, platform: 'darwin' })).code, 400); assert.equal((await callRoute(stub, { method: 'POST', path: '/api/client-temp', body: {} })).code, 400);
  stub = routeStubs(); out = await callRoute(stub, { method: 'GET', path: '/api/storage/overview?refresh=1&category=logs' }); assert.equal(out.code, 200); assert.deepEqual(stub.calls.refresh, ['logs']); assert.deepEqual(plain(stub.calls.getOverview), [{ refresh: false }]);
  stub = routeStubs(); await callRoute(stub, { method: 'GET', path: '/api/storage/overview?refresh=1&category=bad' }); assert.deepEqual(stub.calls.refresh, []); assert.deepEqual(plain(stub.calls.getOverview), [{ refresh: true }]);
  stub = routeStubs(); out = await callRoute(stub, { method: 'POST', path: '/api/storage/auto-cleanup', body: { logs: true } }); assert.equal(out.code, 200); assert.equal(out.body.autoCleanup.logs, true); assert.deepEqual(plain(stub.calls.setAutoCleanup), { logs: true });
  assert.equal((await callRoute(routeStubs({ setAutoCleanup: () => { throw new Error('自动清理设置无效'); } }), { method: 'POST', path: '/api/storage/auto-cleanup', body: { logs: 'x' } })).code, 400);
  stub = routeStubs(); assert.equal((await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: {} })).code, 400);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { preview: true } }); assert.equal(out.body.preview, true); assert.equal(stub.calls.previewLogCleanup, 1); assert.equal(stub.calls.runLogCleanup, undefined);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { confirm: true } }); assert.equal(out.body.removed, 1); assert.equal(stub.calls.runLogCleanup, 1);
  for (const keepCount of [1.5, -1, 101, null]) assert.equal((await callRoute(stub, { method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, keepCount } })).code, 400);
  assert.equal((await callRoute(stub, { method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, maxAgeDays: 0 } })).code, 400); assert.equal(stub.calls.previewBackup, undefined);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, keepCount: 2, maxAgeDays: 7 } }); assert.equal(out.code, 200); assert.deepEqual(plain(stub.calls.previewBackup), { keepCount: 2, maxAgeDays: 7 });
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/backups/cleanup', body: { confirm: true } }); assert.equal(out.body.removed, 1); assert.deepEqual(plain(stub.calls.runBackup), {});
  stub = routeStubs(); assert.equal((await callRoute(stub, { method: 'POST', path: '/api/storage/client-temp/cleanup', body: {} })).code, 400); assert.equal((await callRoute(stub, { method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true }, platform: 'darwin' })).code, 400);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true } }); assert.equal(out.code, 200); assert.equal(out.body.preview, true);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/client-temp/cleanup', body: { confirm: true } }); assert.equal(out.body.removed, 1);
  out = await callRoute(routeStubs({ runClientTempCleanup: () => Promise.reject(new Error('')) }), { method: 'POST', path: '/api/storage/client-temp/cleanup', body: { confirm: true } }); assert.equal(out.code, 500); assert.equal(out.body.error, '清理临时文件失败 请重试');
  const authPos = daemonSource.indexOf('if (!isApiRequestAuthorized(req, p)) {'); assert.ok(authPos > 0);
  for (const route of ["req.method === 'GET' && p === '/api/client-temp'", "req.method === 'POST' && p === '/api/client-temp'", "req.method === 'GET' && p === '/api/storage/overview'", "req.method === 'POST' && p === '/api/storage/auto-cleanup'", "req.method === 'POST' && p === '/api/storage/client-temp/cleanup'", "req.method === 'POST' && p === '/api/storage/logs/cleanup'", "req.method === 'POST' && p === '/api/storage/backups/cleanup'", "req.method === 'POST' && p === '/api/storage/open-client-dir'"]) assert.ok(daemonSource.indexOf(route) > authPos, '路由必须位于统一鉴权之后: ' + route);
  const publicList = daemonSource.match(/const PUBLIC_API_PATHS = new Set\(\[([\s\S]*?)\]\);/); assert.doesNotMatch(publicList[1], /\/api\/client-temp|\/api\/storage/, '新增接口不能进入公开免 token 名单');
});

test('存储占用卡图标统一中性色且分段条按主题主色浓淡着色', () => {
  assert.doesNotMatch(injectSource, /\.wbs-ico-(temp|logs|backups|client)[^{]*\{[^}]*background/);
  assert.doesNotMatch(injectSource, /#e7f0fe|#fff3e0|#e8f5e9|#f3e5f5/i);
  assert.match(injectSource, /\.wbs-storage-ico\{width:16px;height:16px;flex:0 0 16px;display:inline-flex;align-items:center;justify-content:center;color:var\(--wb-color-text-tertiary/);
  assert.match(injectSource, /\.wbs-storage-row:hover \.wbs-storage-ico\{color:var\(--wb-color-text-secondary/);
  assert.match(injectSource, /\.wbs-storage-bar\{display:flex;height:6px;[^}]*background:color-mix\(in srgb,var\(--wb-color-text-primary,#1f1f1f\) 7%,transparent\)/);
  for (const pct of ['88%', '64%', '44%', '28%']) {
    assert.ok(injectSource.includes('var(--wb-button-primary-bg,#1f1f1f) ' + pct + ',transparent)'), `缺少主色 ${pct} 分段`);
  }
});
